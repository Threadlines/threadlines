import { DEFAULT_CODEX_SERVICE_TIER_SELECTION } from "../../codexServiceTier.ts";
import { parseSessionKey } from "@threadlines/shared/threadParticipants";
import * as Fiber from "effect/Fiber";
import {
  BROWSER_MCP_SERVER_NAME,
  mcpCommandsEndpointUrl,
  mcpComputerEndpointUrl,
  mcpDeviceEndpointUrl,
  mcpEndpointUrl,
  mcpPagesEndpointUrl,
  mcpRoomEndpointUrl,
} from "../../mcp/McpHttpServer.ts";
import {
  buildCommandRequestInstructions,
  COMMANDS_MCP_SERVER_NAME,
} from "../../mcp/commandTools.ts";
import { COMPUTER_MCP_SERVER_NAME } from "../../mcp/computerTools.ts";
import { DEVICE_MCP_SERVER_NAME } from "../../mcp/deviceTools.ts";
import { buildComputerInstructions } from "../computerInstructions.ts";
import { buildDeviceInstructions } from "../deviceInstructions.ts";
import {
  buildAgentPageInstructions,
  CODEX_PAGE_RIVAL,
  PAGES_MCP_SERVER_NAME,
} from "../../mcp/pageTools.ts";
import { ensurePageAssetsDir } from "../../pages/PageStore.ts";
import { mcpSessionRegistry } from "../../mcp/McpSessionRegistry.ts";
import { ROOM_MCP_SERVER_NAME, roomEndpointGrant, roomToolsFor } from "../../mcp/roomToolAccess.ts";
import { buildGuideInstructions } from "../../mcp/guideTools.ts";
import { buildScheduleInstructions } from "../../mcp/scheduleTools.ts";
import { type CodexBorrowedSignIn, type CodexSideAnswerHomeError } from "../codexSideAnswerHome.ts";
import { removeSideRuntimeHome } from "../sideRuntimeHome.ts";
import { projectBriefPreface } from "../projectBriefPreface.ts";
import {
  ApprovalRequestId,
  DEFAULT_MODEL,
  EventId,
  ProviderDriverKind,
  ProviderItemId,
  type ProviderInstanceId,
  type ProviderApprovalDecision,
  type ProviderEvent,
  type ProviderInteractionMode,
  type ProviderRealtimeAudioChunk,
  type ProviderRealtimeVoicesList,
  type ProviderReviewDelivery,
  type ProviderReviewTarget,
  type ProviderRequestKind,
  type ProviderSession,
  type ProviderSessionForkFrom,
  type ProviderStartReviewResult,
  type ProviderTurnStartResult,
  type ProviderUserInputAnswers,
  type McpElicitation,
  type SubagentMetadataUpdatedPayload,
  RuntimeMode,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import { hideWindowsConsole, parseChildProcessExitSignal } from "@threadlines/shared/childProcess";
import { planCliSpawn } from "../../cliSpawn.ts";
import { isLinkedWorktreeCheckout } from "../../vcs/CheckoutPresence.ts";
import { MANAGED_WORKTREE_INSTRUCTION } from "@threadlines/shared/contextSeed";
import { normalizeModelSlug } from "@threadlines/shared/model";
import { isProviderAuthErrorMessage } from "@threadlines/shared/providerAuth";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import { randomUUIDv4 } from "@threadlines/shared/uuid";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SchemaIssue from "effect/SchemaIssue";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexErrors from "effect-codex-app-server/errors";
import * as CodexRpc from "effect-codex-app-server/rpc";
import * as EffectCodexSchema from "effect-codex-app-server/schema";

import { buildCodexInitializeParams, requestCodexModelCatalog } from "./CodexProvider.ts";
import { mcpElicitationPrompt, mcpElicitationResponse } from "../mcpElicitation.ts";
import { withoutCodexSqliteHome } from "../Drivers/CodexHomeLayout.ts";
import { expandHomePath } from "../../pathExpansion.ts";
import {
  CODEX_DEFAULT_MODE_DEVELOPER_INSTRUCTIONS,
  CODEX_PLAN_MODE_DEVELOPER_INSTRUCTIONS,
  CODEX_PREVIEW_PANEL_DEVELOPER_INSTRUCTIONS,
} from "../CodexDeveloperInstructions.ts";
import { agentGitGuardLookup } from "../agentGitGuardLookup.ts";
import { browserDemoInstructions } from "../previewPanelInstructions.ts";
import { FILE_LINK_INSTRUCTIONS } from "../fileLinkInstructions.ts";
import { PROGRESS_NOTE_INSTRUCTIONS } from "../progressNoteInstructions.ts";
import { processExit, type TrackedAgentProcess } from "../agentProcessLedger.ts";
import {
  CODEX_BROWSER_TOKEN_ENV_VAR,
  codexAppServerArgs,
  codexSideAnswerAppServerArgs,
} from "../codexAppServerArgs.ts";

const isCodexAppServerRequestError = Schema.is(CodexErrors.CodexAppServerRequestError);

function formatCodexExitError(error: unknown): string {
  const signal = parseChildProcessExitSignal(error);
  if (signal) {
    return `Codex App Server exited with signal ${signal}.`;
  }
  return "Codex App Server exited unexpectedly.";
}
const decodeV2TurnStartResponse = Schema.decodeUnknownEffect(EffectCodexSchema.V2TurnStartResponse);
const decodeV2ReviewStartResponse = Schema.decodeUnknownEffect(
  EffectCodexSchema.V2ReviewStartResponse,
);
const decodeV2ThreadForkResponse = Schema.decodeUnknownEffect(
  EffectCodexSchema.V2ThreadForkResponse,
);
const decodeV2TurnSteerParams = Schema.decodeUnknownEffect(EffectCodexSchema.V2TurnSteerParams);
const decodeV2TurnSteerResponse = Schema.decodeUnknownEffect(EffectCodexSchema.V2TurnSteerResponse);
const decodeV2ThreadGoalSetResponse = Schema.decodeUnknownEffect(
  EffectCodexSchema.V2ThreadGoalSetResponse,
);
const decodeV2ThreadGoalGetResponse = Schema.decodeUnknownEffect(
  EffectCodexSchema.V2ThreadGoalGetResponse,
);
const CodexRealtimeAudioChunk = Schema.Struct({
  data: Schema.String,
  sampleRate: Schema.Number,
  numChannels: Schema.Number,
  samplesPerChannel: Schema.optional(Schema.Number),
  itemId: Schema.optional(Schema.String),
});
const CodexRealtimeStartParams = Schema.Struct({
  threadId: Schema.String,
  outputModality: Schema.Literals(["audio", "text"]),
  version: Schema.Literal("v3"),
});
const CodexRealtimeAppendAudioParams = Schema.Struct({
  threadId: Schema.String,
  audio: CodexRealtimeAudioChunk,
});
const CodexRealtimeStopParams = Schema.Struct({ threadId: Schema.String });
const CodexRealtimeListVoicesParams = Schema.Struct({});
const CodexRealtimeEmptyResponse = Schema.Struct({});
const CodexRealtimeVoicesList = Schema.Struct({
  v1: Schema.Array(Schema.String),
  v2: Schema.Array(Schema.String),
  defaultV1: Schema.String,
  defaultV2: Schema.String,
});
const CodexRealtimeListVoicesResponse = Schema.Struct({
  voices: CodexRealtimeVoicesList,
});
const decodeCodexRealtimeStartParams = Schema.decodeUnknownEffect(CodexRealtimeStartParams);
const decodeCodexRealtimeAppendAudioParams = Schema.decodeUnknownEffect(
  CodexRealtimeAppendAudioParams,
);
const decodeCodexRealtimeStopParams = Schema.decodeUnknownEffect(CodexRealtimeStopParams);
const decodeCodexRealtimeListVoicesParams = Schema.decodeUnknownEffect(
  CodexRealtimeListVoicesParams,
);
const decodeCodexRealtimeEmptyResponse = Schema.decodeUnknownEffect(CodexRealtimeEmptyResponse);
const decodeCodexRealtimeListVoicesResponse = Schema.decodeUnknownEffect(
  CodexRealtimeListVoicesResponse,
);

const PROVIDER = ProviderDriverKind.make("codex");
export const CODEX_THREAD_SOURCE = "threadlines";
const CODEX_APP_SERVER_REQUEST_TIMEOUT = Duration.seconds(60);
/** How long telling Codex to stop a sample nobody waits for may take. */
const CODEX_SAMPLE_CANCEL_TIMEOUT = Duration.seconds(5);

const ANSI_ESCAPE_CHAR = String.fromCharCode(27);
const ANSI_ESCAPE_REGEX = new RegExp(`${ANSI_ESCAPE_CHAR}\\[[0-9;]*m`, "g");
const CODEX_STDERR_LOG_REGEX =
  /^\d{4}-\d{2}-\d{2}T\S+\s+(TRACE|DEBUG|INFO|WARN|ERROR)\s+(\S+):\s+(.*)$/;
const BENIGN_ERROR_LOG_SNIPPETS = [
  "state db missing rollout path for thread",
  "state db record_discrepancy: find_thread_path_by_id_str_in_subdir, falling_back",
  "mcp-transport-worker: worker quit with fatal: Transport channel closed",
];
const ACTIONABLE_SUPPRESSED_TOOL_FAILURE_STDERR_SNIPPETS = ["failed to connect to websocket"];
const CODEX_TOOL_ROUTER_LOG_TARGET = "codex_core::tools::router";
const CODEX_MCP_TRANSPORT_WORKER_LOG_TARGETS = new Set([
  "mcp-transport-worker",
  "mcp::transport::worker",
  "rmcp::transport::worker",
]);
const CODEX_APP_SERVER_FORCE_KILL_AFTER = "2 seconds" as const;
const RECOVERABLE_THREAD_RESUME_ERROR_SNIPPETS = [
  "not found",
  "missing thread",
  "no such thread",
  "unknown thread",
  "does not exist",
  // Codex app-server >= 0.144 wording when the rollout JSONL backing a
  // thread id is absent, e.g. "no rollout found for thread id <uuid>".
  "no rollout found",
];

export const CodexResumeCursorSchema = Schema.Struct({
  threadId: Schema.String,
  /**
   * The rollout's absolute path, when this home's Codex may not know it yet:
   * a session a move carried here. Resumed by
   * path, as a side answer's copy is.
   */
  rolloutPath: Schema.optional(Schema.String),
  /** The hash of the project brief this conversation holds (projectBriefPreface). */
  projectBriefHash: Schema.optional(Schema.String),
});
const CodexUserInputAnswerObject = Schema.Struct({
  answers: Schema.Array(Schema.String),
});
const isCodexResumeCursorSchema = Schema.is(CodexResumeCursorSchema);
const isCodexUserInputAnswerObject = Schema.is(CodexUserInputAnswerObject);

const decodeCodexTurnStartParams = Schema.decodeUnknownEffect(EffectCodexSchema.V2TurnStartParams);

export type CodexTurnStartParamsWithCollaborationMode = EffectCodexSchema.V2TurnStartParams;
const formatSchemaIssue = SchemaIssue.makeFormatterDefault();

export type CodexResumeCursor = typeof CodexResumeCursorSchema.Type;
type CodexServiceTier = NonNullable<EffectCodexSchema.V2ThreadStartParams["serviceTier"]>;
/** Explicit tier override, or `null` to clear a sticky tier back to standard. */
type CodexServiceTierOverride = CodexServiceTier | null;
type CodexThreadTurn =
  | EffectCodexSchema.V2ThreadReadResponse["thread"]["turns"][number]
  | EffectCodexSchema.V2ThreadTurnsListResponse["data"][number];
export type CodexStoredThread = Omit<EffectCodexSchema.V2ThreadReadResponse["thread"], "turns"> & {
  readonly turns: ReadonlyArray<CodexThreadTurn>;
};
type CodexThreadItem = CodexThreadTurn["items"][number];

export interface CodexSessionRuntimeOptions {
  readonly threadId: ThreadId;
  /** Where this server is listening, so the thread can be told how to reach
   *  the browser tools. */
  readonly serverPort: number;
  readonly providerInstanceId?: ProviderInstanceId;
  readonly binaryPath: string;
  readonly homePath?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly runtimeMode: RuntimeMode;
  readonly model?: string;
  readonly serviceTier?: CodexServiceTierOverride | undefined;
  readonly resumeCursor?: CodexResumeCursor;
  /** Fail session startup when a requested native thread cannot be resumed.
   *  External imports use this to avoid silently attaching an empty provider
   *  conversation to a transcript that was imported from another thread. */
  readonly resumeRequired?: boolean | undefined;
  /** Open the session as a provider-side fork of another thread's history.
   *  Ignored when `resumeCursor` is present (a restart resumes the session's
   *  own thread). Fork failures fail the start — the orchestration reactor
   *  owns the fallback to context-seed seeding. */
  readonly forkFrom?: ProviderSessionForkFrom;
  /** A room's side answer; see CodexSessionRuntimeLockdown. */
  readonly lockdown?: CodexSessionRuntimeLockdown;
  /**
   * Attach the room tools (ProviderSessionStartInput.roomTools): every tool
   * for a working runtime, the read tools its kind allows for a side one.
   */
  readonly roomTools?: boolean;
  /** With `roomTools`: a scheduled run's thread (ProviderSessionStartInput.scheduledRunTools). */
  readonly scheduledRunTools?: boolean;
  /** With `roomTools`: agents may change scheduled tasks (ProviderSessionStartInput.scheduleTools). */
  readonly scheduleTools?: boolean;
  /** Without `roomTools`: the room endpoint with the app guide alone (ProviderSessionStartInput.guideTools). */
  readonly guideTools?: boolean;
  /** Attach the page tools (ProviderSessionStartInput.agentPages). Never for a side runtime. */
  readonly agentPages?: boolean;
  /** Attach `ask_user_to_run` (ProviderSessionStartInput.commandRequests). Never for a side runtime. */
  readonly commandRequests?: boolean;
  /** Attach the device tools (ProviderSessionStartInput.deviceTools). Never for a side runtime. */
  readonly deviceTools?: boolean;
  /** Attach native Mac computer-use and real Chrome tools. Never for a side runtime. */
  readonly computerTools?: boolean;
  /**
   * The project's brief (ProviderSessionStartInput.projectInstructions). The
   * provider thread keeps it as its developer instructions, set at every
   * start, resume and fork, after the user's own from Codex's config.
   */
  readonly projectInstructions?: string;
  readonly onRealtimeAudio?: (audio: ProviderRealtimeAudioChunk) => Effect.Effect<void>;
}

/**
 * A room's side-answer runtime (ProviderSessionStartInput.lockdown): it runs
 * in its own temporary home (`homePath`), read-only with no approvals or
 * questions, signs in with a borrowed token, and continues a copy of the
 * answering agent's conversation when there is one. See codexSideAnswerHome.
 */
export interface CodexSessionRuntimeLockdown {
  /**
   * `ask` answers from the agent's conversation; `review` is an independent
   * review, fresh, with no project instruction files.
   */
  readonly kind: "ask" | "review";
  /**
   * The user's sign-in to borrow, read from their own Codex home and never
   * written (see `borrowCodexSignIn`). `rejectedAccessToken` is the token
   * Codex just had refused, so it is renewed rather than handed back.
   */
  readonly signIn: (input: {
    readonly rejectedAccessToken?: string;
  }) => Effect.Effect<CodexBorrowedSignIn, CodexSideAnswerHomeError>;
  /** The copied conversation to continue, inside this runtime's own home. */
  readonly rolloutPath?: string;
  readonly sourceProviderThreadId?: string;
}

/** A side answer's thread: read-only, and nothing ever asks for approval. */
const SIDE_ANSWER_THREAD_CONFIG = {
  approvalPolicy: "never",
  sandbox: "read-only",
} as const satisfies {
  readonly approvalPolicy: EffectCodexSchema.V2ThreadStartParams__AskForApproval;
  readonly sandbox: EffectCodexSchema.V2ThreadStartParams__SandboxMode;
};

/** Codex reads supported audio files from disk. Other files it cannot
 *  accept directly arrive as text pointing to the staged path. */
export type CodexTurnAttachmentInput =
  | { readonly type: "image"; readonly url: string }
  | { readonly type: "localAudio"; readonly path: string }
  | { readonly type: "text"; readonly text: string };

export interface CodexTurnSkillInput {
  readonly type: "skill";
  readonly name: string;
  readonly path: string;
}

export interface CodexSessionRuntimeSendTurnInput {
  readonly clientUserMessageId?: string;
  readonly input?: string;
  readonly skills?: ReadonlyArray<CodexTurnSkillInput>;
  readonly attachments?: ReadonlyArray<CodexTurnAttachmentInput>;
  readonly model?: string;
  readonly serviceTier?: CodexServiceTierOverride | undefined;
  readonly effort?: EffectCodexSchema.V2TurnStartParams__ReasoningEffort | undefined;
  readonly interactionMode?: ProviderInteractionMode;
}

export interface CodexSessionRuntimeSteerTurnInput {
  readonly expectedTurnId: TurnId;
  readonly clientUserMessageId?: string;
  readonly input?: string;
  readonly skills?: ReadonlyArray<CodexTurnSkillInput>;
  readonly attachments?: ReadonlyArray<CodexTurnAttachmentInput>;
}

export interface CodexSessionRuntimeStartReviewInput {
  readonly target: ProviderReviewTarget;
  readonly delivery?: ProviderReviewDelivery;
}

export interface CodexThreadTurnSnapshot {
  readonly id: TurnId;
  readonly items: ReadonlyArray<CodexThreadItem>;
}

export interface CodexThreadSnapshot {
  readonly threadId: string;
  readonly turns: ReadonlyArray<CodexThreadTurnSnapshot>;
}

export interface CodexSessionRuntimeStartOverrides {
  readonly cwd?: string | undefined;
  readonly model?: string | undefined;
  readonly serviceTier?: CodexServiceTierOverride | undefined;
  readonly projectInstructions?: string | undefined;
  readonly resumeCursor?: CodexResumeCursor | undefined;
  readonly resumeRequired?: boolean | undefined;
  readonly forkFrom?: ProviderSessionForkFrom | undefined;
}

export interface CodexSessionRuntimeShape {
  readonly initializeOnly?: () => Effect.Effect<void, CodexSessionRuntimeError>;
  readonly hasExited?: Effect.Effect<boolean>;
  readonly start: (
    overrides?: CodexSessionRuntimeStartOverrides,
  ) => Effect.Effect<ProviderSession, CodexSessionRuntimeError>;
  readonly getSession: Effect.Effect<ProviderSession>;
  readonly supportsAudio: (model?: string) => Effect.Effect<boolean>;
  readonly sendTurn: (
    input: CodexSessionRuntimeSendTurnInput,
  ) => Effect.Effect<ProviderTurnStartResult, CodexSessionRuntimeError>;
  readonly steerTurn: (
    input: CodexSessionRuntimeSteerTurnInput,
  ) => Effect.Effect<ProviderTurnStartResult, CodexSessionRuntimeError>;
  readonly startReview: (
    input: CodexSessionRuntimeStartReviewInput,
  ) => Effect.Effect<ProviderStartReviewResult, CodexSessionRuntimeError>;
  readonly interruptTurn: (turnId?: TurnId) => Effect.Effect<void, CodexSessionRuntimeError>;
  readonly realtimeStart: (
    input?: CodexSessionRuntimeRealtimeStartInput,
  ) => Effect.Effect<void, CodexSessionRuntimeError>;
  readonly realtimeStop: Effect.Effect<void, CodexSessionRuntimeError>;
  readonly realtimeAppendAudio: (
    audio: ProviderRealtimeAudioChunk,
  ) => Effect.Effect<void, CodexSessionRuntimeError>;
  readonly realtimeListVoices: Effect.Effect<ProviderRealtimeVoicesList, CodexSessionRuntimeError>;
  readonly compactContext: Effect.Effect<void, CodexSessionRuntimeError>;
  /**
   * One model answer to `prompt` from a hidden copy of this thread as it
   * stood after `expectedTurnId`, its latest finished turn (Codex's
   * `thread/sample`, experimental): the thread itself is untouched, and the
   * answer reuses its cached context. Interrupting it has Codex stop the
   * answer too, while this runtime is up.
   */
  readonly sampleThread: (input: {
    readonly expectedTurnId: string;
    readonly prompt: string;
    readonly effort?: string | undefined;
    readonly disableMcp?: boolean | undefined;
  }) => Effect.Effect<EffectCodexSchema.V2ThreadSampleResponse, CodexSessionRuntimeError>;
  /** Lists Codex skills from this live app-server process without spawning a probe. */
  readonly listSkills: (input: {
    readonly cwds: ReadonlyArray<string>;
    readonly forceReload?: boolean | undefined;
  }) => Effect.Effect<EffectCodexSchema.V2SkillsListResponse, CodexSessionRuntimeError>;
  /**
   * Reads server-estimated per-thread usage (`account/usage/read`) for the
   * session's current provider thread, returning the queried `providerThreadId`
   * alongside the response so callers can discard replies superseded by a
   * rollback.
   */
  readonly readThreadUsage?: () => Effect.Effect<
    {
      readonly providerThreadId: string;
      readonly response: EffectCodexSchema.V2GetAccountTokenUsageResponse;
    },
    CodexSessionRuntimeError
  >;
  /**
   * MCP Apps, through this thread's MCP servers with no
   * model turn: a server's `ui://` resource, a tool call (no approval prompt;
   * the caller has decided it may run), and one server's tools as it
   * declares them now.
   */
  readonly readMcpResource: (input: {
    readonly server: string;
    readonly uri: string;
  }) => Effect.Effect<EffectCodexSchema.V2McpResourceReadResponse, CodexSessionRuntimeError>;
  readonly callMcpTool: (input: {
    readonly server: string;
    readonly tool: string;
    readonly arguments: EffectCodexSchema.V2McpServerToolCallParams["arguments"];
  }) => Effect.Effect<EffectCodexSchema.V2McpServerToolCallResponse, CodexSessionRuntimeError>;
  readonly listMcpServerTools: (
    server: string,
  ) => Effect.Effect<EffectCodexSchema.V2ListMcpServerStatusResponse, CodexSessionRuntimeError>;
  /** Reloads configured MCP servers on this live app-server process. */
  readonly reloadMcpServers: Effect.Effect<void, CodexSessionRuntimeError>;
  /**
   * Have this runtime's own auth manager refresh the sign-in (managed auth:
   * it rewrites `auth.json` and serializes against its own refreshes). A
   * room's side answer borrows the renewed token.
   */
  readonly renewSignIn: Effect.Effect<void, CodexSessionRuntimeError>;
  readonly setGoal: (
    input: CodexSessionRuntimeSetGoalInput,
  ) => Effect.Effect<CodexThreadGoal, CodexSessionRuntimeError>;
  readonly getGoal: Effect.Effect<CodexThreadGoal | null, CodexSessionRuntimeError>;
  readonly clearGoal: Effect.Effect<void, CodexSessionRuntimeError>;
  /** Current provider-owned thread id without loading its transcript. */
  readonly readProviderThreadId: Effect.Effect<string, CodexSessionRuntimeError>;
  readonly readThread: Effect.Effect<CodexThreadSnapshot, CodexSessionRuntimeError>;
  /** Read any persisted Codex provider thread without resuming it. Callers
   * must authorize the provider thread before exposing its contents. */
  readonly readStoredThread: (
    providerThreadId: string,
  ) => Effect.Effect<CodexStoredThread, CodexSessionRuntimeError>;
  /** Read thread identity and ancestry without materializing its turns. */
  readonly readStoredThreadMetadata: (
    providerThreadId: string,
  ) => Effect.Effect<EffectCodexSchema.V2ThreadReadResponse["thread"], CodexSessionRuntimeError>;
  /** Cursor-paginated provider items, used for bounded transcript reads. */
  readonly readStoredThreadItems: (
    input: EffectCodexSchema.V2ThreadItemsListParams,
  ) => Effect.Effect<EffectCodexSchema.V2ThreadItemsListResponse, CodexSessionRuntimeError>;
  /** Start a turn on another loaded provider thread (a spawned subagent) with
   *  a plain text message. Callers must authorize the thread first; the
   *  app-server rejects threads that do not accept direct input. */
  readonly startStoredThreadTurn: (
    providerThreadId: string,
    text: string,
  ) => Effect.Effect<EffectCodexSchema.V2TurnStartResponse, CodexSessionRuntimeError>;
  readonly rollbackThread: (
    numTurns: number,
  ) => Effect.Effect<CodexThreadSnapshot, CodexSessionRuntimeError>;
  readonly deleteThread: Effect.Effect<void, CodexSessionRuntimeError>;
  readonly respondToRequest: (
    requestId: ApprovalRequestId,
    decision: ProviderApprovalDecision,
  ) => Effect.Effect<void, CodexSessionRuntimeError>;
  readonly respondToUserInput: (
    requestId: ApprovalRequestId,
    answers: ProviderUserInputAnswers,
  ) => Effect.Effect<void, CodexSessionRuntimeError>;
  readonly events: Stream.Stream<ProviderEvent, never>;
  readonly close: Effect.Effect<void>;
  /**
   * The app-server process, for proof it is gone after a stop
   * (agentProcessLedger). Absent only for test doubles that run none.
   */
  readonly process?: TrackedAgentProcess;
}

export type CodexThreadGoal = EffectCodexSchema.V2ThreadGoalSetResponse__ThreadGoal;

export interface CodexSessionRuntimeRealtimeStartInput {
  readonly outputModality?: "audio" | "text";
}

export interface CodexGoalSettings {
  readonly model: string;
  /** Absent: the model's default. */
  readonly effort?: EffectCodexSchema.V2TurnStartParams__ReasoningEffort;
  readonly serviceTier?: CodexServiceTierOverride;
}

export interface CodexSessionRuntimeSetGoalInput {
  readonly objective?: string;
  readonly status?: EffectCodexSchema.V2ThreadGoalSetParams__ThreadGoalStatus;
  readonly tokenBudget?: number | null;
  /** Codex 0.163+ records only "user" edits in the model's history; older
   *  app-servers ignore the field. */
  readonly origin: "user" | "automatic";
  /** What the goal's turns run on. Codex starts those turns itself, so there
   *  is no `turn/start` to carry it. Absent: whatever the thread last used. */
  readonly settings?: CodexGoalSettings;
  /** Put in the model's history as a developer message just before the goal
   *  is set, so the turns Codex runs for the goal read it (a lead chat's
   *  role). Best effort: an app-server that refuses it still gets the goal. */
  readonly context?: string;
}

export type CodexSessionRuntimeError =
  | CodexErrors.CodexAppServerError
  | CodexSessionRuntimePendingApprovalNotFoundError
  | CodexSessionRuntimePendingUserInputNotFoundError
  | CodexSessionRuntimeInvalidUserInputAnswersError
  | CodexSessionRuntimeThreadIdMissingError;

export class CodexSessionRuntimePendingApprovalNotFoundError extends Schema.TaggedError<CodexSessionRuntimePendingApprovalNotFoundError>()(
  "CodexSessionRuntimePendingApprovalNotFoundError",
  {
    requestId: Schema.String,
  },
) {
  override get message(): string {
    return `Unknown pending Codex approval request: ${this.requestId}`;
  }
}

export class CodexSessionRuntimePendingUserInputNotFoundError extends Schema.TaggedError<CodexSessionRuntimePendingUserInputNotFoundError>()(
  "CodexSessionRuntimePendingUserInputNotFoundError",
  {
    requestId: Schema.String,
  },
) {
  override get message(): string {
    return `Unknown pending Codex user input request: ${this.requestId}`;
  }
}

export class CodexSessionRuntimeInvalidUserInputAnswersError extends Schema.TaggedError<CodexSessionRuntimeInvalidUserInputAnswersError>()(
  "CodexSessionRuntimeInvalidUserInputAnswersError",
  {
    questionId: Schema.String,
  },
) {
  override get message(): string {
    return `Invalid Codex user input answers for question '${this.questionId}'`;
  }
}

export class CodexSessionRuntimeThreadIdMissingError extends Schema.TaggedError<CodexSessionRuntimeThreadIdMissingError>()(
  "CodexSessionRuntimeThreadIdMissingError",
  {
    threadId: Schema.String,
  },
) {
  override get message(): string {
    return `Codex session is missing a provider thread id for ${this.threadId}`;
  }
}

interface PendingApproval {
  readonly requestId: ApprovalRequestId;
  readonly jsonRpcId: string;
  readonly requestKind: ProviderRequestKind;
  readonly turnId: TurnId | undefined;
  readonly itemId: ProviderItemId | undefined;
  readonly decision: Deferred.Deferred<ProviderApprovalDecision>;
}

interface ApprovalCorrelation {
  readonly requestId: ApprovalRequestId;
  readonly requestKind: ProviderRequestKind;
  readonly turnId: TurnId | undefined;
  readonly itemId: ProviderItemId | undefined;
}

interface PendingUserInput {
  readonly requestId: ApprovalRequestId;
  readonly jsonRpcId: string;
  readonly turnId: TurnId | undefined;
  readonly itemId: ProviderItemId | undefined;
  readonly answers: Deferred.Deferred<ProviderUserInputAnswers>;
  readonly elicitation?: McpElicitation;
}

export interface CollabChildThreadMetadata {
  readonly agentNickname?: string;
  readonly agentRole?: string;
  readonly agentPath?: string;
  readonly parentAgentThreadId?: string;
  readonly depth?: number;
}

export type CodexServerNotification = {
  readonly [M in CodexRpc.ServerNotificationMethod]: {
    readonly method: M;
    readonly params: CodexRpc.ServerNotificationParamsByMethod[M];
  };
}[CodexRpc.ServerNotificationMethod];

function makeCodexServerNotification<M extends CodexRpc.ServerNotificationMethod>(
  method: M,
  params: CodexRpc.ServerNotificationParamsByMethod[M],
): CodexServerNotification {
  return { method, params } as CodexServerNotification;
}

function normalizeCodexModelSlug(
  model: string | undefined | null,
  preferredId?: string,
): string | undefined {
  const normalized = normalizeModelSlug(model);
  if (!normalized) {
    return undefined;
  }
  if (preferredId?.endsWith("-codex") && preferredId !== normalized) {
    return preferredId;
  }
  return normalized;
}

function readResumeCursorThreadId(
  resumeCursor: ProviderSession["resumeCursor"],
): string | undefined {
  return isCodexResumeCursorSchema(resumeCursor) ? resumeCursor.threadId : undefined;
}

function readResumeCursorProjectBriefHash(resumeCursor: unknown): string | undefined {
  return isCodexResumeCursorSchema(resumeCursor) ? resumeCursor.projectBriefHash : undefined;
}

/** The cursor as it was, the brief's hash left out (its other fields, a carried rollout's path, kept). */
function withoutProjectBriefHash(
  resumeCursor: unknown,
  providerThreadId: string,
): CodexResumeCursor {
  if (!isCodexResumeCursorSchema(resumeCursor)) return { threadId: providerThreadId };
  const { projectBriefHash: _held, ...rest } = resumeCursor;
  return rest;
}

function readResumeCursorRolloutPath(
  resumeCursor: ProviderSession["resumeCursor"],
): string | undefined {
  return isCodexResumeCursorSchema(resumeCursor) ? resumeCursor.rolloutPath : undefined;
}

function runtimeModeToThreadConfig(input: RuntimeMode): {
  readonly approvalPolicy: EffectCodexSchema.V2ThreadStartParams__AskForApproval;
  readonly sandbox: EffectCodexSchema.V2ThreadStartParams__SandboxMode;
  readonly approvalsReviewer?: EffectCodexSchema.V2ThreadStartParams__ApprovalsReviewer;
} {
  switch (input) {
    // Both manual modes must override a reviewer selected in config.toml.
    case "approval-required":
      return {
        approvalPolicy: "untrusted",
        approvalsReviewer: "user",
        sandbox: "read-only",
      };
    case "auto-accept-edits":
      return {
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        sandbox: "workspace-write",
      };
    // Codex auto-review: same sandbox/approval surface as auto-accept-edits,
    // but escalation requests route to the reviewer subagent instead of the
    // user. Approvals the reviewer declines still fall back to the agent
    // (deny-and-continue), so no in-app prompt storm.
    case "auto":
      return {
        approvalPolicy: "on-request",
        sandbox: "workspace-write",
        approvalsReviewer: "auto_review",
      };
    case "full-access":
    default:
      return {
        approvalPolicy: "never",
        sandbox: "danger-full-access",
      };
  }
}

function buildThreadStartParams(input: {
  readonly cwd: string;
  readonly runtimeMode: RuntimeMode;
  readonly model: string | undefined;
  readonly serviceTier: CodexServiceTierOverride | undefined;
  readonly lockdown?: boolean;
  /** The thread's developer instructions (codexThreadDeveloperInstructions). */
  readonly developerInstructions: string | undefined;
}): EffectCodexSchema.V2ThreadStartParams {
  const config: ReturnType<typeof runtimeModeToThreadConfig> = input.lockdown
    ? SIDE_ANSWER_THREAD_CONFIG
    : runtimeModeToThreadConfig(input.runtimeMode);
  return {
    cwd: input.cwd,
    threadSource: CODEX_THREAD_SOURCE,
    approvalPolicy: config.approvalPolicy,
    sandbox: config.sandbox,
    ...(config.approvalsReviewer ? { approvalsReviewer: config.approvalsReviewer } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.serviceTier !== undefined ? { serviceTier: input.serviceTier } : {}),
    ...(input.developerInstructions !== undefined
      ? { developerInstructions: input.developerInstructions }
      : {}),
  };
}

function buildThreadForkParams(input: {
  readonly sourceThreadId: string;
  readonly lastTurnId: string | undefined;
  readonly cwd: string;
  readonly runtimeMode: RuntimeMode;
  readonly model: string | undefined;
  readonly serviceTier: CodexServiceTierOverride | undefined;
  readonly developerInstructions: string | undefined;
}): EffectCodexSchema.V2ThreadForkParams {
  const config = runtimeModeToThreadConfig(input.runtimeMode);
  return {
    threadId: input.sourceThreadId,
    excludeTurns: true,
    threadSource: CODEX_THREAD_SOURCE,
    ...(input.lastTurnId !== undefined ? { lastTurnId: input.lastTurnId } : {}),
    cwd: input.cwd,
    approvalPolicy: config.approvalPolicy,
    sandbox: config.sandbox,
    ...(config.approvalsReviewer ? { approvalsReviewer: config.approvalsReviewer } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.serviceTier !== undefined ? { serviceTier: input.serviceTier } : {}),
    ...(input.developerInstructions !== undefined
      ? { developerInstructions: input.developerInstructions }
      : {}),
  };
}

/**
 * What a provider thread opened for this session keeps as its developer
 * instructions: the user's own from Codex's config, then the project's brief.
 * Set on the thread rather than per
 * turn, because a goal's cold start runs with no `turn/start`. Codex replaces
 * the config's value with the thread's, so the config's comes first; without
 * it (it could not be read) the brief is left out rather than the user's
 * own instructions dropped. Undefined: leave Codex's own.
 */
export function codexThreadDeveloperInstructions(input: {
  readonly projectInstructions: string | undefined;
  readonly config: Option.Option<string | null | undefined>;
}): string | undefined {
  const project = input.projectInstructions?.trim();
  if (project === undefined || project.length === 0) return undefined;
  if (Option.isNone(input.config)) return undefined;
  const own = input.config.value?.trim();
  return own === undefined || own.length === 0 ? project : `${own}\n\n${project}`;
}

function runtimeModeToTurnSandboxPolicy(
  input: RuntimeMode,
): EffectCodexSchema.V2TurnStartParams__SandboxPolicy {
  switch (input) {
    case "approval-required":
      return {
        type: "readOnly",
      };
    case "auto-accept-edits":
    case "auto":
      return {
        type: "workspaceWrite",
      };
    case "full-access":
    default:
      return {
        type: "dangerFullAccess",
      };
  }
}

function buildCodexCollaborationMode(input: {
  readonly interactionMode?: ProviderInteractionMode;
  readonly model?: string;
  readonly effort?: EffectCodexSchema.V2TurnStartParams__ReasoningEffort;
  /** Session runs in a git worktree Threadlines created and must not delete. */
  readonly managedWorktree?: boolean;
  /** The session has the page tools; their images go in this folder. */
  readonly agentPageAssetsDir?: string;
  /** The session has `ask_user_to_run`. */
  readonly commandRequests?: boolean;
  /** The session has the device tools. */
  readonly deviceTools?: boolean;
  /** The thread's own runtime has the room tools, schedule tools among them. */
  readonly scheduleTools?: boolean;
  /** The thread's own runtime has the room endpoint, so the app guide. */
  readonly guide?: boolean;
  /** A locked-down side answer or review: no browser, pages, commands, device, schedule, guide, or worktree guidance. */
  readonly lockdown?: boolean;
}): EffectCodexSchema.V2TurnStartParams__CollaborationMode | undefined {
  if (input.interactionMode === undefined) {
    return undefined;
  }
  const model = normalizeCodexModelSlug(input.model) ?? DEFAULT_MODEL;
  return {
    mode: input.interactionMode,
    settings: {
      model,
      ...(input.effort ? { reasoning_effort: input.effort } : {}),
      developer_instructions: [
        input.interactionMode === "plan"
          ? CODEX_PLAN_MODE_DEVELOPER_INSTRUCTIONS
          : CODEX_DEFAULT_MODE_DEVELOPER_INSTRUCTIONS,
        ...(input.lockdown
          ? []
          : [
              ...(input.agentPageAssetsDir !== undefined
                ? [
                    buildAgentPageInstructions({
                      assetsDir: input.agentPageAssetsDir,
                      rival: CODEX_PAGE_RIVAL,
                    }),
                  ]
                : []),
              ...(input.commandRequests ? [buildCommandRequestInstructions({})] : []),
              ...(input.deviceTools ? [buildDeviceInstructions()] : []),
              ...(input.scheduleTools
                ? [buildScheduleInstructions({ toolPrefix: `mcp__${ROOM_MCP_SERVER_NAME}__` })]
                : []),
              ...(input.guide
                ? [buildGuideInstructions({ toolPrefix: `mcp__${ROOM_MCP_SERVER_NAME}__` })]
                : []),
            ]),
        FILE_LINK_INSTRUCTIONS,
        ...(!input.lockdown && input.managedWorktree ? [MANAGED_WORKTREE_INSTRUCTION] : []),
      ].join("\n\n"),
    },
  };
}

export function buildTurnStartParams(input: {
  readonly threadId: string;
  readonly runtimeMode: RuntimeMode;
  readonly prompt?: string;
  readonly skills?: ReadonlyArray<CodexTurnSkillInput>;
  readonly attachments?: ReadonlyArray<CodexTurnAttachmentInput>;
  readonly clientUserMessageId?: string;
  readonly model?: string;
  readonly serviceTier?: CodexServiceTierOverride;
  readonly effort?: EffectCodexSchema.V2TurnStartParams__ReasoningEffort;
  readonly interactionMode?: ProviderInteractionMode;
  /** Session runs in a git worktree Threadlines created and must not delete. */
  readonly managedWorktree?: boolean;
  /** The session has the page tools; their images go in this folder. */
  readonly agentPageAssetsDir?: string;
  /** The session has `ask_user_to_run`. */
  readonly commandRequests?: boolean;
  /** The session has the device tools. */
  readonly deviceTools?: boolean;
  /** The session has the computer-use and real Chrome tools. */
  readonly computerTools?: boolean;
  /** The thread's own runtime has the room tools, schedule tools among them. */
  readonly scheduleTools?: boolean;
  /** The thread's own runtime has the room endpoint, so the app guide. */
  readonly guide?: boolean;
  /** A side answer: every turn is read-only with no approvals. */
  readonly lockdown?: boolean;
}): Effect.Effect<
  CodexTurnStartParamsWithCollaborationMode,
  CodexErrors.CodexAppServerProtocolParseError
> {
  const turnInput: Array<EffectCodexSchema.V2TurnStartParams__UserInput> = [];
  if (input.prompt) {
    turnInput.push({
      type: "text",
      text: input.prompt,
    });
  }
  for (const skill of input.skills ?? []) {
    turnInput.push(skill);
  }
  for (const attachment of input.attachments ?? []) {
    turnInput.push(attachment);
  }

  const config: ReturnType<typeof runtimeModeToThreadConfig> = input.lockdown
    ? SIDE_ANSWER_THREAD_CONFIG
    : runtimeModeToThreadConfig(input.runtimeMode);
  const collaborationMode = buildCodexCollaborationMode({
    ...(input.interactionMode ? { interactionMode: input.interactionMode } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.effort ? { effort: input.effort } : {}),
    ...(input.managedWorktree && !input.lockdown ? { managedWorktree: true } : {}),
    ...(input.agentPageAssetsDir !== undefined && !input.lockdown
      ? { agentPageAssetsDir: input.agentPageAssetsDir }
      : {}),
    ...(input.commandRequests && !input.lockdown ? { commandRequests: true } : {}),
    ...(input.deviceTools && !input.lockdown ? { deviceTools: true } : {}),
    ...(input.scheduleTools && !input.lockdown ? { scheduleTools: true } : {}),
    ...(input.guide && !input.lockdown ? { guide: true } : {}),
    ...(input.lockdown ? { lockdown: true } : {}),
  });

  return decodeCodexTurnStartParams({
    threadId: input.threadId,
    input: turnInput,
    // Codex 0.177.3 can store collaboration instructions without delivering
    // them to the model. Application context reaches the agent on resumed turns too.
    // A side answer can resume a copy of the parent. Clear inherited fragments.
    additionalContext: input.lockdown
      ? {}
      : {
          threadlines_controls: {
            kind: "application",
            value: [
              CODEX_PREVIEW_PANEL_DEVELOPER_INSTRUCTIONS,
              ...(input.computerTools ? [buildComputerInstructions()] : []),
            ]
              .filter((section) => section.length > 0)
              .join("\n\n"),
          },
          // Its own entry: Codex before 0.174 cuts one at 1,000 tokens.
          threadlines_progress_instructions: {
            kind: "application",
            value: PROGRESS_NOTE_INSTRUCTIONS,
          },
          ...(input.interactionMode === "default"
            ? {
                threadlines_browser_demos: {
                  kind: "application",
                  value: browserDemoInstructions(),
                },
              }
            : {}),
        },
    ...(input.clientUserMessageId ? { clientUserMessageId: input.clientUserMessageId } : {}),
    approvalPolicy: config.approvalPolicy,
    ...(config.approvalsReviewer ? { approvalsReviewer: config.approvalsReviewer } : {}),
    sandboxPolicy: input.lockdown
      ? { type: "readOnly" }
      : runtimeModeToTurnSandboxPolicy(input.runtimeMode),
    ...(input.model ? { model: input.model } : {}),
    ...(input.serviceTier !== undefined ? { serviceTier: input.serviceTier } : {}),
    ...(input.effort ? { effort: input.effort } : {}),
    ...(collaborationMode ? { collaborationMode } : {}),
  }).pipe(
    Effect.mapError((error) => toProtocolParseError("Invalid turn/start request payload", error)),
  );
}

export function buildTurnSteerParams(input: {
  readonly threadId: string;
  readonly expectedTurnId: TurnId;
  readonly prompt?: string;
  readonly skills?: ReadonlyArray<CodexTurnSkillInput>;
  readonly attachments?: ReadonlyArray<CodexTurnAttachmentInput>;
  readonly clientUserMessageId?: string;
}): Effect.Effect<
  EffectCodexSchema.V2TurnSteerParams,
  CodexErrors.CodexAppServerProtocolParseError
> {
  const turnInput: Array<EffectCodexSchema.V2TurnSteerParams__UserInput> = [];
  if (input.prompt) {
    turnInput.push({
      type: "text",
      text: input.prompt,
    });
  }
  for (const skill of input.skills ?? []) {
    turnInput.push(skill);
  }
  for (const attachment of input.attachments ?? []) {
    turnInput.push(attachment);
  }

  return decodeV2TurnSteerParams({
    threadId: input.threadId,
    expectedTurnId: input.expectedTurnId,
    input: turnInput,
    ...(input.clientUserMessageId ? { clientUserMessageId: input.clientUserMessageId } : {}),
  }).pipe(
    Effect.mapError((error) => toProtocolParseError("Invalid turn/steer request payload", error)),
  );
}

export function buildPermissionsApprovalResponse(
  payload: EffectCodexSchema.PermissionsRequestApprovalParams,
  decision: ProviderApprovalDecision,
): EffectCodexSchema.PermissionsRequestApprovalResponse {
  const accepted = decision === "accept" || decision === "acceptForSession";
  if (!accepted) {
    return { permissions: {} };
  }

  return {
    permissions: payload.permissions,
    scope: decision === "acceptForSession" ? "session" : "turn",
  };
}

const decodeModelCache = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ models: Schema.Array(Schema.Struct({ slug: Schema.String })) }),
  ),
);

export function canIgnoreModelRefreshFailure<E>(
  line: string,
  readCache: Effect.Effect<string, E>,
): Effect.Effect<boolean> {
  const match = line.match(CODEX_STDERR_LOG_REGEX);
  if (
    match?.[2] !== "codex_models_manager::manager" ||
    !/^failed to refresh available models: (?:timeout\b.*|request timed out|Connection failed: error sending request|stream disconnected before completion: .+)$/.test(
      match[3] ?? "",
    ) ||
    isProviderAuthErrorMessage(line)
  ) {
    return Effect.succeed(false);
  }
  return readCache.pipe(
    Effect.flatMap(decodeModelCache),
    Effect.map(({ models }) => models.some(({ slug }) => slug.trim().length > 0)),
    Effect.orElseSucceed(() => false),
  );
}

export function classifyCodexStderrLine(rawLine: string): { readonly message: string } | null {
  return makeCodexStderrLineClassifier().classify(rawLine);
}

export function makeCodexStderrLineClassifier(): {
  readonly classify: (rawLine: string) => { readonly message: string } | null;
} {
  let suppressLoggedToolFailureContinuation = false;

  return {
    classify: (rawLine) => {
      const line = rawLine.replaceAll(ANSI_ESCAPE_REGEX, "").trim();
      if (!line) {
        return null;
      }

      const match = line.match(CODEX_STDERR_LOG_REGEX);
      if (match) {
        suppressLoggedToolFailureContinuation = false;

        const level = match[1];
        const target = match[2];
        const message = match[3] ?? "";

        if (level && level !== "ERROR") {
          return null;
        }
        if (isBenignCodexErrorLog(line, target, message)) {
          return null;
        }
        if (isLoggedToolRouterExitCode(target, message)) {
          suppressLoggedToolFailureContinuation = true;
          return null;
        }

        return { message: line };
      }

      if (suppressLoggedToolFailureContinuation) {
        if (
          !ACTIONABLE_SUPPRESSED_TOOL_FAILURE_STDERR_SNIPPETS.some((snippet) =>
            line.toLowerCase().includes(snippet),
          )
        ) {
          return null;
        }
        suppressLoggedToolFailureContinuation = false;
      }

      return { message: line };
    },
  };
}

function isBenignCodexErrorLog(line: string, target: string | undefined, message: string): boolean {
  if (BENIGN_ERROR_LOG_SNIPPETS.some((snippet) => line.includes(snippet))) {
    return true;
  }

  return (
    target !== undefined &&
    CODEX_MCP_TRANSPORT_WORKER_LOG_TARGETS.has(target) &&
    message.includes("worker quit with fatal: Transport channel closed")
  );
}

function isLoggedToolRouterExitCode(target: string | undefined, message: string): boolean {
  return target === CODEX_TOOL_ROUTER_LOG_TARGET && /^error=Exit code: \d+\b/.test(message);
}

/** True when the app-server predates `thread/fork` + `lastTurnId` (JSON-RPC
 *  method-not-found / invalid-params from Codex binaries older than 0.143),
 *  so callers can fall back to a stabler boundary or a fresh thread. */
export function isNativeThreadForkUnsupportedError(error: unknown): boolean {
  return isCodexAppServerRequestError(error) && (error.code === -32601 || error.code === -32602);
}

export function isRecoverableThreadResumeError(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  if (!message.includes("thread") || message.includes("already has an active writer")) {
    return false;
  }
  return RECOVERABLE_THREAD_RESUME_ERROR_SNIPPETS.some((snippet) => message.includes(snippet));
}

type CodexThreadOpenResponse =
  | CodexRpc.ClientRequestResponsesByMethod["thread/start"]
  | CodexRpc.ClientRequestResponsesByMethod["thread/resume"]
  | CodexRpc.ClientRequestResponsesByMethod["thread/fork"];

type CodexThreadOpenMethod = "thread/start" | "thread/resume" | "thread/fork";

interface CodexThreadOpenClient {
  readonly raw?: {
    readonly request: (
      method: string,
      payload?: unknown,
    ) => Effect.Effect<unknown, CodexErrors.CodexAppServerError>;
  };
  readonly request: <M extends CodexThreadOpenMethod>(
    method: M,
    payload: CodexRpc.ClientRequestParamsByMethod[M],
  ) => Effect.Effect<CodexRpc.ClientRequestResponsesByMethod[M], CodexErrors.CodexAppServerError>;
}

const CODEX_REQUEST_TIMEOUT_PREFIX = "Timed out waiting for Codex App Server to ";

export function codexRequestTimeoutError(
  operation: string,
): CodexErrors.CodexAppServerRequestError {
  return CodexErrors.CodexAppServerRequestError.internalError(
    `${CODEX_REQUEST_TIMEOUT_PREFIX}${operation}.`,
  );
}

/** A request we gave up waiting on, which the app-server may still finish. */
function isCodexRequestTimeoutError(error: unknown): boolean {
  return (
    isCodexAppServerRequestError(error) &&
    error.errorMessage.startsWith(CODEX_REQUEST_TIMEOUT_PREFIX)
  );
}

/** For a goal on a model Codex names no default effort for. Every model it lists takes this one. */
const FALLBACK_GOAL_EFFORT: EffectCodexSchema.V2TurnStartParams__ReasoningEffort = "medium";

/** An app-server that predates `method` names it in the refusal. */
export function isUnsupportedCodexMethodError(error: unknown, method: string): boolean {
  return (
    isCodexAppServerRequestError(error) &&
    (error.code === -32601 ||
      (error.code === -32600 && error.errorMessage.includes(`unknown variant \`${method}\``)))
  );
}

function withCodexRequestTimeout<A, R>(
  operation: string,
  effect: Effect.Effect<A, CodexErrors.CodexAppServerError, R>,
  timeout = CODEX_APP_SERVER_REQUEST_TIMEOUT,
): Effect.Effect<A, CodexErrors.CodexAppServerError, R> {
  return effect.pipe(
    Effect.timeoutOption(timeout),
    Effect.flatMap((result) =>
      Option.isSome(result)
        ? Effect.succeed(result.value)
        : Effect.fail(codexRequestTimeoutError(operation)),
    ),
  );
}

// The trace writer serializes failed exits, and RPC errors can include user
// configuration. Restore the original exit only after the span has ended.
export const withCodexStartupSpan =
  (name: string, mode?: "start" | "resume" | "fork") =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    effect.pipe(
      Effect.exit,
      Effect.tap((exit) =>
        Exit.isFailure(exit) ? Effect.annotateCurrentSpan("codex.failed", true) : Effect.void,
      ),
      Effect.withSpan(name, { attributes: mode ? { "codex.thread_open_mode": mode } : {} }),
      Effect.flatten,
    );

export const openCodexThread = (input: {
  readonly client: CodexThreadOpenClient;
  readonly threadId: ThreadId;
  readonly runtimeMode: RuntimeMode;
  readonly cwd: string;
  readonly requestedModel: string | undefined;
  readonly serviceTier: CodexServiceTierOverride | undefined;
  /** See codexThreadDeveloperInstructions. Never for a side answer. */
  readonly developerInstructions?: string | undefined;
  readonly resumeThreadId: string | undefined;
  /** Where the rollout to resume is, when this home's Codex may not know it (a carried session). */
  readonly resumePath?: string | undefined;
  readonly resumeRequired?: boolean | undefined;
  /** Same-driver native fork. `beforeTurnId` is preferred for exact
   *  user-prompt replacement; `lastTurnId` remains the stable compatibility
   *  fallback. Only honored when there is no `resumeThreadId`. */
  readonly forkFrom?: ProviderSessionForkFrom | undefined;
  /** A side answer: continue the copied conversation, or start fresh,
   *  read-only. Resume ids and forks are never used. */
  readonly lockdown?: CodexSessionRuntimeLockdown | undefined;
  /** Invoked when a requested native resume is unrecoverable and the thread
   *  falls back to a fresh start. Lets callers surface the degraded resume
   *  instead of silently continuing without history. */
  readonly onResumeFallback?: (cause: string) => Effect.Effect<void>;
}): Effect.Effect<CodexThreadOpenResponse, CodexErrors.CodexAppServerError> => {
  // Codex 0.177 can spend five minutes reading project instructions during
  // session initialization. Leave room for its own error to arrive.
  const open = (
    mode: "start" | "resume" | "fork",
    request: Effect.Effect<CodexThreadOpenResponse, CodexErrors.CodexAppServerError>,
  ) =>
    withCodexRequestTimeout(
      `${mode} a Codex thread`,
      request,
      input.lockdown === undefined ? Duration.seconds(310) : CODEX_APP_SERVER_REQUEST_TIMEOUT,
    ).pipe(withCodexStartupSpan("CodexSessionRuntime.threadOpen", mode));
  const resumeThreadId = input.resumeThreadId;
  const startParams = buildThreadStartParams({
    cwd: input.cwd,
    runtimeMode: input.runtimeMode,
    model: input.requestedModel,
    serviceTier: input.serviceTier,
    ...(input.lockdown !== undefined ? { lockdown: true } : {}),
    developerInstructions: input.developerInstructions,
  });

  if (input.lockdown !== undefined) {
    const { rolloutPath, sourceProviderThreadId } = input.lockdown;
    if (rolloutPath === undefined || sourceProviderThreadId === undefined) {
      return open("start", input.client.request("thread/start", startParams));
    }
    // The copy lives in this runtime's own home, so resuming it forks the
    // agent's conversation without touching the original.
    const { threadSource: _threadSource, ...resumeParams } = startParams;
    return open(
      "resume",
      input.client.request("thread/resume", {
        threadId: sourceProviderThreadId,
        path: rolloutPath,
        excludeTurns: true,
        ...resumeParams,
      }),
    );
  }

  if (resumeThreadId === undefined) {
    const forkFrom = input.forkFrom;
    if (forkFrom !== undefined) {
      const stableFork = () =>
        input.client.request(
          "thread/fork",
          buildThreadForkParams({
            sourceThreadId: forkFrom.providerThreadId,
            lastTurnId: forkFrom.lastTurnId,
            cwd: input.cwd,
            runtimeMode: input.runtimeMode,
            model: input.requestedModel,
            serviceTier: input.serviceTier,
            developerInstructions: input.developerInstructions,
          }),
        );
      const forkRequest =
        forkFrom.beforeTurnId !== undefined && input.client.raw !== undefined
          ? input.client.raw
              .request("thread/fork", {
                ...buildThreadForkParams({
                  sourceThreadId: forkFrom.providerThreadId,
                  lastTurnId: undefined,
                  cwd: input.cwd,
                  runtimeMode: input.runtimeMode,
                  model: input.requestedModel,
                  serviceTier: input.serviceTier,
                  developerInstructions: input.developerInstructions,
                }),
                beforeTurnId: forkFrom.beforeTurnId,
              })
              .pipe(
                Effect.flatMap((response) =>
                  decodeV2ThreadForkResponse(response).pipe(
                    Effect.mapError((cause) =>
                      toProtocolParseError("Invalid thread/fork response", cause),
                    ),
                  ),
                ),
                Effect.catchIf(
                  (error) =>
                    forkFrom.lastTurnId !== undefined && isNativeThreadForkUnsupportedError(error),
                  stableFork,
                ),
              )
          : stableFork();
      return open("fork", forkRequest);
    }
    return open("start", input.client.request("thread/start", startParams));
  }

  // `threadSource` classifies newly created/forked threads. Resume does not
  // accept that field and retains the source already stored by Codex.
  const { threadSource: _threadSource, ...resumeParams } = startParams;
  const resume = open(
    "resume",
    input.client.request("thread/resume", {
      threadId: resumeThreadId,
      ...(input.resumePath !== undefined ? { path: input.resumePath } : {}),
      excludeTurns: true,
      ...resumeParams,
    }),
  );

  if (input.resumeRequired === true) {
    return resume.pipe(
      Effect.filterOrFail(
        (opened) => opened.thread.id === resumeThreadId,
        () =>
          CodexErrors.CodexAppServerRequestError.internalError(
            "Codex returned a different conversation than the one requested for resume.",
          ),
      ),
    );
  }

  // A carried rollout may be unreadable here. A timeout tells us nothing
  // about readability, and Codex may still be opening the original thread.
  const carried = input.resumePath !== undefined;
  return resume.pipe(
    Effect.catchIf(
      (error) =>
        !isCodexRequestTimeoutError(error) && (carried || isRecoverableThreadResumeError(error)),
      (error) =>
        Effect.logWarning("codex app-server thread resume fell back to fresh start", {
          threadId: input.threadId,
          requestedRuntimeMode: input.runtimeMode,
          resumeThreadId,
          recoverable: true,
          cause: error.message,
        }).pipe(
          Effect.andThen(input.onResumeFallback?.(error.message) ?? Effect.void),
          Effect.andThen(open("start", input.client.request("thread/start", startParams))),
        ),
    ),
  );
};

type CodexThreadTurnsMethod = "thread/read" | "thread/turns/list";

interface CodexThreadTurnsClient {
  readonly request: <M extends CodexThreadTurnsMethod>(
    method: M,
    payload: CodexRpc.ClientRequestParamsByMethod[M],
  ) => Effect.Effect<CodexRpc.ClientRequestResponsesByMethod[M], CodexErrors.CodexAppServerError>;
}

/**
 * Reads a Codex thread and every one of its turns. Paginated threads (the
 * default for new threads since Codex 0.159) are paged through
 * `thread/turns/list`: Codex deprecates full-history `thread/read` for them
 * and answers each one with a deprecation notice that would land in the
 * user's chat. Legacy threads keep the single full read.
 */
export const readCodexThreadTurns = (input: {
  readonly client: CodexThreadTurnsClient;
  readonly threadId: string;
  /** "notLoaded" when only turn ids and statuses are needed. */
  readonly itemsView: "notLoaded" | "full";
}): Effect.Effect<
  {
    readonly thread: EffectCodexSchema.V2ThreadReadResponse["thread"];
    readonly turns: ReadonlyArray<CodexThreadTurn>;
  },
  CodexErrors.CodexAppServerError
> =>
  Effect.gen(function* () {
    const { client, threadId } = input;
    const { thread } = yield* client.request("thread/read", { threadId, includeTurns: false });
    if (thread.historyMode !== "paginated") {
      const full = yield* client.request("thread/read", { threadId, includeTurns: true });
      return { thread: full.thread, turns: full.thread.turns };
    }
    const turns: Array<CodexThreadTurn> = [];
    let cursor: string | undefined;
    do {
      const page = yield* client.request("thread/turns/list", {
        threadId,
        sortDirection: "asc",
        itemsView: input.itemsView,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      turns.push(...page.data);
      const nextCursor = page.nextCursor?.trim() || undefined;
      cursor = nextCursor === cursor ? undefined : nextCursor;
    } while (cursor !== undefined);
    return { thread, turns };
  });

type CodexRollbackMethod =
  | CodexThreadTurnsMethod
  | "thread/revert"
  | "thread/resume"
  | "thread/fork"
  | "thread/start";

interface CodexRollbackClient {
  readonly request: <M extends CodexRollbackMethod>(
    method: M,
    payload: CodexRpc.ClientRequestParamsByMethod[M],
  ) => Effect.Effect<CodexRpc.ClientRequestResponsesByMethod[M], CodexErrors.CodexAppServerError>;
}

export interface CodexThreadRollbackResult {
  /** The surviving turns. Their items are empty in one corner: Codex
   *  confirmed a revert and the read-back after it failed. */
  readonly snapshot: CodexThreadSnapshot;
  /** Set when the surviving history now lives in a new provider thread (a
   *  fork, or a fresh thread when nothing survives) that the session must
   *  adopt. The superseded thread intentionally survives: it still holds the
   *  undone turns. */
  readonly replacementProviderThreadId?: string;
}

/** Codex refused the fork cut point, e.g. a legacy rollout whose turns have
 *  generated ids and no persisted boundary to cut at. */
const isForkBoundaryRejectedError = (error: unknown): boolean =>
  isCodexAppServerRequestError(error) && error.code === -32600;

/**
 * Undoes the last `numTurns` turns of a Codex thread.
 *
 * Paginated threads (every new thread since Codex 0.159) are reverted in
 * place with `thread/revert`: the same provider thread keeps its goal and
 * settings, and no copy piles up in the user's Codex session list.
 *
 * Legacy threads, and any revert that fails or keeps the undone turns, fork
 * the surviving history into a new provider thread instead (Codex removed the
 * in-place `thread/rollback` in 0.159). Keeping some turns forks through the
 * last survivor (`lastTurnId`); undoing every turn forks before the first turn
 * (`beforeTurnId`), and falls back to a fresh thread, which is the same empty
 * conversation, when Codex can't cut there. Forks carry the thread's goal
 * without restarting it; the user's next turn picks it back up. The
 * fresh-thread fallback does not: it only serves legacy rollouts and old
 * app-servers, both older than goals.
 *
 * A fork that still holds the first undone turn (an app-server that ignores
 * an unknown boundary copies everything) is never adopted, and a running turn
 * is refused rather than reverted or forked, since it would keep working.
 */
export const rollbackCodexThread = (input: {
  readonly client: CodexRollbackClient;
  readonly threadId: ThreadId;
  readonly providerThreadId: string;
  readonly numTurns: number;
  readonly cwd: string;
  readonly runtimeMode: RuntimeMode;
  readonly model: string | undefined;
  readonly serviceTier: CodexServiceTierOverride | undefined;
  /** See codexThreadDeveloperInstructions. */
  readonly developerInstructions?: string | undefined;
}): Effect.Effect<CodexThreadRollbackResult, CodexErrors.CodexAppServerError> =>
  Effect.gen(function* () {
    const { client, providerThreadId, numTurns } = input;
    const freshThread = (reason: string) =>
      Effect.logWarning("codex thread rollback fell back to a fresh thread", {
        threadId: input.threadId,
        providerThreadId,
        reason,
      }).pipe(
        Effect.andThen(
          withCodexRequestTimeout(
            "start a Codex thread to roll back",
            client.request(
              "thread/start",
              buildThreadStartParams({
                cwd: input.cwd,
                runtimeMode: input.runtimeMode,
                model: input.model,
                serviceTier: input.serviceTier,
                developerInstructions: input.developerInstructions,
              }),
            ),
          ),
        ),
        Effect.map((started): CodexThreadRollbackResult => ({
          snapshot: threadSnapshot(started.thread.id, []),
          replacementProviderThreadId: started.thread.id,
        })),
      );

    const current = yield* readCodexThreadTurns({
      client,
      threadId: providerThreadId,
      itemsView: "notLoaded",
    });
    if (current.turns.some((turn) => turn.status === "inProgress")) {
      return yield* CodexErrors.CodexAppServerRequestError.invalidRequest(
        "Stop the running turn before reverting this conversation.",
      );
    }
    const survivingTurnCount = Math.max(current.turns.length - numTurns, 0);
    const firstUndoneTurn = current.turns[survivingTurnCount];
    if (firstUndoneTurn === undefined) {
      return { snapshot: threadSnapshot(providerThreadId, current.turns) };
    }
    const lastSurvivingTurn = current.turns[survivingTurnCount - 1];
    const cannotCut = (reason: string) =>
      lastSurvivingTurn === undefined
        ? freshThread(reason)
        : Effect.fail(
            CodexErrors.CodexAppServerRequestError.invalidRequest(
              `This Codex version can't revert part of a conversation (${reason}). Update Codex and try again.`,
            ),
          );

    if (current.thread.historyMode === "paginated") {
      const reverted = yield* withCodexRequestTimeout(
        "revert a Codex thread",
        client.request("thread/revert", {
          threadId: providerThreadId,
          beforeTurnId: firstUndoneTurn.id,
        }),
      ).pipe(Effect.result);
      // Codex commits the new history before it reloads the thread, so even a
      // failed or timed-out revert may have landed: read back before deciding.
      const readBack = yield* withCodexRequestTimeout(
        "read back a reverted Codex thread",
        readCodexThreadTurns({ client, threadId: providerThreadId, itemsView: "full" }),
      ).pipe(Effect.result);
      if (
        Result.isSuccess(readBack) &&
        !readBack.success.turns.some((turn) => turn.id === firstUndoneTurn.id)
      ) {
        if (Result.isFailure(reverted)) {
          // It landed but the reload failed, which leaves the thread unloaded
          // and the next turn with nothing to run on: load it again.
          const { threadSource: _threadSource, ...resumeParams } = buildThreadStartParams({
            cwd: input.cwd,
            runtimeMode: input.runtimeMode,
            model: input.model,
            serviceTier: input.serviceTier,
            developerInstructions: input.developerInstructions,
          });
          yield* withCodexRequestTimeout(
            "reload a reverted Codex thread",
            client.request("thread/resume", {
              threadId: providerThreadId,
              excludeTurns: true,
              ...resumeParams,
            }),
          );
        }
        return { snapshot: threadSnapshot(providerThreadId, readBack.success.turns) };
      }
      if (Result.isFailure(readBack)) {
        if (Result.isFailure(reverted)) {
          // Neither answer says what the thread holds now; forking could cut
          // at turns that are already gone.
          return yield* Effect.fail(reverted.failure);
        }
        yield* Effect.logWarning("codex thread revert succeeded but its read-back failed", {
          threadId: input.threadId,
          providerThreadId,
          cause: readBack.failure.message,
        });
        return {
          snapshot: threadSnapshot(providerThreadId, current.turns.slice(0, survivingTurnCount)),
        };
      }
      if (Result.isFailure(reverted) && isCodexRequestTimeoutError(reverted.failure)) {
        // The revert may still land; a fork now would race it.
        return yield* Effect.fail(reverted.failure);
      }
      yield* Effect.logWarning("codex thread revert fell back to a fork", {
        threadId: input.threadId,
        providerThreadId,
        reason: Result.isFailure(reverted)
          ? reverted.failure.message
          : "the revert kept the undone turns",
      });
    }

    const fork = yield* withCodexRequestTimeout(
      "fork a Codex thread to roll back",
      client.request("thread/fork", {
        ...buildThreadForkParams({
          sourceThreadId: providerThreadId,
          lastTurnId: lastSurvivingTurn?.id,
          cwd: input.cwd,
          runtimeMode: input.runtimeMode,
          model: input.model,
          serviceTier: input.serviceTier,
          developerInstructions: input.developerInstructions,
        }),
        ...(lastSurvivingTurn === undefined ? { beforeTurnId: firstUndoneTurn.id } : {}),
        deferGoalContinuation: true,
      }),
    ).pipe(Effect.result);
    if (Result.isFailure(fork)) {
      const canFallBack =
        isNativeThreadForkUnsupportedError(fork.failure) ||
        (lastSurvivingTurn === undefined && isForkBoundaryRejectedError(fork.failure));
      return yield* canFallBack ? cannotCut(fork.failure.message) : Effect.fail(fork.failure);
    }
    const replacementProviderThreadId = fork.success.thread.id;
    const forked = yield* readCodexThreadTurns({
      client,
      threadId: replacementProviderThreadId,
      itemsView: "full",
    });
    if (forked.turns.some((turn) => turn.id === firstUndoneTurn.id)) {
      return yield* cannotCut("the fork kept the undone turns");
    }
    return {
      snapshot: threadSnapshot(replacementProviderThreadId, forked.turns),
      replacementProviderThreadId,
    } satisfies CodexThreadRollbackResult;
  });

function readNotificationThreadId(notification: CodexServerNotification): string | undefined {
  switch (notification.method) {
    case "thread/started":
      return notification.params.thread.id;
    case "error":
    case "thread/status/changed":
    case "thread/archived":
    case "thread/deleted":
    case "thread/unarchived":
    case "thread/closed":
    case "thread/reverted":
    case "thread/name/updated":
    case "thread/settings/updated":
    case "thread/tokenUsage/updated":
    case "thread/goal/updated":
    case "thread/goal/cleared":
    case "turn/started":
    case "model/safetyBuffering/updated":
    case "modelProvider/authRecoveryStarted":
    case "modelProvider/authRecoveryCompleted":
    case "hook/started":
    case "turn/completed":
    case "hook/completed":
    case "turn/diff/updated":
    case "turn/plan/updated":
    case "item/started":
    case "item/autoApprovalReview/started":
    case "item/autoApprovalReview/completed":
    case "autoApprovalReview/strictReviewRequired":
    case "item/completed":
    case "rawResponseItem/completed":
    case "item/agentMessage/delta":
    case "item/plan/delta":
    case "item/commandExecution/outputDelta":
    case "item/commandExecution/terminalInteraction":
    case "item/fileChange/outputDelta":
    case "item/fileChange/patchUpdated":
    case "serverRequest/resolved":
    case "item/mcpToolCall/progress":
    case "item/reasoning/summaryTextDelta":
    case "item/reasoning/summaryPartAdded":
    case "item/reasoning/textDelta":
    case "thread/compacted":
    case "thread/realtime/started":
    case "thread/realtime/itemAdded":
    case "thread/realtime/transcript/delta":
    case "thread/realtime/transcript/done":
    case "thread/realtime/outputAudio/delta":
    case "thread/realtime/sdp":
    case "thread/realtime/error":
    case "thread/realtime/closed":
      return notification.params.threadId;
    default:
      return undefined;
  }
}

function readRawResponseItemId(item: unknown): string | undefined {
  if (!item || typeof item !== "object") {
    return undefined;
  }
  const record = item as Record<string, unknown>;
  for (const key of ["id", "call_id"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value;
    }
  }
  return undefined;
}

function readRouteFields(notification: CodexServerNotification): {
  readonly turnId: TurnId | undefined;
  readonly itemId: ProviderItemId | undefined;
} {
  switch (notification.method) {
    case "thread/started":
      return {
        turnId: undefined,
        itemId: undefined,
      };
    case "turn/started":
    case "turn/completed":
      return {
        turnId: TurnId.make(notification.params.turn.id),
        itemId: undefined,
      };
    case "error":
      return {
        turnId: TurnId.make(notification.params.turnId),
        itemId: undefined,
      };
    case "turn/diff/updated":
    case "turn/plan/updated":
    case "model/safetyBuffering/updated":
    case "modelProvider/authRecoveryStarted":
    case "modelProvider/authRecoveryCompleted":
    case "autoApprovalReview/strictReviewRequired":
      return {
        turnId: TurnId.make(notification.params.turnId),
        itemId: undefined,
      };
    case "rawResponseItem/completed":
      return {
        turnId: TurnId.make(notification.params.turnId),
        itemId: Option.fromNullishOr(readRawResponseItemId(notification.params.item)).pipe(
          Option.map(ProviderItemId.make),
          Option.getOrUndefined,
        ),
      };
    case "serverRequest/resolved":
      return {
        turnId: undefined,
        itemId: undefined,
      };
    case "item/started":
    case "item/completed":
      return {
        turnId: TurnId.make(notification.params.turnId),
        itemId: ProviderItemId.make(notification.params.item.id),
      };
    case "item/agentMessage/delta":
    case "item/plan/delta":
    case "item/commandExecution/outputDelta":
    case "item/commandExecution/terminalInteraction":
    case "item/fileChange/outputDelta":
    case "item/fileChange/patchUpdated":
    case "item/reasoning/summaryTextDelta":
    case "item/reasoning/summaryPartAdded":
    case "item/reasoning/textDelta":
      return {
        turnId: TurnId.make(notification.params.turnId),
        itemId: ProviderItemId.make(notification.params.itemId),
      };
    default:
      return {
        turnId: undefined,
        itemId: undefined,
      };
  }
}

export function rememberCollabReceiverTurns(
  collabReceiverTurns: Map<string, TurnId>,
  notification: CodexServerNotification,
  parentTurnId: TurnId | undefined,
  rootThreadId?: string,
): void {
  if (!parentTurnId) {
    return;
  }

  if (notification.method !== "item/started" && notification.method !== "item/completed") {
    return;
  }

  for (const receiverThreadId of readCollabReceiverThreadIds(notification)) {
    // A child may send input or activity back to its root conversation. The
    // root must never enter the child-route map or its terminal notifications
    // will subsequently be suppressed as child lifecycle noise.
    if (receiverThreadId === rootThreadId) {
      continue;
    }
    collabReceiverTurns.set(receiverThreadId, parentTurnId);
  }
}

export function readCollabParentTurnId(input: {
  readonly collabReceiverTurns: ReadonlyMap<string, TurnId>;
  readonly providerConversationId: string | undefined;
  readonly rootThreadId: string | undefined;
}): TurnId | undefined {
  if (
    input.providerConversationId === undefined ||
    input.providerConversationId === input.rootThreadId
  ) {
    return undefined;
  }
  return input.collabReceiverTurns.get(input.providerConversationId);
}

/** Seed routing as soon as Codex announces a spawned thread. In app-server v2
 *  this notification can arrive before the parent collab item, so waiting for
 *  item/started would drop the child's first deltas as foreign-thread noise. */
export function rememberCollabThreadStartTurn(
  collabReceiverTurns: Map<string, TurnId>,
  notification: CodexServerNotification,
  input: {
    readonly rootThreadId: string | undefined;
    readonly activeRootTurnId: TurnId | undefined;
  },
): void {
  if (notification.method !== "thread/started") {
    return;
  }
  const thread = notification.params.thread;
  if (thread.id === input.rootThreadId) {
    return;
  }
  const sourceMetadata = readSubAgentSourceMetadata(thread.source);
  const parentThreadId =
    readTrimmedString(thread.parentThreadId) ?? sourceMetadata?.parentAgentThreadId;
  if (!parentThreadId) {
    return;
  }
  const parentTurnId =
    parentThreadId === input.rootThreadId
      ? input.activeRootTurnId
      : collabReceiverTurns.get(parentThreadId);
  if (parentTurnId) {
    collabReceiverTurns.set(thread.id, parentTurnId);
  }
}

export function readCollabReceiverThreadIds(
  notification: CodexServerNotification,
): ReadonlyArray<string> {
  if (notification.method !== "item/started" && notification.method !== "item/completed") {
    return [];
  }

  const item = notification.params.item;
  if (item.type === "collabAgentToolCall") {
    return item.receiverThreadIds;
  }
  if (item.type === "subAgentActivity") {
    return [item.agentThreadId];
  }
  return [];
}

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readSubAgentSourceMetadata(source: unknown): CollabChildThreadMetadata | undefined {
  if (!source || typeof source !== "object") {
    return undefined;
  }

  const subAgent = (source as Record<string, unknown>).subAgent;
  if (!subAgent || typeof subAgent !== "object") {
    return undefined;
  }

  const threadSpawn = (subAgent as Record<string, unknown>).thread_spawn;
  if (!threadSpawn || typeof threadSpawn !== "object") {
    return undefined;
  }

  const threadSpawnRecord = threadSpawn as Record<string, unknown>;
  const agentNickname = readTrimmedString(threadSpawnRecord.agent_nickname);
  const agentRole = readTrimmedString(threadSpawnRecord.agent_role);
  const agentPath = readTrimmedString(threadSpawnRecord.agent_path);
  const parentAgentThreadId = readTrimmedString(threadSpawnRecord.parent_thread_id);
  const depth =
    typeof threadSpawnRecord.depth === "number" && Number.isInteger(threadSpawnRecord.depth)
      ? threadSpawnRecord.depth
      : undefined;
  return agentNickname || agentRole || agentPath || parentAgentThreadId || depth !== undefined
    ? {
        ...(agentNickname ? { agentNickname } : {}),
        ...(agentRole ? { agentRole } : {}),
        ...(agentPath ? { agentPath } : {}),
        ...(parentAgentThreadId ? { parentAgentThreadId } : {}),
        ...(depth !== undefined ? { depth } : {}),
      }
    : undefined;
}

function mergeCollabChildThreadMetadata(
  current: CollabChildThreadMetadata | undefined,
  incoming: CollabChildThreadMetadata,
): CollabChildThreadMetadata {
  return {
    ...current,
    ...(incoming.agentNickname ? { agentNickname: incoming.agentNickname } : {}),
    ...(incoming.agentRole ? { agentRole: incoming.agentRole } : {}),
    ...(incoming.agentPath ? { agentPath: incoming.agentPath } : {}),
    ...(incoming.parentAgentThreadId ? { parentAgentThreadId: incoming.parentAgentThreadId } : {}),
    ...(incoming.depth !== undefined ? { depth: incoming.depth } : {}),
  };
}

export function readCollabChildThreadMetadata(
  notification: CodexServerNotification,
): { readonly threadId: string; readonly metadata: CollabChildThreadMetadata } | undefined {
  if (notification.method !== "thread/started") {
    return undefined;
  }

  const thread = notification.params.thread;
  const sourceMetadata = readSubAgentSourceMetadata(thread.source);
  const agentNickname = readTrimmedString(thread.agentNickname) ?? sourceMetadata?.agentNickname;
  const agentRole = readTrimmedString(thread.agentRole) ?? sourceMetadata?.agentRole;
  const parentAgentThreadId =
    readTrimmedString(thread.parentThreadId) ?? sourceMetadata?.parentAgentThreadId;
  const metadata = {
    ...(agentNickname ? { agentNickname } : {}),
    ...(agentRole ? { agentRole } : {}),
    ...(sourceMetadata?.agentPath ? { agentPath: sourceMetadata.agentPath } : {}),
    ...(parentAgentThreadId ? { parentAgentThreadId } : {}),
    ...(sourceMetadata?.depth !== undefined ? { depth: sourceMetadata.depth } : {}),
  };

  return Object.keys(metadata).length > 0 ? { threadId: thread.id, metadata } : undefined;
}

function rememberCollabChildThreadMetadata(
  childThreadMetadata: Map<string, CollabChildThreadMetadata>,
  notification: CodexServerNotification,
): void {
  const childMetadata = readCollabChildThreadMetadata(notification);
  if (!childMetadata) {
    return;
  }

  childThreadMetadata.set(
    childMetadata.threadId,
    mergeCollabChildThreadMetadata(
      childThreadMetadata.get(childMetadata.threadId),
      childMetadata.metadata,
    ),
  );
}

function readCollabAgentMetadataForThreadIds(
  receiverThreadIds: ReadonlyArray<string>,
  childThreadMetadata: ReadonlyMap<string, CollabChildThreadMetadata>,
): CollabChildThreadMetadata | undefined {
  for (const receiverThreadId of receiverThreadIds) {
    const metadata = childThreadMetadata.get(receiverThreadId);
    if (metadata) {
      return metadata;
    }
  }
  return undefined;
}

export function enrichCollabAgentToolPayload(
  notification: CodexServerNotification,
  childThreadMetadata: ReadonlyMap<string, CollabChildThreadMetadata>,
  isChildThread = false,
): unknown {
  if (notification.method === "thread/started" && isChildThread) {
    const agentThreadId = notification.params.thread.id;
    const metadata = childThreadMetadata.get(agentThreadId);
    return {
      ...notification.params,
      subagentMetadata: {
        agentThreadId,
        ...metadata,
      },
    };
  }

  if (notification.method === "thread/settings/updated" && isChildThread) {
    const agentThreadId = notification.params.threadId;
    const metadata = childThreadMetadata.get(agentThreadId);
    return {
      ...notification.params,
      subagentMetadata: {
        agentThreadId,
        ...metadata,
      },
    };
  }

  if (notification.method !== "item/started" && notification.method !== "item/completed") {
    return notification.params;
  }

  const item = notification.params.item;
  if (item.type !== "collabAgentToolCall" && item.type !== "subAgentActivity") {
    return notification.params;
  }

  const receiverThreadIds =
    item.type === "collabAgentToolCall" ? item.receiverThreadIds : [item.agentThreadId];
  const metadata = readCollabAgentMetadataForThreadIds(receiverThreadIds, childThreadMetadata);
  if (!metadata) {
    return notification.params;
  }

  const itemRecord = item as typeof item & {
    readonly agentNickname?: string | null;
    readonly agentRole?: string | null;
  };
  const agentNickname = readTrimmedString(itemRecord.agentNickname) ?? metadata.agentNickname;
  const agentRole = readTrimmedString(itemRecord.agentRole) ?? metadata.agentRole;
  if (
    !agentNickname &&
    !agentRole &&
    !metadata.agentPath &&
    !metadata.parentAgentThreadId &&
    metadata.depth === undefined
  ) {
    return notification.params;
  }

  return {
    ...notification.params,
    item: {
      ...item,
      ...(agentNickname ? { agentNickname } : {}),
      ...(agentRole ? { agentRole } : {}),
      ...(metadata.agentPath ? { agentPath: metadata.agentPath } : {}),
      ...(metadata.parentAgentThreadId
        ? { parentAgentThreadId: metadata.parentAgentThreadId }
        : {}),
      ...(metadata.depth !== undefined ? { depth: metadata.depth } : {}),
    },
  };
}

/** Converts a child's real turn lifecycle into a roster update. The caller
 *  must establish that the notification belongs to a known child first. */
export function readCollabChildTurnStatus(
  notification: CodexServerNotification,
): SubagentMetadataUpdatedPayload | undefined {
  if (notification.method === "turn/started") {
    return { agentThreadId: notification.params.threadId, status: "running" };
  }
  if (notification.method === "turn/completed") {
    const status = notification.params.turn.status;
    if (status === "inProgress") return undefined;
    return { agentThreadId: notification.params.threadId, status };
  }
  return undefined;
}

/** Child-conversation notifications that describe the child's own turn rather
 *  than work done inside the parent's. Mapped onto the parent turn they would
 *  overwrite the parent's state: a child's `turn/diff/updated` covers only its
 *  own edits, so letting it through would replace the parent's cumulative diff
 *  evidence with a subset. The child's item lifecycle still flows through. */
export function shouldSuppressChildConversationNotification(
  method: CodexRpc.ServerNotificationMethod,
): boolean {
  return (
    method === "thread/status/changed" ||
    method === "thread/archived" ||
    method === "thread/unarchived" ||
    method === "thread/closed" ||
    method === "thread/compacted" ||
    method === "thread/name/updated" ||
    method === "thread/tokenUsage/updated" ||
    method === "turn/started" ||
    method === "turn/completed" ||
    method === "turn/diff/updated" ||
    method === "turn/plan/updated" ||
    method === "item/plan/delta"
  );
}

function toCodexUserInputAnswer(
  questionId: string,
  value: ProviderUserInputAnswers[string],
): Effect.Effect<
  EffectCodexSchema.ToolRequestUserInputResponse__ToolRequestUserInputAnswer,
  CodexSessionRuntimeInvalidUserInputAnswersError
> {
  if (typeof value === "string") {
    return Effect.succeed({ answers: [value] });
  }
  if (Array.isArray(value)) {
    const answers = value.filter((entry): entry is string => typeof entry === "string");
    return Effect.succeed({ answers });
  }
  if (isCodexUserInputAnswerObject(value)) {
    return Effect.succeed({ answers: value.answers });
  }
  return Effect.fail(new CodexSessionRuntimeInvalidUserInputAnswersError({ questionId }));
}

function toCodexUserInputAnswers(
  answers: ProviderUserInputAnswers,
): Effect.Effect<
  EffectCodexSchema.ToolRequestUserInputResponse["answers"],
  CodexSessionRuntimeInvalidUserInputAnswersError
> {
  return Effect.forEach(
    Object.entries(answers),
    ([questionId, value]) =>
      toCodexUserInputAnswer(questionId, value).pipe(
        Effect.map((answer) => [questionId, answer] as const),
      ),
    { concurrency: 1 },
  ).pipe(Effect.map((entries) => Object.fromEntries(entries)));
}

function toProtocolParseError(
  detail: string,
  cause: Schema.SchemaError,
): CodexErrors.CodexAppServerProtocolParseError {
  return new CodexErrors.CodexAppServerProtocolParseError({
    detail: `${detail}: ${formatSchemaIssue(cause.issue)}`,
    cause,
  });
}

function currentProviderThreadId(session: ProviderSession): string | undefined {
  return session.providerThreadId ?? readResumeCursorThreadId(session.resumeCursor);
}

export function shouldAcceptCodexNotificationForSession(input: {
  readonly currentProviderThreadId: string | undefined;
  readonly notificationThreadId: string | undefined;
  readonly isKnownChildThread?: boolean;
}): boolean {
  if (!input.currentProviderThreadId || !input.notificationThreadId) {
    return true;
  }
  return (
    input.notificationThreadId === input.currentProviderThreadId ||
    input.isKnownChildThread === true
  );
}

function updateSession(
  sessionRef: Ref.Ref<ProviderSession>,
  updates: Partial<ProviderSession>,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    yield* Ref.update(sessionRef, (session) => ({
      ...session,
      ...updates,
      updatedAt,
    }));
  });
}

function threadSnapshot(
  threadId: string,
  turns: ReadonlyArray<CodexThreadTurn>,
): CodexThreadSnapshot {
  return {
    threadId,
    turns: turns.map((turn) => ({ id: TurnId.make(turn.id), items: turn.items })),
  };
}

/**
 * Starts a session in its own child of the caller's scope, so `close` can end
 * it on its own; closing the caller's scope still ends it too.
 */
export const makeCodexSessionRuntime = (
  options: CodexSessionRuntimeOptions,
): Effect.Effect<
  CodexSessionRuntimeShape,
  CodexErrors.CodexAppServerError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Scope.Scope
> =>
  Effect.gen(function* () {
    const runtimeScope = yield* Scope.fork(yield* Scope.Scope, "sequential");
    return yield* makeCodexSessionRuntimeIn(options, runtimeScope).pipe(
      Scope.provide(runtimeScope),
    );
  });

const makeCodexSessionRuntimeIn = (
  options: CodexSessionRuntimeOptions,
  runtimeScope: Scope.Closeable,
): Effect.Effect<
  CodexSessionRuntimeShape,
  CodexErrors.CodexAppServerError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Scope.Scope
> =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    // Resolved once per session in the background while `codex app-server`
    // spawns and initializes, since neither is needed until the first turn.
    const runsInManagedWorktreeFiber = yield* isLinkedWorktreeCheckout(options.cwd).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.forkIn(runtimeScope),
    );
    const runsInManagedWorktree = Fiber.join(runsInManagedWorktreeFiber);
    // The page tools' image folder is forked only once `start()` begins so a
    // standby `initializeOnly()` process leaves no temp folder on disk if its
    // draft is abandoned.
    let agentPageAssetsDirFiber: Fiber.Fiber<string | undefined, never> | undefined;
    const ensureAgentPageAssetsDirStarted = () =>
      options.agentPages === true &&
      options.lockdown === undefined &&
      agentPageAssetsDirFiber === undefined
        ? ensurePageAssetsDir(parseSessionKey(options.threadId).threadId).pipe(
            Effect.map((dir): string | undefined => dir),
            Effect.orElseSucceed(() => undefined),
            Effect.forkIn(runtimeScope),
            Effect.tap((fiber) =>
              Effect.sync(() => {
                agentPageAssetsDirFiber = fiber;
              }),
            ),
            Effect.asVoid,
          )
        : Effect.void;
    const resolveAgentPageAssetsDir = Effect.suspend(() =>
      agentPageAssetsDirFiber !== undefined
        ? Fiber.join(agentPageAssetsDirFiber)
        : Effect.succeed<string | undefined>(undefined),
    );
    const events = yield* Queue.unbounded<ProviderEvent>();
    const pendingApprovalsRef = yield* Ref.make(new Map<ApprovalRequestId, PendingApproval>());
    const approvalCorrelationsRef = yield* Ref.make(new Map<string, ApprovalCorrelation>());
    const pendingUserInputsRef = yield* Ref.make(new Map<ApprovalRequestId, PendingUserInput>());
    const collabReceiverTurns = new Map<string, TurnId>();
    const collabChildThreadMetadata = new Map<string, CollabChildThreadMetadata>();
    const closedRef = yield* Ref.make(false);

    // `~` is not shell-expanded when env vars are set via
    // `child_process.spawn`; `expandHomePath` lets a configured
    // `CODEX_HOME=~/.codex_work` reach codex as an absolute path.
    const resolvedHomePath = options.homePath ? expandHomePath(options.homePath) : undefined;
    const lockdown = options.lockdown;
    // A side answer borrows the user's sign-in read-only: a ChatGPT token is
    // handed over after initialize, an API key through the environment.
    const borrowedSignIn =
      lockdown !== undefined
        ? yield* lockdown.signIn({}).pipe(
            Effect.mapError(
              (cause) =>
                new CodexErrors.CodexAppServerSpawnError({
                  command: options.binaryPath,
                  cause,
                }),
            ),
          )
        : undefined;
    // The MCP servers are named at spawn, and this runtime's credential
    // travels in the environment so it never appears in argv. A side answer
    // never gets the browser; in a room it gets the room's read tools. The
    // credential dies with the runtime's scope, whichever way it ends.
    const roomTools = options.roomTools === true;
    // The room endpoint, with every room tool its kind allows or the app
    // guide alone (roomEndpointGrant).
    const roomGrant = roomEndpointGrant(options, lockdown?.kind);
    const agentPages = options.agentPages === true && lockdown === undefined;
    const commandRequests = options.commandRequests === true && lockdown === undefined;
    const deviceTools = options.deviceTools === true && lockdown === undefined;
    const computerTools = options.computerTools === true && lockdown === undefined;
    const credential =
      lockdown === undefined || roomGrant.attach
        ? yield* mcpSessionRegistry.credentialFor({
            sessionKey: options.threadId,
            browser: lockdown === undefined,
            room: roomGrant.attach,
            pages: agentPages,
            commands: commandRequests,
            device: deviceTools,
            computer: computerTools,
            ...(lockdown !== undefined ? { sideKind: lockdown.kind } : {}),
            scheduledRun: options.scheduledRunTools === true,
            guideOnly: roomGrant.guideOnly,
          })
        : undefined;
    if (credential !== undefined) {
      yield* Scope.addFinalizer(
        runtimeScope,
        mcpSessionRegistry.revoke(options.threadId, credential.generation),
      );
    }
    // A side answer runs in its own temporary home with a copied rollout;
    // inheriting CODEX_SQLITE_HOME would point it at the user's real DB.
    const baseEnv =
      lockdown !== undefined
        ? withoutCodexSqliteHome(options.environment ?? process.env)
        : (options.environment ?? process.env);
    const env = {
      ...baseEnv,
      ...(resolvedHomePath ? { CODEX_HOME: resolvedHomePath } : {}),
      ...(credential !== undefined ? { [CODEX_BROWSER_TOKEN_ENV_VAR]: credential.token } : {}),
      ...(borrowedSignIn?.kind === "apiKey" ? { OPENAI_API_KEY: borrowedSignIn.apiKey } : {}),
    };
    const roomServer = {
      url: mcpRoomEndpointUrl(options.serverPort),
      serverName: ROOM_MCP_SERVER_NAME,
    };
    const spawnPlan = planCliSpawn(
      options.binaryPath,
      lockdown !== undefined
        ? codexSideAnswerAppServerArgs({
            kind: lockdown.kind,
            ...(roomTools ? { room: { ...roomServer, tools: roomToolsFor(lockdown.kind) } } : {}),
          })
        : codexAppServerArgs({
            browser: {
              url: mcpEndpointUrl(options.serverPort),
              serverName: BROWSER_MCP_SERVER_NAME,
            },
            ...(roomGrant.attach ? { room: roomServer } : {}),
            ...(agentPages
              ? {
                  pages: {
                    url: mcpPagesEndpointUrl(options.serverPort),
                    serverName: PAGES_MCP_SERVER_NAME,
                  },
                }
              : {}),
            ...(commandRequests
              ? {
                  commands: {
                    url: mcpCommandsEndpointUrl(options.serverPort),
                    serverName: COMMANDS_MCP_SERVER_NAME,
                  },
                }
              : {}),
            ...(deviceTools
              ? {
                  device: {
                    url: mcpDeviceEndpointUrl(options.serverPort),
                    serverName: DEVICE_MCP_SERVER_NAME,
                  },
                }
              : {}),
            ...(computerTools
              ? {
                  computer: {
                    url: mcpComputerEndpointUrl(options.serverPort),
                    serverName: COMPUTER_MCP_SERVER_NAME,
                  },
                }
              : {}),
          }),
      env,
    );
    const child = yield* spawner
      .spawn(
        ChildProcess.make(
          spawnPlan.command,
          [...spawnPlan.args],
          hideWindowsConsole({
            cwd: options.cwd,
            env,
            forceKillAfter: CODEX_APP_SERVER_FORCE_KILL_AFTER,
            ...spawnPlan.options,
          }),
        ),
      )
      .pipe(
        Effect.provideService(Scope.Scope, runtimeScope),
        withCodexStartupSpan("CodexSessionRuntime.spawn"),
        Effect.mapError(
          (cause) =>
            new CodexErrors.CodexAppServerSpawnError({
              command: [spawnPlan.command, ...spawnPlan.args].join(" "),
              cause,
            }),
        ),
      );

    const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
    const offerEvent = (event: ProviderEvent) => Queue.offer(events, event).pipe(Effect.asVoid);

    const emitEvent = (event: Omit<ProviderEvent, "id" | "provider" | "createdAt">) =>
      Effect.gen(function* () {
        const id = yield* randomUUIDv4;
        return yield* offerEvent({
          id: EventId.make(id),
          provider: PROVIDER,
          ...(options.providerInstanceId ? { providerInstanceId: options.providerInstanceId } : {}),
          createdAt: yield* nowIso,
          ...event,
        });
      });

    const stderrClassifier = makeCodexStderrLineClassifier();
    const home = env.CODEX_HOME || expandHomePath("~/.codex");
    const readModelCache = fileSystem.readFileString(`${home}/models_cache.json`);
    const clientContext = yield* CodexClient.layerChildProcess(child, {
      bufferNotifications: false,
      bufferRequests: false,
      onStderrLine: (line) =>
        Effect.gen(function* () {
          const classified = stderrClassifier.classify(line);
          if (
            !classified ||
            (yield* canIgnoreModelRefreshFailure(classified.message, readModelCache))
          ) {
            return;
          }
          yield* emitEvent({
            kind: "notification",
            threadId: options.threadId,
            method: "process/stderr",
            message: classified.message,
          });
        }),
    }).pipe(
      Layer.build,
      Effect.provideService(Scope.Scope, runtimeScope),
      withCodexStartupSpan("CodexSessionRuntime.connect"),
    );
    const client = yield* Effect.service(CodexClient.CodexAppServerClient).pipe(
      Effect.provide(clientContext),
    );
    const serverNotifications = yield* Queue.unbounded<CodexServerNotification>();

    const sessionCreatedAt = yield* nowIso;
    const initialSession = {
      provider: PROVIDER,
      ...(options.providerInstanceId ? { providerInstanceId: options.providerInstanceId } : {}),
      status: "connecting",
      runtimeMode: options.runtimeMode,
      cwd: options.cwd,
      ...(options.model ? { model: options.model } : {}),
      threadId: options.threadId,
      ...(options.resumeCursor !== undefined ? { resumeCursor: options.resumeCursor } : {}),
      ...(roomTools ? { roomTools: true } : {}),
      createdAt: sessionCreatedAt,
      updatedAt: sessionCreatedAt,
    } satisfies ProviderSession;
    const sessionRef = yield* Ref.make<ProviderSession>(initialSession);
    const emitSessionEvent = (method: string, message: string) =>
      emitEvent({
        kind: "session",
        threadId: options.threadId,
        method,
        message,
      });

    const settlePendingApprovals = (decision: ProviderApprovalDecision) =>
      Ref.get(pendingApprovalsRef).pipe(
        Effect.flatMap((pendingApprovals) =>
          Effect.forEach(
            Array.from(pendingApprovals.values()),
            (pendingApproval) =>
              Deferred.succeed(pendingApproval.decision, decision).pipe(Effect.ignore),
            { discard: true },
          ),
        ),
      );

    const settlePendingUserInputs = (answers: ProviderUserInputAnswers) =>
      Ref.getAndSet(pendingUserInputsRef, new Map()).pipe(
        Effect.flatMap((pendingUserInputs) =>
          Effect.forEach(
            Array.from(pendingUserInputs.values()),
            (pendingUserInput) =>
              Deferred.succeed(pendingUserInput.answers, answers).pipe(Effect.ignore),
            { discard: true },
          ),
        ),
      );

    const expirePendingUserInputs = (
      matches: (pending: PendingUserInput) => boolean,
      reason: "resolved" | "turn-completed",
    ) =>
      Effect.gen(function* () {
        const expired = yield* Ref.modify(pendingUserInputsRef, (current) => {
          const next = new Map(current);
          const expired = Array.from(current.values()).filter(matches);
          for (const pending of expired) next.delete(pending.requestId);
          return [expired, next];
        });
        for (const pending of expired) {
          yield* Deferred.succeed(pending.answers, {});
          yield* emitEvent({
            kind: "notification",
            threadId: options.threadId,
            method: "item/tool/requestUserInput/resolved",
            requestId: pending.requestId,
            ...(pending.turnId ? { turnId: pending.turnId } : {}),
            ...(pending.itemId ? { itemId: pending.itemId } : {}),
            payload: { reason },
          });
        }
      });

    const handleRawNotification = (notification: CodexServerNotification) =>
      Effect.gen(function* () {
        const route = readRouteFields(notification);
        rememberCollabChildThreadMetadata(collabChildThreadMetadata, notification);
        const providerConversationId = readNotificationThreadId(notification);
        const session = yield* Ref.get(sessionRef);
        const providerThreadId = currentProviderThreadId(session);
        rememberCollabThreadStartTurn(collabReceiverTurns, notification, {
          rootThreadId: providerThreadId,
          activeRootTurnId: session.activeTurnId,
        });
        const childParentTurnId = readCollabParentTurnId({
          collabReceiverTurns,
          providerConversationId,
          rootThreadId: providerThreadId,
        });

        if (
          !shouldAcceptCodexNotificationForSession({
            currentProviderThreadId: providerThreadId,
            notificationThreadId: providerConversationId,
            isKnownChildThread: childParentTurnId !== undefined,
          })
        ) {
          return;
        }

        const effectiveTurnId = childParentTurnId ?? route.turnId;
        rememberCollabReceiverTurns(
          collabReceiverTurns,
          notification,
          effectiveTurnId,
          providerThreadId,
        );
        if (childParentTurnId && shouldSuppressChildConversationNotification(notification.method)) {
          // Keep child turns out of the parent's lifecycle, but forward child
          // token usage for telemetry (never mapped onto the parent UI meter)
          // and child status to track real work after a follow-up.
          if (notification.method === "thread/tokenUsage/updated") {
            yield* emitEvent({
              kind: "notification",
              threadId: options.threadId,
              method: "subagent/tokenUsage/updated",
              ...(providerConversationId ? { providerThreadId: providerConversationId } : {}),
              turnId: childParentTurnId,
              payload: notification.params,
            });
            return;
          }
          const childStatus = readCollabChildTurnStatus(notification);
          if (childStatus) {
            yield* emitEvent({
              kind: "notification",
              threadId: options.threadId,
              method: "subagent/status/changed",
              ...(providerConversationId ? { providerThreadId: providerConversationId } : {}),
              turnId: childParentTurnId,
              payload: childStatus,
            });
          }
          return;
        }

        let requestId: ApprovalRequestId | undefined;
        let requestKind: ProviderRequestKind | undefined;
        let turnId = effectiveTurnId;
        let itemId = route.itemId;

        if (notification.method === "serverRequest/resolved") {
          const rawRequestId =
            typeof notification.params.requestId === "string"
              ? notification.params.requestId
              : String(notification.params.requestId);
          yield* expirePendingUserInputs(
            (pending) => pending.jsonRpcId === rawRequestId,
            "resolved",
          );
          const correlation = rawRequestId
            ? (yield* Ref.get(approvalCorrelationsRef)).get(rawRequestId)
            : undefined;
          if (correlation) {
            requestId = correlation.requestId;
            requestKind = correlation.requestKind;
            turnId = correlation.turnId ?? turnId;
            itemId = correlation.itemId ?? itemId;
            yield* Ref.update(approvalCorrelationsRef, (current) => {
              const next = new Map(current);
              next.delete(rawRequestId);
              return next;
            });
          }
        }

        if (notification.method === "thread/realtime/outputAudio/delta") {
          const audio = notification.params.audio;
          if (options.onRealtimeAudio) {
            yield* options.onRealtimeAudio({
              data: audio.data,
              sampleRate: audio.sampleRate,
              numChannels: audio.numChannels,
              ...(audio.samplesPerChannel !== undefined && audio.samplesPerChannel !== null
                ? { samplesPerChannel: audio.samplesPerChannel }
                : {}),
              ...(audio.itemId !== undefined && audio.itemId !== null
                ? { itemId: audio.itemId }
                : {}),
            });
          }
          return;
        }
        const payload = enrichCollabAgentToolPayload(
          notification,
          collabChildThreadMetadata,
          childParentTurnId !== undefined,
        );
        yield* emitEvent({
          kind: "notification",
          threadId: options.threadId,
          method: notification.method,
          ...(providerConversationId ? { providerThreadId: providerConversationId } : {}),
          ...(turnId ? { turnId } : {}),
          ...(itemId ? { itemId } : {}),
          ...(requestId ? { requestId } : {}),
          ...(requestKind ? { requestKind } : {}),
          ...(notification.method === "item/agentMessage/delta"
            ? { textDelta: notification.params.delta }
            : {}),
          ...(payload !== undefined ? { payload } : {}),
        });
      });

    const currentSessionProviderThreadId = Effect.map(Ref.get(sessionRef), currentProviderThreadId);

    yield* client.handleServerNotification("thread/started", (payload) =>
      currentSessionProviderThreadId.pipe(
        Effect.flatMap((providerThreadId) => {
          if (providerThreadId && payload.thread.id !== providerThreadId) {
            return Effect.void;
          }
          return updateSession(sessionRef, {
            resumeCursor: withProjectBriefHash({ threadId: payload.thread.id }),
            providerThreadId: payload.thread.id,
          });
        }),
      ),
    );

    yield* client.handleServerNotification("turn/started", (payload) =>
      currentSessionProviderThreadId.pipe(
        Effect.flatMap((providerThreadId) => {
          if (providerThreadId && payload.threadId !== providerThreadId) {
            return Effect.void;
          }
          return updateSession(sessionRef, {
            status: "running",
            activeTurnId: TurnId.make(payload.turn.id),
          });
        }),
      ),
    );

    yield* client.handleServerNotification("turn/completed", (payload) =>
      currentSessionProviderThreadId.pipe(
        Effect.flatMap((providerThreadId) => {
          if (providerThreadId && payload.threadId !== providerThreadId) {
            return Effect.void;
          }
          const lastError =
            payload.turn.status === "failed" && "error" in payload.turn && payload.turn.error
              ? payload.turn.error.message
              : undefined;
          return updateSession(sessionRef, {
            status: payload.turn.status === "failed" ? "error" : "ready",
            activeTurnId: undefined,
            ...(lastError ? { lastError } : {}),
          }).pipe(
            Effect.andThen(
              expirePendingUserInputs(
                (pending) => pending.turnId === payload.turn.id,
                "turn-completed",
              ),
            ),
          );
        }),
      ),
    );

    yield* client.handleServerNotification("error", (payload) =>
      currentSessionProviderThreadId.pipe(
        Effect.flatMap((providerThreadId) => {
          const payloadThreadId = payload.threadId;
          if (providerThreadId && payloadThreadId && payloadThreadId !== providerThreadId) {
            return Effect.void;
          }
          const errorMessage = payload.error.message;
          // An expired credential cannot heal by retrying: the app-server
          // would replay its full reconnect schedule (visible as 20-30s of
          // "reconnecting" noise) before failing with the same 401. Treat a
          // retrying auth error as terminal so the sign-in surface appears
          // on the first attempt instead of the last.
          const willRetry = payload.willRetry && !isProviderAuthErrorMessage(errorMessage);
          return updateSession(sessionRef, {
            status: willRetry ? "running" : "error",
            ...(errorMessage ? { lastError: errorMessage } : {}),
          });
        }),
      ),
    );

    // A side answer never reaches the user with a question or an approval:
    // anything that asks is declined on the spot, so no request is left
    // hanging. Codex should not ask at all (approvals are off, questions are
    // disabled, and no MCP server is loaded); this is the backstop.
    if (lockdown !== undefined) {
      // Codex asks after a 401: the token it holds was refused.
      const handedAccessTokenRef = yield* Ref.make(
        borrowedSignIn?.kind === "chatgpt" ? borrowedSignIn.accessToken : undefined,
      );
      yield* client.handleServerRequest("account/chatgptAuthTokens/refresh", () =>
        Ref.get(handedAccessTokenRef).pipe(
          Effect.flatMap((rejectedAccessToken) =>
            lockdown.signIn(rejectedAccessToken !== undefined ? { rejectedAccessToken } : {}),
          ),
          Effect.tap((signIn) =>
            signIn.kind === "chatgpt"
              ? Ref.set(handedAccessTokenRef, signIn.accessToken)
              : Effect.void,
          ),
          Effect.flatMap((signIn) =>
            signIn.kind === "chatgpt"
              ? Effect.succeed({
                  accessToken: signIn.accessToken,
                  chatgptAccountId: signIn.chatgptAccountId,
                  ...(signIn.chatgptPlanType !== undefined
                    ? { chatgptPlanType: signIn.chatgptPlanType }
                    : {}),
                })
              : Effect.fail(signIn),
          ),
          Effect.orDie,
        ),
      );
    }

    yield* client.handleServerRequest(
      "item/commandExecution/requestApproval",
      (payload, metadata) =>
        Effect.gen(function* () {
          if (lockdown !== undefined) {
            return {
              decision: "decline",
            } satisfies EffectCodexSchema.CommandExecutionRequestApprovalResponse;
          }
          if (
            payload.kind !== "writeStdin" &&
            typeof payload.command === "string" &&
            payload.command.trim().length > 0
          ) {
            const verdict = yield* agentGitGuardLookup.checkCommand({
              sessionKey: options.threadId,
              command: payload.command,
            });
            if (!verdict.allowed) {
              return {
                decision: "decline",
              } satisfies EffectCodexSchema.CommandExecutionRequestApprovalResponse;
            }
          }
          const requestId = ApprovalRequestId.make(yield* randomUUIDv4);
          const turnId = TurnId.make(payload.turnId);
          const itemId = ProviderItemId.make(payload.itemId);
          const decision = yield* Deferred.make<ProviderApprovalDecision>();
          // Typing into a terminal that is already running is its own ask.
          const requestKind = payload.kind === "writeStdin" ? "terminal-input" : "command";

          yield* Ref.update(pendingApprovalsRef, (current) => {
            const next = new Map(current);
            next.set(requestId, {
              requestId,
              jsonRpcId: String(metadata.id),
              requestKind,
              turnId,
              itemId,
              decision,
            });
            return next;
          });
          yield* Ref.update(approvalCorrelationsRef, (current) => {
            const next = new Map(current);
            next.set(String(metadata.id), {
              requestId,
              requestKind,
              turnId,
              itemId,
            });
            return next;
          });

          yield* emitEvent({
            kind: "request",
            threadId: options.threadId,
            method: "item/commandExecution/requestApproval",
            requestId,
            requestKind,
            ...(turnId ? { turnId } : {}),
            ...(itemId ? { itemId } : {}),
            payload,
          });

          const resolved = yield* Deferred.await(decision).pipe(
            Effect.ensuring(
              Ref.update(pendingApprovalsRef, (current) => {
                const next = new Map(current);
                next.delete(requestId);
                return next;
              }),
            ),
          );
          return {
            decision: resolved,
          } satisfies EffectCodexSchema.CommandExecutionRequestApprovalResponse;
        }),
    );

    yield* client.handleServerRequest("item/fileChange/requestApproval", (payload, metadata) =>
      Effect.gen(function* () {
        if (lockdown !== undefined) {
          return {
            decision: "decline",
          } satisfies EffectCodexSchema.FileChangeRequestApprovalResponse;
        }
        const requestId = ApprovalRequestId.make(yield* randomUUIDv4);
        const turnId = TurnId.make(payload.turnId);
        const itemId = ProviderItemId.make(payload.itemId);
        const decision = yield* Deferred.make<ProviderApprovalDecision>();

        yield* Ref.update(pendingApprovalsRef, (current) => {
          const next = new Map(current);
          next.set(requestId, {
            requestId,
            jsonRpcId: String(metadata.id),
            requestKind: "file-change",
            turnId,
            itemId,
            decision,
          });
          return next;
        });
        yield* Ref.update(approvalCorrelationsRef, (current) => {
          const next = new Map(current);
          next.set(String(metadata.id), {
            requestId,
            requestKind: "file-change",
            turnId,
            itemId,
          });
          return next;
        });

        yield* emitEvent({
          kind: "request",
          threadId: options.threadId,
          method: "item/fileChange/requestApproval",
          requestId,
          requestKind: "file-change",
          ...(turnId ? { turnId } : {}),
          ...(itemId ? { itemId } : {}),
          payload,
        });

        const resolved = yield* Deferred.await(decision).pipe(
          Effect.ensuring(
            Ref.update(pendingApprovalsRef, (current) => {
              const next = new Map(current);
              next.delete(requestId);
              return next;
            }),
          ),
        );
        return {
          decision: resolved,
        } satisfies EffectCodexSchema.FileChangeRequestApprovalResponse;
      }),
    );

    yield* client.handleServerRequest("item/permissions/requestApproval", (payload, metadata) =>
      Effect.gen(function* () {
        if (lockdown !== undefined) {
          return buildPermissionsApprovalResponse(payload, "decline");
        }
        const requestId = ApprovalRequestId.make(yield* randomUUIDv4);
        const turnId = TurnId.make(payload.turnId);
        const itemId = ProviderItemId.make(payload.itemId);
        const decision = yield* Deferred.make<ProviderApprovalDecision>();

        yield* Ref.update(pendingApprovalsRef, (current) => {
          const next = new Map(current);
          next.set(requestId, {
            requestId,
            jsonRpcId: String(metadata.id),
            requestKind: "permissions",
            turnId,
            itemId,
            decision,
          });
          return next;
        });
        yield* Ref.update(approvalCorrelationsRef, (current) => {
          const next = new Map(current);
          next.set(String(metadata.id), {
            requestId,
            requestKind: "permissions",
            turnId,
            itemId,
          });
          return next;
        });

        yield* emitEvent({
          kind: "request",
          threadId: options.threadId,
          method: "item/permissions/requestApproval",
          requestId,
          requestKind: "permissions",
          ...(turnId ? { turnId } : {}),
          ...(itemId ? { itemId } : {}),
          payload,
        });

        const resolved = yield* Deferred.await(decision).pipe(
          Effect.ensuring(
            Ref.update(pendingApprovalsRef, (current) => {
              const next = new Map(current);
              next.delete(requestId);
              return next;
            }),
          ),
        );
        return buildPermissionsApprovalResponse(payload, resolved);
      }),
    );

    yield* client.handleServerRequest("mcpServer/elicitation/request", (payload, metadata) =>
      Effect.gen(function* () {
        if (lockdown !== undefined) {
          return { action: "decline" as const, content: null };
        }
        // Codex's own user-verification mode has no MCP counterpart to show.
        const elicitation = "message" in payload ? mcpElicitationPrompt(payload) : null;
        if (!elicitation) {
          yield* emitEvent({
            kind: "error",
            threadId: options.threadId,
            method: "mcpServer/elicitation/request",
            message: `${payload.serverName} requested a confirmation that this client cannot display (${payload.mode}).`,
          });
          return { action: "cancel" as const, content: null };
        }
        const requestId = ApprovalRequestId.make(yield* randomUUIDv4);
        const answers = yield* Deferred.make<ProviderUserInputAnswers>();
        const turnId = payload.turnId ? TurnId.make(payload.turnId) : undefined;
        yield* Ref.update(pendingUserInputsRef, (current) =>
          new Map(current).set(requestId, {
            requestId,
            jsonRpcId: String(metadata.id),
            turnId,
            itemId: undefined,
            answers,
            elicitation,
          }),
        );
        yield* emitEvent({
          kind: "request",
          threadId: options.threadId,
          method: "mcpServer/elicitation/request",
          requestId,
          ...(turnId ? { turnId } : {}),
          payload: { questions: [], isBlocking: true, elicitation },
        });
        const resolved = yield* Deferred.await(answers).pipe(
          Effect.ensuring(
            Ref.update(pendingUserInputsRef, (current) => {
              const next = new Map(current);
              next.delete(requestId);
              return next;
            }),
          ),
        );
        return mcpElicitationResponse(elicitation, resolved);
      }),
    );

    yield* client.handleServerRequest("item/tool/requestUserInput", (payload, metadata) =>
      Effect.gen(function* () {
        if (lockdown !== undefined) {
          return { answers: {} };
        }
        const requestId = ApprovalRequestId.make(yield* randomUUIDv4);
        const turnId = TurnId.make(payload.turnId);
        const itemId = ProviderItemId.make(payload.itemId);
        const answers = yield* Deferred.make<ProviderUserInputAnswers>();

        yield* Ref.update(pendingUserInputsRef, (current) => {
          const next = new Map(current);
          next.set(requestId, {
            requestId,
            jsonRpcId: String(metadata.id),
            turnId,
            itemId,
            answers,
          });
          return next;
        });

        yield* emitEvent({
          kind: "request",
          threadId: options.threadId,
          method: "item/tool/requestUserInput",
          requestId,
          ...(turnId ? { turnId } : {}),
          ...(itemId ? { itemId } : {}),
          payload: { ...payload, isBlocking: payload.isBlocking ?? true },
        });

        const resolvedAnswers = yield* Deferred.await(answers).pipe(
          Effect.ensuring(
            Ref.update(pendingUserInputsRef, (current) => {
              const next = new Map(current);
              next.delete(requestId);
              return next;
            }),
          ),
        );

        return {
          answers: yield* toCodexUserInputAnswers(resolvedAnswers).pipe(
            Effect.mapError((error) =>
              CodexErrors.CodexAppServerRequestError.invalidParams(error.message, {
                questionId: error.questionId,
              }),
            ),
          ),
        } satisfies EffectCodexSchema.ToolRequestUserInputResponse;
      }),
    );

    yield* client.handleUnknownServerRequest((method) =>
      emitEvent({
        kind: "error",
        threadId: options.threadId,
        method,
        message: `Unsupported Codex app-server request: ${method}`,
      }).pipe(
        Effect.andThen(Effect.fail(CodexErrors.CodexAppServerRequestError.methodNotFound(method))),
      ),
    );

    yield* client.handleUnknownServerNotification((method, params) =>
      emitEvent({
        kind: "notification",
        threadId: options.threadId,
        method,
        ...(params !== undefined ? { payload: params } : {}),
      }),
    );

    const registerServerNotification = <M extends CodexRpc.ServerNotificationMethod>(method: M) =>
      client.handleServerNotification(method, (params) =>
        Queue.offer(serverNotifications, makeCodexServerNotification(method, params)).pipe(
          Effect.asVoid,
        ),
      );

    yield* Effect.forEach(
      Object.values(
        CodexRpc.SERVER_NOTIFICATION_METHODS,
      ) as ReadonlyArray<CodexRpc.ServerNotificationMethod>,
      registerServerNotification,
      { concurrency: 1, discard: true },
    );

    yield* Stream.fromQueue(serverNotifications).pipe(
      Stream.runForEach(handleRawNotification),
      Effect.forkIn(runtimeScope),
    );

    let childExited = false;
    yield* child.exitCode.pipe(
      Effect.result,
      Effect.flatMap((result) =>
        Effect.suspend(() => {
          childExited = true;
          return Ref.get(closedRef);
        }).pipe(
          Effect.flatMap((closed) => {
            if (closed) {
              return Effect.void;
            }
            const exitCode = Result.isSuccess(result) ? Number(result.success) : undefined;
            const nextStatus = exitCode === 0 ? "closed" : "error";
            const reason = Result.isSuccess(result)
              ? exitCode === 0
                ? "Codex App Server exited."
                : `Codex App Server exited with code ${exitCode}.`
              : formatCodexExitError(result.failure);
            return updateSession(sessionRef, {
              status: nextStatus,
              activeTurnId: undefined,
            }).pipe(Effect.andThen(emitSessionEvent("session/exited", reason)));
          }),
        ),
      ),
      Effect.forkIn(runtimeScope),
    );

    /** What the session's provider threads keep (codexThreadDeveloperInstructions), set at start. */
    let threadDeveloperInstructions: string | undefined;
    /**
     * Current `serviceTier` state Threadlines has requested on this session:
     * a non-default string when active, `null` when explicitly cleared back to
     * standard speed, or `undefined` when untouched. Codex treats
     * `turn/start.serviceTier` as sticky across turns, so a later turn that
     * omits `serviceTier` sends `null` whenever a non-default tier may be
     * active.
     */
    let currentServiceTier: CodexServiceTierOverride | undefined = options.serviceTier;
    const isNonDefaultServiceTier = (
      tier: CodexServiceTierOverride | undefined,
    ): tier is CodexServiceTier =>
      typeof tier === "string" && tier !== DEFAULT_CODEX_SERVICE_TIER_SELECTION;
    const nextServiceTier = (
      requested: CodexServiceTierOverride | undefined,
    ): CodexServiceTierOverride | undefined =>
      requested !== undefined
        ? requested
        : isNonDefaultServiceTier(currentServiceTier)
          ? null
          : undefined;
    const getGoal = Effect.gen(function* () {
      const providerThreadId = yield* readProviderThreadId;
      const rawResponse = yield* withCodexRequestTimeout(
        "read a Codex thread goal",
        client.raw.request("thread/goal/get", {
          threadId: providerThreadId,
        }),
      );
      const response = yield* decodeV2ThreadGoalGetResponse(rawResponse).pipe(
        Effect.mapError((error) =>
          toProtocolParseError("Invalid thread/goal/get response payload", error),
        ),
      );
      return response.goal ?? null;
    });
    /** Codex keeps the status of a goal it holds unless told otherwise, so new
     *  text or a new budget starts nothing. */
    const editsHeldGoal = (input: CodexSessionRuntimeSetGoalInput) =>
      input.status !== undefined
        ? Effect.succeed(false)
        : getGoal.pipe(
            Effect.map((held) => held !== null),
            Effect.orElseSucceed(() => false),
          );
    /** Set what the thread's next turns run on, for turns Codex starts itself. */
    const applyGoalSettings = Effect.fn("CodexSessionRuntime.applyGoalSettings")(function* (
      providerThreadId: string,
      settings: CodexGoalSettings,
    ) {
      const model = normalizeCodexModelSlug(settings.model);
      if (model === undefined) return;
      // Codex keeps the last effort when none is sent, and the new model may
      // not take it. Name the default a message would fall back to.
      const effort =
        settings.effort ??
        (yield* requestCodexModelCatalog(client).pipe(
          Effect.map(
            (catalog) => catalog.find((entry) => entry.model === model)?.defaultReasoningEffort,
          ),
          Effect.timeout(Duration.seconds(3)),
          Effect.orElseSucceed(() => undefined),
        )) ??
        FALLBACK_GOAL_EFFORT;
      const previousServiceTier = currentServiceTier;
      const serviceTier = nextServiceTier(settings.serviceTier);
      if (isNonDefaultServiceTier(serviceTier)) {
        currentServiceTier = serviceTier;
      }
      yield* withCodexRequestTimeout(
        "set the model for a Codex goal",
        client.request("thread/settings/update", {
          threadId: providerThreadId,
          model,
          effort,
          ...(serviceTier !== undefined ? { serviceTier } : {}),
        }),
      ).pipe(
        // Refused, so the thread kept its tier. A lost reply may have set it.
        Effect.tapError((error) =>
          Effect.sync(() => {
            if (isCodexAppServerRequestError(error)) currentServiceTier = previousServiceTier;
          }),
        ),
      );
      if (serviceTier === null || serviceTier === DEFAULT_CODEX_SERVICE_TIER_SELECTION) {
        currentServiceTier = null;
      }
      yield* updateSession(sessionRef, { model });
    });
    /**
     * The hash of the project brief the conversation holds, kept in every
     * resume cursor this session writes. A thread Codex creates (start, fork,
     * a rollback's copy) gets the brief in its opening context; a resumed one
     * keeps the context it opened with, so a changed brief is added to it.
     */
    let projectBriefHashHeld: string | undefined;
    const withProjectBriefHash = <C extends { readonly threadId: string }>(cursor: C) =>
      projectBriefHashHeld !== undefined
        ? { ...cursor, projectBriefHash: projectBriefHashHeld }
        : cursor;
    /** The user's own `developer_instructions` for this folder; none when Codex can't say. */
    const readConfiguredDeveloperInstructions = (cwd: string) =>
      withCodexRequestTimeout("read Codex's config", client.request("config/read", { cwd })).pipe(
        withCodexStartupSpan("CodexSessionRuntime.configRead"),
        Effect.map((response) => Option.some(response.config.developer_instructions)),
        Effect.catchCause((cause) =>
          Effect.logWarning("codex config could not be read; the project brief is left out", {
            threadId: options.threadId,
            cause: Cause.pretty(cause),
          }).pipe(Effect.as(Option.none<string | null | undefined>())),
        ),
      );

    type InitializeState =
      | { readonly _tag: "NotInitialized" }
      | {
          readonly _tag: "Initializing";
          readonly deferred: Deferred.Deferred<void, CodexSessionRuntimeError>;
        }
      | { readonly _tag: "Initialized" };
    const initializeStateRef = yield* Ref.make<InitializeState>({ _tag: "NotInitialized" });

    const initializeOnlyOnce = Effect.gen(function* () {
      yield* withCodexRequestTimeout(
        "initialize a Codex session",
        client.request("initialize", buildCodexInitializeParams()),
      ).pipe(withCodexStartupSpan("CodexSessionRuntime.initialize"));
      yield* withCodexRequestTimeout(
        "confirm Codex initialization",
        client.notify("initialized", undefined),
      ).pipe(withCodexStartupSpan("CodexSessionRuntime.initialized"));
      if (borrowedSignIn?.kind === "chatgpt") {
        yield* withCodexRequestTimeout(
          "sign in a Codex side answer",
          client.request("account/login/start", {
            type: "chatgptAuthTokens",
            accessToken: borrowedSignIn.accessToken,
            chatgptAccountId: borrowedSignIn.chatgptAccountId,
            ...(borrowedSignIn.chatgptPlanType !== undefined
              ? { chatgptPlanType: borrowedSignIn.chatgptPlanType }
              : {}),
          }),
        );
      }
    });

    const initializeOnly = Effect.fn("CodexSessionRuntime.initializeOnly")(function* () {
      const deferred = yield* Deferred.make<void, CodexSessionRuntimeError>();
      const action = yield* Ref.modify(initializeStateRef, (state) => {
        switch (state._tag) {
          case "Initialized":
            return [Effect.void, state] as const;
          case "Initializing":
            return [Deferred.await(state.deferred), state] as const;
          case "NotInitialized":
            return [
              initializeOnlyOnce.pipe(
                Effect.tap(() =>
                  Ref.set(initializeStateRef, { _tag: "Initialized" }).pipe(
                    Effect.andThen(Deferred.succeed(deferred, undefined)),
                  ),
                ),
                Effect.onError((cause) =>
                  Ref.set(initializeStateRef, { _tag: "NotInitialized" }).pipe(
                    Effect.andThen(Deferred.failCause(deferred, cause)),
                  ),
                ),
              ),
              { _tag: "Initializing", deferred } as const,
            ] as const;
        }
      });
      return yield* action;
    });

    const start = Effect.fn("CodexSessionRuntime.start")(function* (
      overrides?: CodexSessionRuntimeStartOverrides,
    ) {
      const effectiveCwd =
        overrides !== undefined && "cwd" in overrides && overrides.cwd !== undefined
          ? overrides.cwd
          : options.cwd;
      const effectiveModel =
        overrides !== undefined && "model" in overrides ? overrides.model : options.model;
      const effectiveServiceTier =
        overrides !== undefined && "serviceTier" in overrides
          ? overrides.serviceTier
          : options.serviceTier;
      const effectiveProjectInstructions =
        overrides !== undefined && "projectInstructions" in overrides
          ? overrides.projectInstructions
          : options.projectInstructions;
      const effectiveResumeCursor =
        overrides !== undefined && "resumeCursor" in overrides
          ? overrides.resumeCursor
          : options.resumeCursor;
      const effectiveResumeRequired =
        overrides !== undefined && "resumeRequired" in overrides
          ? overrides.resumeRequired
          : options.resumeRequired;
      const effectiveForkFrom =
        overrides !== undefined && "forkFrom" in overrides ? overrides.forkFrom : options.forkFrom;
      currentServiceTier = effectiveServiceTier;

      yield* ensureAgentPageAssetsDirStarted();
      yield* emitSessionEvent("session/connecting", "Starting Codex App Server session.");
      yield* initializeOnly();

      const requestedModel = normalizeCodexModelSlug(effectiveModel);

      const resumeThreadId =
        lockdown === undefined ? readResumeCursorThreadId(effectiveResumeCursor) : undefined;
      const resumePath =
        lockdown === undefined ? readResumeCursorRolloutPath(effectiveResumeCursor) : undefined;
      // The reactor owes a session that came up without its conversation the
      // thread's history (ProviderSession.resumeFailed).
      let resumeFailed = false;
      // Side answers run in an isolated CODEX_HOME without the user's config,
      // so pass the trimmed project brief directly instead of calling config/read.
      const lockdownBrief = effectiveProjectInstructions?.trim();
      threadDeveloperInstructions =
        lockdown !== undefined
          ? lockdownBrief !== undefined && lockdownBrief.length > 0
            ? lockdownBrief
            : undefined
          : effectiveProjectInstructions !== undefined
            ? codexThreadDeveloperInstructions({
                projectInstructions: effectiveProjectInstructions,
                config: yield* readConfiguredDeveloperInstructions(effectiveCwd),
              })
            : undefined;
      const opened = yield* openCodexThread({
        client,
        threadId: options.threadId,
        runtimeMode: options.runtimeMode,
        cwd: effectiveCwd,
        requestedModel,
        serviceTier: effectiveServiceTier,
        developerInstructions: threadDeveloperInstructions,
        resumeThreadId,
        resumePath,
        resumeRequired: effectiveResumeRequired,
        forkFrom: lockdown === undefined ? effectiveForkFrom : undefined,
        lockdown,
        onResumeFallback: (cause) =>
          Effect.sync(() => {
            resumeFailed = true;
          }).pipe(
            Effect.andThen(
              emitEvent({
                kind: "notification",
                threadId: options.threadId,
                method: "warning",
                message: `Could not restore this thread's previous Codex session (${cause}). Starting fresh — the provider no longer has this thread's earlier context.`,
              }),
            ),
          ),
      });

      const providerThreadId = opened.thread.id;
      if (threadDeveloperInstructions !== undefined || effectiveProjectInstructions === undefined) {
        // Left alone when Codex's config could not be read: the brief was
        // left out, so what the conversation holds is unknown.
        const resumedNormal = resumeThreadId !== undefined && providerThreadId === resumeThreadId;
        // A forked side answer resumes a copy of the parent's rollout, which
        // keeps its opening developer context; inject the current brief so
        // edits made after the parent started reach the side answer too.
        const resumedLockdown =
          lockdown?.rolloutPath !== undefined &&
          lockdown.sourceProviderThreadId !== undefined &&
          providerThreadId === lockdown.sourceProviderThreadId;
        const resumed = resumedNormal || resumedLockdown;
        const heldBefore = resumedNormal
          ? readResumeCursorProjectBriefHash(effectiveResumeCursor)
          : undefined;
        const preface = projectBriefPreface({
          projectInstructions: effectiveProjectInstructions,
          sentHash: heldBefore,
        });
        projectBriefHashHeld = preface.hash;
        if (resumed && preface.text !== undefined) {
          const added = yield* withCodexRequestTimeout(
            "add the project brief to a Codex thread",
            client.raw.request("thread/inject_items", {
              threadId: providerThreadId,
              items: [
                {
                  type: "message",
                  role: "developer",
                  content: [{ type: "input_text", text: preface.text }],
                },
              ],
            }),
          ).pipe(
            withCodexStartupSpan("CodexSessionRuntime.applyProjectBrief"),
            Effect.as(true),
            Effect.catch((cause) =>
              Effect.logWarning("codex project brief was not added", {
                threadId: providerThreadId,
                cause,
              }).pipe(Effect.as(false)),
            ),
          );
          if (!added) projectBriefHashHeld = heldBefore;
        }
      } else if (resumeThreadId !== undefined && providerThreadId === resumeThreadId) {
        projectBriefHashHeld = readResumeCursorProjectBriefHash(effectiveResumeCursor);
      }
      const session = {
        ...(yield* Ref.get(sessionRef)),
        status: "ready",
        cwd: opened.cwd,
        model: opened.model,
        // A rollout resumed by path keeps its path until this home's Codex
        // has surely indexed it: it is the same conversation.
        resumeCursor: withProjectBriefHash(
          resumePath !== undefined && providerThreadId === resumeThreadId
            ? { threadId: providerThreadId, rolloutPath: resumePath }
            : { threadId: providerThreadId },
        ),
        providerThreadId,
        ...(resumeFailed ? { resumeFailed: true } : {}),
        updatedAt: yield* nowIso,
      } satisfies ProviderSession;
      yield* Ref.set(sessionRef, session);
      yield* emitSessionEvent("session/ready", "Codex App Server session ready.");
      return session;
    });

    const readProviderThreadId = Effect.gen(function* () {
      const providerThreadId = currentProviderThreadId(yield* Ref.get(sessionRef));
      if (!providerThreadId) {
        return yield* new CodexSessionRuntimeThreadIdMissingError({
          threadId: options.threadId,
        });
      }
      return providerThreadId;
    });

    const close = Effect.gen(function* () {
      const alreadyClosed = yield* Ref.getAndSet(closedRef, true);
      if (alreadyClosed) {
        return;
      }
      yield* settlePendingApprovals("cancel");
      yield* settlePendingUserInputs({});
      yield* updateSession(sessionRef, {
        status: "closed",
        activeTurnId: undefined,
      });
      yield* emitSessionEvent("session/closed", "Session stopped");
      yield* Scope.close(runtimeScope, Exit.void);
      yield* Queue.shutdown(serverNotifications);
      yield* Queue.shutdown(events);
      // A side answer's home (and its copy of the conversation) goes with it.
      if (lockdown !== undefined && resolvedHomePath !== undefined) {
        yield* removeSideRuntimeHome(resolvedHomePath);
      }
    });

    return {
      initializeOnly,
      hasExited: Effect.sync(() => childExited),
      start,
      getSession: Ref.get(sessionRef),
      // Only consult the active process for audio attachments. Custom models
      // in the picker can inherit another model's capabilities.
      supportsAudio: (model) =>
        Effect.gen(function* () {
          const slug = normalizeCodexModelSlug(model ?? (yield* Ref.get(sessionRef)).model);
          if (!slug) return false;
          const catalog = yield* requestCodexModelCatalog(client);
          return catalog.some(
            (entry) => entry.model === slug && entry.inputModalities?.includes("audio"),
          );
        }).pipe(
          Effect.timeout(Duration.seconds(3)),
          Effect.orElseSucceed(() => false),
        ),
      sendTurn: (input) =>
        Effect.gen(function* () {
          const providerThreadId = yield* readProviderThreadId;
          const normalizedModel = normalizeCodexModelSlug(
            input.model ?? (yield* Ref.get(sessionRef)).model,
          );
          const effectiveServiceTier = nextServiceTier(input.serviceTier);
          const [managedWorktree, agentPageAssetsDir] = yield* Effect.all(
            [runsInManagedWorktree, resolveAgentPageAssetsDir],
            { concurrency: "unbounded" },
          );
          const params = yield* buildTurnStartParams({
            threadId: providerThreadId,
            runtimeMode: options.runtimeMode,
            ...(input.clientUserMessageId
              ? { clientUserMessageId: input.clientUserMessageId }
              : {}),
            ...(input.input ? { prompt: input.input } : {}),
            ...(input.skills ? { skills: input.skills } : {}),
            ...(input.attachments ? { attachments: input.attachments } : {}),
            ...(normalizedModel ? { model: normalizedModel } : {}),
            ...(effectiveServiceTier !== undefined ? { serviceTier: effectiveServiceTier } : {}),
            ...(input.effort ? { effort: input.effort } : {}),
            ...(input.interactionMode ? { interactionMode: input.interactionMode } : {}),
            ...(managedWorktree ? { managedWorktree: true } : {}),
            ...(agentPageAssetsDir !== undefined ? { agentPageAssetsDir } : {}),
            ...(commandRequests ? { commandRequests: true } : {}),
            ...(deviceTools ? { deviceTools: true } : {}),
            ...(computerTools ? { computerTools: true } : {}),
            ...(roomTools && options.scheduleTools === true && lockdown === undefined
              ? { scheduleTools: true }
              : {}),
            ...(roomGrant.attach && lockdown === undefined ? { guide: true } : {}),
            ...(lockdown !== undefined ? { lockdown: true } : {}),
          });
          // Mark a non-default tier active before sending so a lost/timed-out
          // turn/start reply still causes the next standard turn to clear it.
          if (isNonDefaultServiceTier(effectiveServiceTier)) {
            currentServiceTier = effectiveServiceTier;
          }
          const rawResponse = yield* withCodexRequestTimeout(
            "start a Codex turn",
            client.raw.request("turn/start", params),
          );
          const response = yield* decodeV2TurnStartResponse(rawResponse).pipe(
            Effect.mapError((error) =>
              toProtocolParseError("Invalid turn/start response payload", error),
            ),
          );
          // Only record a clear after Codex accepts it, so a failed clear retries.
          if (
            effectiveServiceTier === null ||
            effectiveServiceTier === DEFAULT_CODEX_SERVICE_TIER_SELECTION
          ) {
            currentServiceTier = null;
          }
          const turnId = TurnId.make(response.turn.id);
          yield* updateSession(sessionRef, {
            status: "running",
            activeTurnId: turnId,
            ...(normalizedModel ? { model: normalizedModel } : {}),
          });
          const resumedProviderThreadId = currentProviderThreadId(yield* Ref.get(sessionRef));
          return {
            threadId: options.threadId,
            turnId,
            ...(resumedProviderThreadId
              ? { resumeCursor: withProjectBriefHash({ threadId: resumedProviderThreadId }) }
              : {}),
          } satisfies ProviderTurnStartResult;
        }),
      startReview: (input) =>
        Effect.gen(function* () {
          const providerThreadId = yield* readProviderThreadId;
          const delivery = input.delivery ?? "inline";
          const rawResponse = yield* withCodexRequestTimeout(
            "start a Codex review",
            client.raw.request("review/start", {
              threadId: providerThreadId,
              target: input.target,
              delivery,
            }),
          );
          const response = yield* decodeV2ReviewStartResponse(rawResponse).pipe(
            Effect.mapError((error) =>
              toProtocolParseError("Invalid review/start response payload", error),
            ),
          );
          const turnId = TurnId.make(response.turn.id);
          yield* updateSession(sessionRef, {
            status: "running",
            activeTurnId: turnId,
          });
          const resumedProviderThreadId = currentProviderThreadId(yield* Ref.get(sessionRef));
          return {
            threadId: options.threadId,
            turnId,
            reviewThreadId: response.reviewThreadId,
            delivery,
            ...(resumedProviderThreadId
              ? { resumeCursor: withProjectBriefHash({ threadId: resumedProviderThreadId }) }
              : {}),
          } satisfies ProviderStartReviewResult;
        }),
      steerTurn: (input) =>
        Effect.gen(function* () {
          const providerThreadId = yield* readProviderThreadId;
          const params = yield* buildTurnSteerParams({
            threadId: providerThreadId,
            expectedTurnId: input.expectedTurnId,
            ...(input.clientUserMessageId
              ? { clientUserMessageId: input.clientUserMessageId }
              : {}),
            ...(input.input ? { prompt: input.input } : {}),
            ...(input.skills ? { skills: input.skills } : {}),
            ...(input.attachments ? { attachments: input.attachments } : {}),
          });
          const rawResponse = yield* withCodexRequestTimeout(
            "steer a Codex turn",
            client.raw.request("turn/steer", params),
          );
          const response = yield* decodeV2TurnSteerResponse(rawResponse).pipe(
            Effect.mapError((error) =>
              toProtocolParseError("Invalid turn/steer response payload", error),
            ),
          );
          const turnId = TurnId.make(response.turnId);
          yield* updateSession(sessionRef, {
            status: "running",
            activeTurnId: turnId,
          });
          const resumedProviderThreadId = currentProviderThreadId(yield* Ref.get(sessionRef));
          return {
            threadId: options.threadId,
            turnId,
            ...(resumedProviderThreadId
              ? { resumeCursor: withProjectBriefHash({ threadId: resumedProviderThreadId }) }
              : {}),
          } satisfies ProviderTurnStartResult;
        }),
      interruptTurn: (turnId) =>
        Effect.gen(function* () {
          const providerThreadId = yield* readProviderThreadId;
          const session = yield* Ref.get(sessionRef);
          const effectiveTurnId = turnId ?? session.activeTurnId;
          if (!effectiveTurnId) {
            return;
          }
          yield* withCodexRequestTimeout(
            "interrupt a Codex turn",
            client.request("turn/interrupt", {
              threadId: providerThreadId,
              turnId: effectiveTurnId,
            }),
          );
          // Codex clears provider-side requests owned by an interrupted turn.
          // Release the matching local handlers too, otherwise their deferred
          // waits survive until the entire session closes.
          yield* settlePendingApprovals("cancel");
          yield* settlePendingUserInputs({});
        }),
      realtimeStart: Effect.fnUntraced(function* (input?: CodexSessionRuntimeRealtimeStartInput) {
        const providerThreadId = yield* readProviderThreadId;
        const params = yield* decodeCodexRealtimeStartParams({
          threadId: providerThreadId,
          outputModality: input?.outputModality ?? "audio",
          version: "v3",
        }).pipe(
          Effect.mapError((error) =>
            toProtocolParseError("Invalid thread/realtime/start params", error),
          ),
        );
        const response = yield* withCodexRequestTimeout(
          "start Codex realtime",
          client.raw.request("thread/realtime/start", params),
        );
        yield* decodeCodexRealtimeEmptyResponse(response).pipe(
          Effect.mapError((error) =>
            toProtocolParseError("Invalid thread/realtime/start response payload", error),
          ),
        );
      }),
      realtimeStop: Effect.gen(function* () {
        const providerThreadId = yield* readProviderThreadId;
        const params = yield* decodeCodexRealtimeStopParams({ threadId: providerThreadId }).pipe(
          Effect.mapError((error) =>
            toProtocolParseError("Invalid thread/realtime/stop params", error),
          ),
        );
        const response = yield* withCodexRequestTimeout(
          "stop Codex realtime",
          client.raw.request("thread/realtime/stop", params),
        );
        yield* decodeCodexRealtimeEmptyResponse(response).pipe(
          Effect.mapError((error) =>
            toProtocolParseError("Invalid thread/realtime/stop response payload", error),
          ),
        );
      }),
      realtimeAppendAudio: (audio) =>
        Effect.gen(function* () {
          const providerThreadId = yield* readProviderThreadId;
          const params = yield* decodeCodexRealtimeAppendAudioParams({
            threadId: providerThreadId,
            audio,
          }).pipe(
            Effect.mapError((error) =>
              toProtocolParseError("Invalid thread/realtime/appendAudio params", error),
            ),
          );
          const response = yield* withCodexRequestTimeout(
            "append Codex realtime audio",
            client.raw.request("thread/realtime/appendAudio", params),
          );
          yield* decodeCodexRealtimeEmptyResponse(response).pipe(
            Effect.mapError((error) =>
              toProtocolParseError("Invalid thread/realtime/appendAudio response payload", error),
            ),
          );
        }),
      realtimeListVoices: Effect.gen(function* () {
        yield* readProviderThreadId;
        const params = yield* decodeCodexRealtimeListVoicesParams({}).pipe(
          Effect.mapError((error) =>
            toProtocolParseError("Invalid thread/realtime/listVoices params", error),
          ),
        );
        const rawResponse = yield* withCodexRequestTimeout(
          "list Codex realtime voices",
          client.raw.request("thread/realtime/listVoices", params),
        );
        const response = yield* decodeCodexRealtimeListVoicesResponse(rawResponse).pipe(
          Effect.mapError((error) =>
            toProtocolParseError("Invalid thread/realtime/listVoices response payload", error),
          ),
        );
        return response.voices;
      }),
      renewSignIn: withCodexRequestTimeout(
        "renew the Codex sign-in",
        client.request("account/read", { refreshToken: true }),
      ).pipe(Effect.asVoid),
      reloadMcpServers: withCodexRequestTimeout(
        "reload Codex MCP servers",
        client.request("config/mcpServer/reload", undefined),
      ).pipe(Effect.asVoid),
      compactContext: Effect.gen(function* () {
        const providerThreadId = yield* readProviderThreadId;
        yield* withCodexRequestTimeout(
          "compact a Codex thread",
          client.request("thread/compact/start", {
            threadId: providerThreadId,
          }),
        );
      }),
      sampleThread: (input) =>
        Effect.gen(function* () {
          const providerThreadId = yield* readProviderThreadId;
          return yield* withCodexRequestTimeout(
            "sample a Codex thread",
            client.request(
              "thread/sample",
              {
                threadId: providerThreadId,
                expectedTurnId: input.expectedTurnId,
                prompt: input.prompt,
                ...(input.effort ? { effort: input.effort } : {}),
                ...(input.disableMcp !== undefined ? { disableMcp: input.disableMcp } : {}),
                interruptOnCancel: true,
              },
              {
                // Handed off: the interruption doesn't wait on Codex. A
                // runtime already closing ends the answer with its process.
                onAbandon: (requestId) =>
                  client
                    .request("thread/sample/cancel", { requestId })
                    .pipe(
                      Effect.timeoutOption(CODEX_SAMPLE_CANCEL_TIMEOUT),
                      Effect.ignore,
                      Effect.forkIn(runtimeScope),
                      Effect.asVoid,
                    ),
              },
            ),
          );
        }),
      listSkills: (input) =>
        withCodexRequestTimeout(
          "list Codex skills",
          client.request("skills/list", {
            cwds: input.cwds,
            ...(input.forceReload !== undefined ? { forceReload: input.forceReload } : {}),
          }),
        ),
      readThreadUsage: () =>
        Effect.gen(function* () {
          const providerThreadId = yield* readProviderThreadId;
          const response = yield* withCodexRequestTimeout(
            "read Codex thread usage",
            client.request("account/usage/read", {
              threadId: providerThreadId,
            }),
          );
          return { providerThreadId, response };
        }),
      readMcpResource: (input) =>
        Effect.gen(function* () {
          const providerThreadId = yield* readProviderThreadId;
          return yield* withCodexRequestTimeout(
            "read an MCP app view",
            client.request("mcpServer/resource/read", {
              threadId: providerThreadId,
              server: input.server,
              uri: input.uri,
            }),
          );
        }),
      callMcpTool: (input) =>
        Effect.gen(function* () {
          const providerThreadId = yield* readProviderThreadId;
          return yield* withCodexRequestTimeout(
            "run an MCP app's tool call",
            client.request("mcpServer/tool/call", {
              threadId: providerThreadId,
              server: input.server,
              tool: input.tool,
              ...(input.arguments !== undefined ? { arguments: input.arguments } : {}),
            }),
          );
        }),
      listMcpServerTools: (server) =>
        Effect.gen(function* () {
          const providerThreadId = yield* readProviderThreadId;
          return yield* withCodexRequestTimeout(
            "list an MCP server's tools",
            client.request("mcpServerStatus/list", {
              threadId: providerThreadId,
              serverName: server,
              detail: "toolsAndAuthOnly",
            }),
          );
        }),
      setGoal: (input) =>
        Effect.gen(function* () {
          const providerThreadId = yield* readProviderThreadId;
          if (input.context !== undefined && input.context.trim().length > 0) {
            yield* withCodexRequestTimeout(
              "add a Codex goal's context",
              client.raw.request("thread/inject_items", {
                threadId: providerThreadId,
                items: [
                  {
                    type: "message",
                    role: "developer",
                    content: [{ type: "input_text", text: input.context }],
                  },
                ],
              }),
            ).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("codex goal context was not added", {
                  threadId: providerThreadId,
                  cause,
                }),
              ),
            );
          }
          // Last before the goal, so a message still on its way can't slip its
          // own model in between.
          if (input.settings !== undefined && !(yield* editsHeldGoal(input))) {
            yield* applyGoalSettings(providerThreadId, input.settings).pipe(
              // An older app-server still runs the goal, on the last model used.
              Effect.catchIf(
                (error) => isUnsupportedCodexMethodError(error, "thread/settings/update"),
                (cause) =>
                  Effect.logWarning("codex cannot set the model for a goal", {
                    threadId: providerThreadId,
                    cause,
                  }),
              ),
            );
          }
          const rawResponse = yield* withCodexRequestTimeout(
            "set a Codex thread goal",
            client.raw.request("thread/goal/set", {
              threadId: providerThreadId,
              origin: input.origin,
              ...(input.objective !== undefined ? { objective: input.objective } : {}),
              ...(input.status !== undefined ? { status: input.status } : {}),
              ...(input.tokenBudget !== undefined ? { tokenBudget: input.tokenBudget } : {}),
            }),
          );
          const response = yield* decodeV2ThreadGoalSetResponse(rawResponse).pipe(
            Effect.mapError((error) =>
              toProtocolParseError("Invalid thread/goal/set response payload", error),
            ),
          );
          return response.goal;
        }),
      getGoal,
      clearGoal: Effect.gen(function* () {
        const providerThreadId = yield* readProviderThreadId;
        yield* withCodexRequestTimeout(
          "clear a Codex thread goal",
          // Clears only ever come from the user.
          client.raw.request("thread/goal/clear", {
            threadId: providerThreadId,
            origin: "user",
          }),
        );
      }),
      readProviderThreadId,
      readThread: Effect.gen(function* () {
        const providerThreadId = yield* readProviderThreadId;
        const { turns } = yield* readCodexThreadTurns({
          client,
          threadId: providerThreadId,
          itemsView: "full",
        });
        return threadSnapshot(providerThreadId, turns);
      }),
      readStoredThread: (providerThreadId) =>
        readCodexThreadTurns({ client, threadId: providerThreadId, itemsView: "full" }).pipe(
          Effect.map(({ thread, turns }) => ({ ...thread, turns })),
        ),
      readStoredThreadMetadata: (providerThreadId) =>
        client
          .request("thread/read", {
            threadId: providerThreadId,
            includeTurns: false,
          })
          .pipe(Effect.map((response) => response.thread)),
      readStoredThreadItems: (input) => client.request("thread/items/list", input),
      startStoredThreadTurn: (providerThreadId, text) =>
        client.request("turn/start", {
          threadId: providerThreadId,
          input: [{ type: "text", text }],
        }),
      rollbackThread: (numTurns) =>
        Effect.gen(function* () {
          const providerThreadId = yield* readProviderThreadId;
          const session = yield* Ref.get(sessionRef);
          const { snapshot, replacementProviderThreadId } = yield* rollbackCodexThread({
            client,
            threadId: options.threadId,
            providerThreadId,
            numTurns,
            cwd: session.cwd ?? options.cwd,
            runtimeMode: options.runtimeMode,
            model: normalizeCodexModelSlug(session.model),
            serviceTier: currentServiceTier,
            developerInstructions: threadDeveloperInstructions,
          });
          // A revert may take the brief a resume added along with the turns
          // after it: the next resume adds it again (at worst one copy more).
          projectBriefHashHeld = undefined;
          yield* updateSession(sessionRef, {
            status: "ready",
            activeTurnId: undefined,
            resumeCursor:
              replacementProviderThreadId !== undefined
                ? withProjectBriefHash({ threadId: replacementProviderThreadId })
                : withoutProjectBriefHash(session.resumeCursor, providerThreadId),
            ...(replacementProviderThreadId !== undefined
              ? { providerThreadId: replacementProviderThreadId }
              : {}),
          });
          if (replacementProviderThreadId !== undefined) {
            yield* Effect.logInfo("codex thread rollback moved to a new provider thread", {
              threadId: options.threadId,
              supersededProviderThreadId: providerThreadId,
              replacementProviderThreadId,
              numTurns,
            });
          }
          return snapshot;
        }),
      deleteThread: Effect.gen(function* () {
        const providerThreadId = yield* readProviderThreadId;
        yield* withCodexRequestTimeout(
          "delete a Codex thread",
          client.request("thread/delete", {
            threadId: providerThreadId,
          }),
        );
        yield* updateSession(sessionRef, {
          status: "closed",
          activeTurnId: undefined,
        });
      }),
      respondToRequest: (requestId, decision) =>
        Effect.gen(function* () {
          const pending = (yield* Ref.get(pendingApprovalsRef)).get(requestId);
          if (!pending) {
            return yield* new CodexSessionRuntimePendingApprovalNotFoundError({
              requestId,
            });
          }
          yield* Ref.update(pendingApprovalsRef, (current) => {
            const next = new Map(current);
            next.delete(requestId);
            return next;
          });
          yield* Deferred.succeed(pending.decision, decision);
          yield* emitEvent({
            kind: "notification",
            threadId: options.threadId,
            method: "item/requestApproval/decision",
            requestId: pending.requestId,
            requestKind: pending.requestKind,
            ...(pending.turnId ? { turnId: pending.turnId } : {}),
            ...(pending.itemId ? { itemId: pending.itemId } : {}),
            payload: {
              requestId: pending.requestId,
              requestKind: pending.requestKind,
              decision,
            },
          });
        }),
      respondToUserInput: (requestId, answers) =>
        Effect.gen(function* () {
          const waiting = (yield* Ref.get(pendingUserInputsRef)).get(requestId);
          const elicitation = waiting?.elicitation;
          if (elicitation) {
            yield* Effect.try({
              try: () => mcpElicitationResponse(elicitation, answers),
              catch: (cause) =>
                CodexErrors.CodexAppServerRequestError.invalidParams(
                  cause instanceof Error ? cause.message : "Invalid form response",
                ),
            });
          }
          const codexAnswers = waiting?.elicitation
            ? undefined
            : yield* toCodexUserInputAnswers(answers);
          const pending = yield* Ref.modify(pendingUserInputsRef, (current) => {
            const next = new Map(current);
            next.delete(requestId);
            return [current.get(requestId), next];
          });
          if (!pending) {
            return yield* new CodexSessionRuntimePendingUserInputNotFoundError({
              requestId,
            });
          }
          yield* Deferred.succeed(pending.answers, answers);
          yield* emitEvent({
            kind: "notification",
            threadId: options.threadId,
            method: pending.elicitation
              ? "mcpServer/elicitation/answered"
              : "item/tool/requestUserInput/answered",
            requestId: pending.requestId,
            ...(pending.turnId ? { turnId: pending.turnId } : {}),
            ...(pending.itemId ? { itemId: pending.itemId } : {}),
            payload: {
              answers: codexAnswers ?? answers,
            },
          });
        }),
      events: Stream.fromQueue(events),
      close,
      process: { pid: child.pid, exited: processExit(child.pid, child.exitCode) },
    } satisfies CodexSessionRuntimeShape;
  });
