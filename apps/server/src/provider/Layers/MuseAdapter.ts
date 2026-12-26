/**
 * MuseAdapter — `ProviderAdapterShape` for Muse Code over `muse serve` (the
 * Muse Session Protocol, JSON-RPC over stdio).
 *
 * One host process per thread: Muse takes
 * one client command at a time, and a host holds the lease on every session
 * it loaded until it exits, so threads never share one. A host's flags and
 * permission profile are fixed for its life; a change of access level, plan
 * mode or data sharing between turns closes the host and resumes the
 * conversation on a new one. That only happens when nothing is running —
 * no turn, no queued input, no open approval or question, no background
 * subagent, workflow or command — so a switch never cuts off work.
 *
 * How Muse's model maps onto Threadlines turns:
 *
 * - A turn's id is the `commandId` of its `turn/start` (Muse derives the turn
 *   id from it), so `turn/started` and `turn/completed` name it directly.
 * - A turn Muse starts on its own (a finished workflow reporting back) is a
 *   provider-started turn, like Claude's.
 * - Items replace only at a higher `revision`, and terminals are deduplicated
 *   by turn id, so events replayed to fill a delivery gap are harmless.
 * - Stop stops everything: the turn, queued input, subagents, workflows and
 *   background commands; and work the user stopped never wakes the agent.
 *
 * @module provider/Layers/MuseAdapter
 */
import {
  type OrchestrationBackgroundTaskKind,
  ApprovalRequestId,
  type ChatAttachment,
  EventId,
  type MuseSettings,
  type ProviderApprovalDecision,
  ProviderDriverKind,
  type ProviderInstanceEnvironment,
  type ProviderInstanceId,
  type ProviderRuntimeEvent,
  type RuntimeThreadGoalSnapshot,
  type ProviderSession,
  type ProviderSubagentTranscriptEntry,
  type ProviderUserInputAnswers,
  RuntimeItemId,
  RuntimeRequestId,
  RuntimeTaskId,
  type RuntimeMode,
  type ServerProviderModel,
  type ThreadId,
  TurnId,
  type ProviderFailureCategory,
} from "@threadlines/contracts";
import { withFailureCategory } from "../providerFailureCategory.ts";
import { makeAgentProcessLedger } from "../agentProcessLedger.ts";
import {
  type ProjectBriefPreface,
  projectBriefPreface,
  readProjectBriefHash,
} from "../projectBriefPreface.ts";
import {
  MANAGED_WORKTREE_INSTRUCTION,
  renderThreadContextSeed,
  withContextSeedPreamble,
} from "@threadlines/shared/contextSeed";
import { getModelSelectionStringOptionValue } from "@threadlines/shared/model";
import { randomUUIDv4 } from "@threadlines/shared/uuid";
import { parseSessionKey } from "@threadlines/shared/threadParticipants";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- pure path arithmetic on Muse's paths.
import * as NodePath from "node:path";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { ServerConfig } from "../../config.ts";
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
import { mcpSessionRegistry } from "../../mcp/McpSessionRegistry.ts";
import { buildAgentPageInstructions, PAGES_MCP_SERVER_NAME } from "../../mcp/pageTools.ts";
import { buildGuideInstructions } from "../../mcp/guideTools.ts";
import { ROOM_MCP_SERVER_NAME, roomEndpointGrant } from "../../mcp/roomToolAccess.ts";
import { buildScheduleInstructions } from "../../mcp/scheduleTools.ts";
import { ensurePageAssetsDir } from "../../pages/PageStore.ts";
import { isLinkedWorktreeCheckout } from "../../vcs/CheckoutPresence.ts";
import {
  TokenUsageTelemetry,
  type TokenUsageConsentSnapshot,
  tokenTotalsFromDisjointInput,
  tokenTotalsFromInclusiveInput,
} from "../../telemetry/TokenUsageTelemetry.ts";
import type { UsageTokenTotals } from "@threadlines/contracts";
import { makeStandbyRegistry } from "../standbyWarmUp.ts";
import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
  steerRejectedError,
} from "../Errors.ts";
import { buildFileAttachmentNote } from "../fileAttachmentPrompt.ts";
import { supportsMuse15 } from "../muse/MuseBinary.ts";
import { rewindMuse } from "../muse/MuseRewind.ts";
import { FILE_LINK_INSTRUCTIONS } from "../fileLinkInstructions.ts";
import { type CommandRelease, releasesCommand } from "../leftRunningCommands.ts";
import { PROGRESS_NOTE_INSTRUCTIONS } from "../progressNoteInstructions.ts";
import {
  museMethodUnavailable,
  describeMuseExit,
  type MuseHost,
  type MuseHostError,
  type MuseNotification,
  startMuseHost,
} from "../muse/MuseHost.ts";
import {
  describeMuseBillingRefusal,
  museBillingRefusal,
  type MuseHostProfile,
  museHostProfile,
  museHostProfilesDiffer,
  museWorkspaceRoot,
} from "../muse/MuseLaunch.ts";
import {
  type MuseApproval,
  MuseApprovalResolved,
  MuseApprovalUpdate,
  type MuseApprovalChoice,
  MuseAccountState,
  museApprovalDetail,
  museAvailableDecisions,
  museChoicesByDecision,
  MuseCompactResult,
  MuseApproval as MuseApprovalSchema,
  MuseContextUsage,
  type MuseItem,
  MuseItemDelta,
  MuseItemEvent,
  museItemDeclined,
  museItemFailed,
  MuseGoal,
  MuseModelChanged,
  MuseReadOutputResult,
  museRequestType,
  MuseSessionClosed,
  museSessionClosedMessage,
  type MuseSessionResult,
  MuseSessionResult as MuseSessionResultSchema,
  MuseSubscriptionUsage,
  MuseTodoList,
  type MuseTokenUsage,
  MuseTokenUsageEvent,
  type MuseTurnCompleted,
  MuseTurnCompleted as MuseTurnCompletedSchema,
  MuseTurnForegroundCompleted,
  MuseTurnRetry,
  MuseTurnStarted,
  museTurnSucceeded,
  MuseTurnStartResult,
  MuseTurnUnqueued,
  type MuseUserInput,
  MuseUserInput as MuseUserInputSchema,
  MuseUserInputSettled,
  MuseViewGap,
  MuseViewHealth,
} from "../muse/MuseProtocol.ts";
import {
  identifyMuseTool,
  isMuseNativeRowTool,
  museCommandOutput,
  museToolFailed,
  museToolData,
  museToolDetail,
  museToolTitle,
} from "../muse/MuseToolItems.ts";
import { buildPreviewPanelInstructions } from "../previewPanelInstructions.ts";
import type { MuseAdapterShape } from "../Services/MuseAdapter.ts";
import type { EventNdjsonLogger } from "./EventNdjsonLogger.ts";

const PROVIDER = ProviderDriverKind.make("muse");
const RESUME_SCHEMA_VERSION = 1;
/** How long a stop waits for Muse's `turn/completed` before the host is recycled. */
const STOP_SETTLE_TIMEOUT = Duration.seconds(15);
/** How long a resume keeps trying while the previous host still holds the lease. */
const LEASE_RETRY_WINDOW = Duration.seconds(12);
/** A stored patch larger than this is not read; the edit keeps its own counts. */
const PATCH_READ_LIMIT_BYTES = 4 * 1024 * 1024;
/** Muse refuses an answer's free text over this length. */
const ANSWER_TEXT_MAX = 500;
const AUTH_HINT = "Sign in to Muse Code (Settings → Muse Code → Sign in, or run `muse login`).";
const BACKGROUND_WORK_REFUSAL =
  "Muse Code is still finishing background work from an earlier message. Stop it or wait for it to finish, then send again.";
/** Prepended to a plan-mode turn: the host is read-only, the answer is the plan. */
export const MUSE_PLAN_MODE_INSTRUCTION = `<threadlines_plan_mode>
You are in plan mode. Explore the code and think it through, but do not change any files or run anything that changes state. Then reply with the plan as Markdown: what you will change and in what order, the files involved, risks, and how you will check it works. The user reviews the plan and decides whether to implement it.
</threadlines_plan_mode>`;

/** How Muse stops one piece of background work, when it can: a subagent or a workflow. */
function museStopCommand(item: {
  readonly kind: string;
  readonly subagentId?: string | undefined;
  readonly workflowRunId?: string | undefined;
}): { readonly method: string; readonly params: Record<string, unknown> } | null {
  if (item.kind === "subagent" && item.subagentId) {
    return { method: "subagent/stop", params: { subagentId: item.subagentId } };
  }
  if (item.kind === "workflow" && item.workflowRunId) {
    return { method: "workflow/cancel", params: { workflowRunId: item.workflowRunId } };
  }
  return null;
}

function museBackgroundTaskType(item: { readonly kind: string }): {
  readonly taskType: string;
  readonly kind: OrchestrationBackgroundTaskKind;
} {
  switch (item.kind) {
    case "subagent":
      return { taskType: "local_agent", kind: "agent" };
    case "workflow":
      return { taskType: "local_agent", kind: "workflow" };
    default:
      return { taskType: "local_bash", kind: "command" };
  }
}

// Muse ranks these descriptions and returns an optional id. Only the
// matching display text belongs in the composer.
const MUSE_HINTS = [
  {
    id: "test",
    description: "A code change still needs verification",
    text: "Run the relevant tests",
  },
  {
    id: "fix",
    description: "The last reply identified a concrete bug and has not fixed it",
    text: "Fix the issue",
  },
  {
    id: "review",
    description: "A completed change is ready for review",
    text: "Review the changes",
  },
  {
    id: "explain",
    description: "A diagnosis needs an explanation of its cause",
    text: "Explain what caused this",
  },
  {
    id: "compare",
    description: "The reply offers alternatives without a recommendation",
    text: "Which option do you recommend?",
  },
] as const;

export interface MuseAdapterOptions {
  readonly promptSuggestions?: Effect.Effect<boolean>;
  readonly instanceId: ProviderInstanceId;
  readonly settings: MuseSettings;
  /** The binary, looked up each time (a one-click install lands off PATH). */
  readonly binaryPath: () => string;
  /** Every host's environment (see `museHostEnvironment`). */
  readonly environment: NodeJS.ProcessEnv;
  readonly instanceEnvironment: ProviderInstanceEnvironment | undefined;
  /** The data-sharing choice at launch time; `undefined` when it cannot be read. */
  readonly readContributorMode: Effect.Effect<boolean | undefined>;
  /** Whether the last host reported it can enforce the shell sandbox. */
  readonly sandboxAvailable: () => boolean | undefined;
  /** The provider's current model list, for effort validation. */
  readonly models: () => ReadonlyArray<ServerProviderModel>;
  /** Subscription usage a host reported (`usage/changed`). */
  readonly onSubscriptionUsage: (
    usage: typeof MuseSubscriptionUsage.Type,
    context?: { readonly accountEmail?: string | undefined },
  ) => Effect.Effect<void>;
  /** A host saw the account change (`account/changed`). */
  readonly onAccountChanged: Effect.Effect<void>;
  readonly nativeEventLogger?: EventNdjsonLogger | undefined;
  /**
   * Muse's model provider for new sessions: `meta`, the plan's, unless a
   * test runs Muse's offline `echo` provider (with `hostArgs`).
   */
  readonly providerId?: string | undefined;
  /** More `muse serve` flags, for tests (`--provider echo`). */
  readonly hostArgs?: ReadonlyArray<string> | undefined;
  /** Starts a host; tests pass a scripted one. */
  readonly startHost?: typeof startMuseHost | undefined;
}

type Terminal =
  | { readonly kind: "completed" }
  | {
      readonly kind: "failed";
      readonly message: string;
      readonly failureCategory?: ProviderFailureCategory;
    }
  | { readonly kind: "interrupted"; readonly reason: string };

interface HostState {
  promptHintUnsupported?: boolean;
  readonly generation: number;
  readonly host: MuseHost;
  readonly scope: Scope.Closeable;
  readonly profile: MuseHostProfile;
  readonly contributorMode: boolean | undefined;
  readonly plan: boolean;
  /** Lowercased Meta account email this host authenticated as, if verified. */
  accountEmail: string | undefined;
  /** Closed on purpose: its exit is not a failure. */
  closing: boolean;
}

interface ActiveTurn {
  readonly suggestionReady?: Effect.Effect<boolean> | undefined;
  readonly turnId: TurnId;
  readonly origin: "user" | "provider";
  readonly plan: boolean;
  readonly done: Deferred.Deferred<void>;
  stopRequested: boolean;
  /**
   * Muse reported the turn's visible work done; background checks still hold
   * it open. A message sent now belongs to the next turn, not this one.
   */
  foregroundDone: boolean;
  /** The latest final-answer text, for a plan turn's proposed plan. */
  finalText: string | undefined;
  /** Patch reads still running; the turn settles after them. */
  readonly pendingReads: Set<Deferred.Deferred<void>>;
}

interface ItemState {
  item: MuseItem;
  readonly turnId: TurnId | undefined;
  /** Text streamed so far (assistant text, reasoning summary, command output). */
  streamed: string;
  readonly summaryStreamed: Map<number, string>;
  started: boolean;
  completed: boolean;
  /** For subagents, workflows and background shells: still counted as background work. */
  background: boolean;
  /** When it became background work (epoch ms), and what it is doing. */
  backgroundSinceMs?: number;
  backgroundDescription?: string | undefined;
  /** A background command the user moved past: kept alive, not awaited. */
  released?: boolean;
}

interface PendingApproval {
  readonly requestId: ApprovalRequestId;
  approval: MuseApproval;
  readonly turnId: TurnId | undefined;
  /** The decision the user sent, before Muse confirmed it. */
  decided: ProviderApprovalDecision | undefined;
}

interface PendingQuestion {
  readonly requestId: ApprovalRequestId;
  readonly input: MuseUserInput;
  readonly turnId: TurnId | undefined;
}

interface SessionContext {
  readonly suggestionsAllowed: boolean;
  suggestionTurnId?: TurnId | undefined;
  readonly threadId: ThreadId;
  session: ProviderSession;
  readonly directory: string;
  readonly workspaceRoot: string;
  readonly scope: Scope.Closeable;
  readonly runtimeMode: RuntimeMode;
  /** The room endpoint is attached: every room tool, or the app guide alone (roomEndpointGrant). */
  readonly roomEndpoint: boolean;
  /** With the room tools: agents may change scheduled tasks; its instructions say so. */
  readonly scheduleTools: boolean;
  readonly agentPageAssetsDir: string | undefined;
  readonly commandRequests: boolean;
  readonly deviceTools: boolean;
  readonly computerTools: boolean;
  readonly managedWorktree: boolean;
  readonly mcpToken: string;
  museSessionId: string;
  readonly projectInstructions: string | undefined;
  goal: RuntimeThreadGoalSnapshot | null;
  goalChanged?: ((goal: RuntimeThreadGoalSnapshot | null) => Effect.Effect<void>) | undefined;
  nativeGoals: boolean;
  host: HostState | undefined;
  nextGeneration: number;
  model: string | undefined;
  /** The effort of turns Muse starts itself, as a goal's are; null is its
   *  default, and undefined is not known. */
  effort: string | null | undefined;
  pendingSeed: string | undefined;
  /** Threadlines' instructions still have to reach this conversation. */
  instructionsPending: boolean;
  /** The project's brief for the next turn, and the hash the conversation then holds (projectBriefPreface). */
  projectBrief: ProjectBriefPreface;
  /** The brief's hash this conversation holds, kept in the resume cursor. */
  projectBriefHash: string | undefined;
  activeTurn: ActiveTurn | undefined;
  /** Our `turn/start`s Muse queued instead of starting. */
  readonly queued: Set<string>;
  /**
   * Turns Muse started on its own while one of ours ran (a workflow's
   * report), shown as part of the running turn.
   */
  readonly joined: Map<string, TurnId>;
  readonly items: Map<string, ItemState>;
  /** Revisions of retired completed items, kept for `view/gap` replay deduplication. */
  readonly completedItemRevisions: Map<string, number>;
  readonly approvals: Map<ApprovalRequestId, PendingApproval>;
  readonly approvalIds: Map<string, ApprovalRequestId>;
  readonly questions: Map<ApprovalRequestId, PendingQuestion>;
  readonly questionIds: Map<string, ApprovalRequestId>;
  /** Patch bodies read for finished edits, by item id. */
  readonly storedPatches: Map<string, string>;
  /** Subagents, workflows and background commands the user stopped. */
  readonly stoppedWork: Set<string>;
  readonly turns: Array<{ readonly id: TurnId }>;
  /**
   * Turns Muse has reported starting. Each start counts once: one replayed
   * after a delivery gap must not reopen a turn that has ended.
   */
  readonly startedTurnIds: Set<string>;
  readonly activeCompactions: Map<
    string,
    {
      readonly itemId: RuntimeItemId;
      readonly turnId: TurnId | undefined;
      readonly trigger: string;
    }
  >;
  /** Event cursors already counted for token telemetry, preventing gap-recovery double-counts. */
  readonly recordedTokenUsageCursors: Set<string>;
  /** High-water cumulative totals already counted for child items (subagents, workflows, reminder children). */
  readonly recordedItemUsage: Map<string, UsageTokenTotals>;
  readonly lifecycle: Semaphore.Semaphore;
  stopped: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The effort a reopened session still holds for its own turns. Muse can leave
 *  the snapshot out of a long conversation, which then says nothing. */
const savedEffort = (session: MuseSessionResult): string | null | undefined => {
  const snapshot = session.history?.snapshot;
  return snapshot ? (snapshot.state.reasoningEffort?.reasoningEffort ?? null) : undefined;
};

/** The session's resume cursor: its Muse conversation, and the brief's hash it holds. */
const museResumeCursor = (ctx: {
  readonly museSessionId: string;
  readonly instructionsPending: boolean;
  readonly projectBriefHash: string | undefined;
}) => ({
  schemaVersion: RESUME_SCHEMA_VERSION,
  ...(ctx.instructionsPending ? { instructionsPending: true } : {}),
  sessionId: ctx.museSessionId,
  ...(ctx.projectBriefHash !== undefined ? { projectBriefHash: ctx.projectBriefHash } : {}),
});

export function parseMuseResumeCursor(raw: unknown): { readonly sessionId: string } | undefined {
  if (!isRecord(raw) || raw.schemaVersion !== RESUME_SCHEMA_VERSION) return undefined;
  return typeof raw.sessionId === "string" && raw.sessionId.length > 0
    ? { sessionId: raw.sessionId }
    : undefined;
}

const decodeWith =
  <S extends Schema.Top>(schema: S) =>
  (value: unknown) =>
    Schema.decodeUnknownOption(schema as never)(value) as Option.Option<S["Type"]>;

const decodeItemEvent = decodeWith(MuseItemEvent);
const decodeDelta = decodeWith(MuseItemDelta);
const decodeApproval = decodeWith(MuseApprovalSchema);
const decodeApprovalUpdate = decodeWith(MuseApprovalUpdate);
const decodeApprovalResolved = decodeWith(MuseApprovalResolved);
const decodeUserInput = decodeWith(MuseUserInputSchema);
const decodeUserInputSettled = decodeWith(MuseUserInputSettled);
const decodeTurnStarted = decodeWith(MuseTurnStarted);
const decodeTurnCompleted = decodeWith(MuseTurnCompletedSchema);
const decodeTurnUnqueued = decodeWith(MuseTurnUnqueued);
const decodeTurnForegroundCompleted = decodeWith(MuseTurnForegroundCompleted);
const decodeTurnRetry = decodeWith(MuseTurnRetry);
const decodeTokenUsage = decodeWith(MuseTokenUsageEvent);
const decodeContextUsage = decodeWith(MuseContextUsage);
const decodeTodoList = decodeWith(MuseTodoList);
const decodeViewGap = decodeWith(MuseViewGap);
const decodeSessionClosed = decodeWith(MuseSessionClosed);
const decodeViewHealth = decodeWith(MuseViewHealth);
const decodeModelChanged = decodeWith(MuseModelChanged);
const decodeSessionResult = decodeWith(MuseSessionResultSchema);
const decodeTurnStartResult = decodeWith(MuseTurnStartResult);
const decodeCompactResult = decodeWith(MuseCompactResult);
const decodeReadOutput = decodeWith(MuseReadOutputResult);
const decodeSubscriptionUsage = decodeWith(MuseSubscriptionUsage);
const decodeAccountState = decodeWith(MuseAccountState);

/** Why a Muse turn failed, when the provider tells us. */
export function museFailureCategory(
  completed: MuseTurnCompleted,
): ProviderFailureCategory | undefined {
  if (completed.finishReason === "content_filter") return "refusal";
  if (completed.error?.quota) return "rate_limit";
  return completed.error?.kind === "authRequired" ? "auth" : undefined;
}

/** A Muse turn error in the words the chat shows. */
export function museTurnErrorMessage(completed: MuseTurnCompleted): string {
  if (completed.finishReason === "content_filter") {
    const refusal = completed.refusal;
    const summary = refusal?.replyHadOutput
      ? "Muse Code's safety filter cut the reply short"
      : "Muse Code's safety filter blocked the reply";
    const category = refusal?.category?.trim();
    const message = refusal?.message?.trim();
    return `${summary}${category ? ` (${category})` : ""}.${message ? ` ${message}` : ""}`;
  }
  const error = completed.error;
  if (error?.quota) {
    const resets = new Date(error.quota.resetsAtMs);
    const when = Number.isFinite(resets.getTime()) ? ` It resets at ${resets.toISOString()}.` : "";
    return `Your Muse Code plan's usage limit is reached.${when}`;
  }
  if (error?.kind === "authRequired") {
    return `Muse Code is not signed in. ${AUTH_HINT}`;
  }
  const message = error?.message?.trim() || completed.reason?.trim();
  if (message && /not logged in/iu.test(message)) {
    return `Muse Code is not signed in. ${AUTH_HINT}`;
  }
  return message || "Muse Code reported the turn failed.";
}

/** Plan-step status for a Muse todo. */
function todoStatus(status: string): "pending" | "inProgress" | "completed" {
  return status === "completed" ? "completed" : status === "inProgress" ? "inProgress" : "pending";
}

/** The subagent status Threadlines tracks, from a Muse `subagent` item. */
function subagentStatus(item: MuseItem): "running" | "completed" | "failed" | "interrupted" {
  if (item.status === "inProgress") {
    return item.controlStatus === "resultReady" ? "completed" : "running";
  }
  if (item.status === "cancelled") return "interrupted";
  return museItemFailed(item) ? "failed" : "completed";
}

export function makeMuseAdapter(options: MuseAdapterOptions) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const serverConfig = yield* ServerConfig;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const tokenTelemetry = yield* Effect.serviceOption(TokenUsageTelemetry);
    const boundInstanceId = options.instanceId;
    const runtimeEvents = yield* PubSub.unbounded<ProviderRuntimeEvent>();
    const sessions = new Map<ThreadId, SessionContext>();
    /** Each host it started, until proven gone (confirmThreadStopped). */
    const processes = yield* makeAgentProcessLedger();
    /** Pooled standby Muse host (`muse serve` + `initialize` + `account/read`, before `session/start`). */
    const standbyHosts = yield* makeStandbyRegistry<{
      readonly host: MuseHost;
    }>({ maxEntries: 1 });
    let poolWarmedByThreadId: ThreadId | undefined;
    const isRelativeMuseBinaryPath = (binaryPath: string): boolean => {
      const trimmed = binaryPath.trim();
      return trimmed.length > 0 && !NodePath.isAbsolute(trimmed) && /[\\/]/u.test(trimmed);
    };

    const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
    const stamp = Effect.all({
      eventId: Effect.map(randomUUIDv4, (id) => EventId.make(id)),
      createdAt: nowIso,
    });
    const emit = (event: ProviderRuntimeEvent) =>
      PubSub.publish(runtimeEvents, event).pipe(Effect.asVoid);
    const eventBase = (
      ctx: SessionContext,
      turnId: TurnId | undefined,
      providerThreadId?: string,
    ) =>
      Effect.map(stamp, (s) => ({
        ...s,
        provider: PROVIDER,
        threadId: ctx.threadId,
        ...(turnId ? { turnId } : {}),
        ...(providerThreadId ? { providerRefs: { providerThreadId } } : {}),
      }));

    const logNative = (ctx: SessionContext, method: string, payload: unknown) => {
      const logger = options.nativeEventLogger;
      if (!logger) return Effect.void;
      const streamFragment = method === "item/delta";
      if (streamFragment && logger.keepsStreamFragments === false) return Effect.void;
      return Effect.flatMap(nowIso, (observedAt) =>
        logger.write(
          { observedAt, event: { provider: PROVIDER, method, payload } },
          ctx.threadId,
          // A piece of an item; its `item/completed` carries it whole.
          { streamFragment },
        ),
      ).pipe(Effect.ignore);
    };

    const requireSession = (
      threadId: ThreadId,
    ): Effect.Effect<SessionContext, ProviderAdapterSessionNotFoundError> => {
      const ctx = sessions.get(threadId);
      return ctx && !ctx.stopped
        ? Effect.succeed(ctx)
        : Effect.fail(new ProviderAdapterSessionNotFoundError({ provider: PROVIDER, threadId }));
    };

    const requestError = (method: string) => (error: MuseHostError) =>
      new ProviderAdapterRequestError({
        provider: PROVIDER,
        method,
        detail: error.detail,
        ...(error.kind ? { code: error.kind } : {}),
        cause: error,
      });

    const requireHost = (ctx: SessionContext, method: string) =>
      ctx.host && !ctx.host.closing
        ? Effect.succeed(ctx.host)
        : Effect.fail(
            new ProviderAdapterRequestError({
              provider: PROVIDER,
              method,
              detail: "Muse Code is not running for this thread.",
            }),
          );

    const sessionCommand = (
      ctx: SessionContext,
      method: string,
      params: Record<string, unknown>,
      commandOptions?: { readonly commandId?: string; readonly maxAttempts?: number },
    ) =>
      Effect.flatMap(requireHost(ctx, method), (state) =>
        state.host
          .command(method, { sessionId: ctx.museSessionId, ...params }, commandOptions)
          .pipe(Effect.mapError(requestError(method))),
      );

    const sessionRequest = (
      ctx: SessionContext,
      method: string,
      params: Record<string, unknown> = {},
    ) =>
      Effect.flatMap(requireHost(ctx, method), (state) =>
        state.host
          .request(method, { sessionId: ctx.museSessionId, ...params })
          .pipe(Effect.mapError(requestError(method))),
      );

    // ── Turns ────────────────────────────────────────────────────────────

    const beginTurn = (
      ctx: SessionContext,
      input: {
        readonly turnId: TurnId;
        readonly origin: ActiveTurn["origin"];
        readonly suggestionReady?: Effect.Effect<boolean> | undefined;
        readonly plan: boolean;
      },
    ) =>
      Effect.gen(function* () {
        ctx.suggestionTurnId = undefined;
        const turn: ActiveTurn = {
          turnId: input.turnId,
          origin: input.origin,
          suggestionReady: input.suggestionReady,
          plan: input.plan,
          done: yield* Deferred.make<void>(),
          stopRequested: false,
          foregroundDone: false,
          finalText: undefined,
          pendingReads: new Set(),
        };
        ctx.activeTurn = turn;
        ctx.session = {
          ...ctx.session,
          status: "running",
          activeTurnId: turn.turnId,
          updatedAt: yield* nowIso,
        };
        yield* emit({
          type: "turn.started",
          ...(yield* eventBase(ctx, turn.turnId)),
          payload: ctx.model ? { model: ctx.model } : {},
        });
        return turn;
      });

    /**
     * Ends an item a turn left open, so no row spins forever. Subagents and
     * workflows outlive their turn: they become background work instead.
     */
    const closeOpenItems = (ctx: SessionContext, turnId: TurnId, failed: boolean) =>
      Effect.forEach(
        [...ctx.items.values()].filter(
          (state) =>
            state.turnId === turnId &&
            state.started &&
            !state.completed &&
            !state.background &&
            state.item.kind !== "subagent" &&
            state.item.kind !== "workflow",
        ),
        (state) =>
          emitItem(ctx, state, {
            ...state.item,
            status: failed ? "failed" : "completed",
          }),
        { discard: true },
      );

    const dropPendingRequests = (ctx: SessionContext, onlyTurn?: TurnId) =>
      Effect.gen(function* () {
        for (const [requestId, pending] of Array.from(ctx.approvals)) {
          if (onlyTurn !== undefined && pending.turnId !== onlyTurn) continue;
          yield* resolveApproval(ctx, requestId, "cancel");
        }
        for (const [requestId, pending] of Array.from(ctx.questions)) {
          if (onlyTurn !== undefined && pending.turnId !== onlyTurn) continue;
          yield* resolveQuestion(ctx, requestId, {});
        }
      });

    const suggestNextMessage = (
      ctx: SessionContext,
      turnId: TurnId,
      ready: Effect.Effect<boolean>,
    ) =>
      Effect.gen(function* () {
        const state = ctx.host;
        if (
          !state?.host.initialize.experimentalApi ||
          state.promptHintUnsupported ||
          !options.promptSuggestions
        )
          return;
        const current = () =>
          ctx.host === state &&
          !state.closing &&
          !ctx.stopped &&
          !ctx.activeTurn &&
          ctx.queued.size === 0 &&
          ctx.suggestionTurnId === turnId;
        if (!(yield* options.promptSuggestions) || !(yield* ready) || !current()) return;
        const result = yield* state.host
          .request(
            "session/promptHint",
            {
              sessionId: ctx.museSessionId,
              candidates: MUSE_HINTS.map(({ id, description }) => ({ id, description })),
            },
            { timeout: Duration.seconds(15) },
          )
          .pipe(
            Effect.catch((error) => {
              // Some older hosts support experimental methods but lack promptHint.
              if (error.code === -32601) state.promptHintUnsupported = true;
              return Effect.logDebug("Muse returned no prompt hint", {
                code: error.code,
                kind: error.kind,
              }).pipe(Effect.as(undefined));
            }),
          );
        if (!result) return;
        const suggestion = MUSE_HINTS.find(({ id }) => id === result.hintId)?.text;
        if (!suggestion || !(yield* options.promptSuggestions) || !current()) return;
        yield* emit({
          type: "turn.prompt-suggestion.updated",
          ...(yield* eventBase(ctx, turnId)),
          payload: { suggestion },
        });
      }).pipe(Effect.withSpan("MuseAdapter.suggestNextMessage"));

    const finishTurn = (ctx: SessionContext, turn: ActiveTurn, terminal: Terminal) =>
      Effect.gen(function* () {
        if (ctx.activeTurn !== turn) return;
        // Edits read their stored patch before the turn settles.
        yield* Effect.forEach([...turn.pendingReads], (read) => Deferred.await(read), {
          discard: true,
        }).pipe(Effect.timeoutOption(Duration.seconds(10)));
        if (ctx.activeTurn !== turn) return;
        yield* closeOpenItems(ctx, turn.turnId, terminal.kind !== "completed");
        yield* dropPendingRequests(ctx, turn.turnId);
        // Subagents and workflows still running are background work now.
        for (const state of ctx.items.values()) {
          if (
            state.turnId === turn.turnId &&
            !state.completed &&
            !state.background &&
            (state.item.kind === "subagent" || state.item.kind === "workflow")
          ) {
            yield* startBackground(
              ctx,
              state,
              turn.turnId,
              (state.item.objective || state.item.entryId)?.slice(0, 400),
            );
          }
        }
        ctx.activeTurn = undefined;
        for (const [museTurnId, owner] of ctx.joined) {
          if (owner === turn.turnId) ctx.joined.delete(museTurnId);
        }
        ctx.turns.push({ id: turn.turnId });
        const { activeTurnId: _active, ...session } = ctx.session;
        ctx.session = { ...session, status: "ready", updatedAt: yield* nowIso };
        if (turn.plan && terminal.kind === "completed" && turn.finalText?.trim()) {
          yield* emit({
            type: "turn.proposed.completed",
            ...(yield* eventBase(ctx, turn.turnId)),
            payload: { planMarkdown: turn.finalText.trim() },
          });
        }
        yield* emit({
          type: "turn.completed",
          ...(yield* eventBase(ctx, turn.turnId)),
          payload:
            terminal.kind === "completed"
              ? { state: "completed" }
              : terminal.kind === "failed"
                ? {
                    state: "failed",
                    errorMessage: terminal.message,
                    ...withFailureCategory(terminal.failureCategory),
                  }
                : { state: "interrupted", stopReason: terminal.reason },
        });
        if (terminal.kind === "completed" && turn.suggestionReady) {
          ctx.suggestionTurnId = turn.turnId;
          yield* suggestNextMessage(ctx, turn.turnId, turn.suggestionReady).pipe(
            Effect.forkIn(ctx.scope),
          );
        }
        yield* Deferred.succeed(turn.done, undefined);
      });

    // ── Items ────────────────────────────────────────────────────────────

    const itemTurnId = (ctx: SessionContext, item: MuseItem): TurnId | undefined => {
      if (typeof item.turnId === "string" && item.turnId.length > 0) {
        const joined = ctx.joined.get(item.turnId);
        if (joined) return joined;
        return ctx.activeTurn?.turnId === item.turnId
          ? ctx.activeTurn.turnId
          : TurnId.make(item.turnId);
      }
      return ctx.activeTurn?.turnId;
    };

    const subagentData = (ctx: SessionContext, item: MuseItem) => {
      const childId = item.childSessionId ?? item.subagentId ?? item.itemId;
      const status = subagentStatus(item);
      const result = item.result?.text ?? item.result?.summary;
      return {
        toolName: "subagent",
        item: {
          id: item.itemId,
          type: "collabAgentToolCall",
          tool: "spawnAgent",
          status:
            status === "running" ? "inProgress" : status === "completed" ? "completed" : "failed",
          senderThreadId: ctx.museSessionId,
          receiverThreadIds: [childId],
          ...(item.objective ? { prompt: item.objective } : {}),
          ...(item.role ? { agentRole: item.role } : {}),
          agentsStates: {
            [childId]: { status, ...(result ? { message: result } : {}) },
          },
        },
      };
    };

    const emitSubagent = (ctx: SessionContext, state: ItemState, item: MuseItem) =>
      Effect.gen(function* () {
        const childId = item.childSessionId ?? item.subagentId ?? item.itemId;
        const status = subagentStatus(item);
        const result = item.result?.text ?? item.result?.summary;
        yield* emit({
          type: "subagent.metadata.updated",
          ...(yield* eventBase(ctx, state.turnId, childId)),
          payload: {
            agentThreadId: childId,
            transcriptAgentId: childId,
            callId: item.itemId,
            status,
            ...(item.role ? { agentRole: item.role } : {}),
            ...(item.objective ? { objective: item.objective.slice(0, 4_000) } : {}),
            ...(item.depth !== undefined ? { treeDepth: Math.max(1, Math.round(item.depth)) } : {}),
            ...(status !== "running" && result ? { resultBody: result } : {}),
          },
        } as ProviderRuntimeEvent);
      });

    const MUSE_STREAM_OUTPUT_MAX_CHARS = 20_000;

    /** Frees completed item payloads while keeping revision tracking for gap replay and subagent lookups. */
    const retireCompletedItem = (ctx: SessionContext, state: ItemState) => {
      const item = state.item;
      ctx.storedPatches.delete(item.itemId);
      state.streamed = "";
      state.summaryStreamed.clear();
      if (item.kind !== "subagent" && !state.background) {
        ctx.completedItemRevisions.set(item.itemId, item.revision);
        ctx.items.delete(item.itemId);
      }
    };

    /** Publishes one item revision, opening the row first if it was never opened. */
    const emitItem = (ctx: SessionContext, state: ItemState, item: MuseItem) =>
      Effect.gen(function* () {
        state.item = item;
        if (state.completed) {
          ctx.storedPatches.delete(item.itemId);
          return;
        }
        const finished = item.status !== "inProgress";
        const base = yield* eventBase(ctx, state.turnId);
        const itemId = RuntimeItemId.make(item.itemId);
        try {
          switch (item.kind) {
            case "agentMessage": {
              if (!state.started) {
                state.started = true;
                yield* emit({
                  type: "item.started",
                  ...base,
                  itemId,
                  payload: { itemType: "assistant_message", status: "inProgress" },
                });
              }
              const text = item.text ?? "";
              // A final text the deltas missed (a delivery gap) is made up here.
              if (text.startsWith(state.streamed) && text.length > state.streamed.length) {
                const delta = text.slice(state.streamed.length);
                state.streamed = text;
                yield* emit({
                  type: "content.delta",
                  ...base,
                  itemId,
                  payload: { streamKind: "assistant_text", delta },
                });
              }
              if (!finished) return;
              state.completed = true;
              const turn = ctx.activeTurn;
              if (
                turn &&
                state.turnId === turn.turnId &&
                item.messagePhase !== "commentary" &&
                text.trim()
              ) {
                turn.finalText = text;
              }
              yield* emit({
                type: "item.completed",
                ...base,
                itemId,
                payload: {
                  itemType: "assistant_message",
                  status: museItemFailed(item) && !text.trim() ? "failed" : "completed",
                  ...(text.trim() ? { detail: text.trim().slice(0, 4_000) } : {}),
                },
              });
              return;
            }
            case "reasoning": {
              if (!state.started) {
                state.started = true;
                yield* emit({
                  type: "item.started",
                  ...base,
                  itemId,
                  payload: { itemType: "reasoning", status: "inProgress", title: "Thinking" },
                });
              }
              const parts = item.summary ?? [];
              for (const [index, part] of parts.entries()) {
                const seen = state.summaryStreamed.get(index) ?? "";
                if (part.startsWith(seen) && part.length > seen.length) {
                  state.summaryStreamed.set(index, part);
                  yield* emit({
                    type: "content.delta",
                    ...base,
                    itemId,
                    payload: {
                      streamKind: "reasoning_summary_text",
                      delta: part.slice(seen.length),
                      summaryIndex: index,
                    },
                  });
                }
              }
              if (!finished) return;
              state.completed = true;
              const summary = parts.join("\n\n").trim();
              yield* emit({
                type: "item.completed",
                ...base,
                itemId,
                payload: {
                  itemType: "reasoning",
                  status: "completed",
                  title: "Thinking",
                  ...(summary ? { data: { summary } } : {}),
                },
              });
              return;
            }
            case "subagent": {
              // The child session id names the agent everywhere (its own
              // events carry it), and Muse sends it a moment after the start:
              // a row opened under the short subagent id would stay a second,
              // forever-running agent.
              if (!item.childSessionId && subagentStatus(item) === "running") return;
              const data = subagentData(ctx, item);
              if (!state.started) {
                state.started = true;
                yield* emit({
                  type: "item.started",
                  ...base,
                  itemId,
                  payload: {
                    itemType: "collab_agent_tool_call",
                    status: "inProgress",
                    title: "Subagent task",
                    ...(item.objective ? { detail: item.objective.slice(0, 400) } : {}),
                    data,
                  },
                });
              } else if (!finished) {
                yield* emit({
                  type: "item.updated",
                  ...base,
                  itemId,
                  payload: {
                    itemType: "collab_agent_tool_call",
                    status: "inProgress",
                    title: "Subagent task",
                    data,
                  },
                });
              }
              yield* emitSubagent(ctx, state, item);
              const final = subagentStatus(item);
              if (final === "running") return;
              state.completed = true;
              yield* emit({
                type: "item.completed",
                ...base,
                itemId,
                payload: {
                  itemType: "collab_agent_tool_call",
                  status: final === "completed" ? "completed" : "failed",
                  title: "Subagent task",
                  data,
                },
              });
              yield* endBackground(ctx, state, final);
              return;
            }
            case "workflow": {
              const children = item.children ?? [];
              const detail = [
                item.entryId,
                children.length > 0
                  ? `${children.filter((child) => child.terminal !== undefined).length}/${children.length} agents done`
                  : undefined,
              ]
                .filter(Boolean)
                .join(" · ");
              const payload = {
                itemType: "dynamic_tool_call" as const,
                title: "Workflow",
                ...(detail ? { detail } : {}),
                data: {
                  toolName: "workflow",
                  ...(item.workflowRunId ? { workflowRunId: item.workflowRunId } : {}),
                  children: children.map((child) => ({
                    id: child.childId,
                    ...(child.label ? { label: child.label } : {}),
                    status: child.terminal ?? child.status ?? "running",
                  })),
                  ...(item.finalSummary ? { result: item.finalSummary.slice(0, 20_000) } : {}),
                },
              };
              if (!state.started) {
                state.started = true;
                yield* emit({
                  type: "item.started",
                  ...base,
                  itemId,
                  payload: { ...payload, status: "inProgress" },
                });
              } else if (!finished) {
                yield* emit({
                  type: "item.updated",
                  ...base,
                  itemId,
                  payload: { ...payload, status: "inProgress" },
                });
              }
              if (!finished) return;
              state.completed = true;
              const failed = museItemFailed(item);
              yield* emit({
                type: "item.completed",
                ...base,
                itemId,
                payload: { ...payload, status: failed ? "failed" : "completed" },
              });
              yield* endBackground(
                ctx,
                state,
                failed ? "failed" : item.status === "cancelled" ? "interrupted" : "completed",
              );
              return;
            }
            case "compaction": {
              const trigger = item.trigger ?? "auto";
              if (!state.started) {
                state.started = true;
                ctx.activeCompactions.set(item.itemId, {
                  itemId,
                  turnId: state.turnId,
                  trigger,
                });
                if (!ctx.activeTurn && !ctx.stopped && ctx.session.status !== "closed") {
                  ctx.session = { ...ctx.session, status: "running", updatedAt: yield* nowIso };
                  yield* emit({
                    type: "session.state.changed",
                    ...(yield* eventBase(ctx, undefined)),
                    payload: {
                      state: "waiting",
                      reason: "status:compacting",
                      detail: { trigger, projectedByItem: true },
                    },
                  });
                }
                yield* emit({
                  type: "item.started",
                  ...base,
                  itemId,
                  payload: {
                    itemType: "context_compaction",
                    status: "inProgress",
                    data: { trigger },
                  },
                });
              }
              if (!finished) return;
              state.completed = true;
              ctx.activeCompactions.delete(item.itemId);
              const failed = museItemFailed(item);
              const error = failed
                ? item.failureReason?.trim() || item.reason?.trim() || undefined
                : undefined;
              yield* emit({
                type: "item.completed",
                ...base,
                itemId,
                payload: {
                  itemType: "context_compaction",
                  status: failed ? "failed" : "completed",
                  ...(failed ? { title: "Context compaction failed" } : {}),
                  ...(error ? { detail: error } : {}),
                  data: {
                    trigger,
                    ...(item.summarizerUsage ? { summarizerUsage: item.summarizerUsage } : {}),
                    ...(error ? { error } : {}),
                  },
                },
              });
              if (!ctx.activeTurn && ctx.activeCompactions.size === 0 && !ctx.stopped) {
                if (ctx.session.status === "running") {
                  ctx.session = { ...ctx.session, status: "ready", updatedAt: yield* nowIso };
                }
                yield* emit({
                  type: "session.state.changed",
                  ...(yield* eventBase(ctx, undefined)),
                  payload: {
                    state: "ready",
                    reason: failed ? "status:compact_failed" : "status:compacted",
                  },
                });
              }
              return;
            }
            case "toolCall":
            case "userShell":
            case "webSearch": {
              if (isMuseNativeRowTool(item)) {
                state.completed = finished;
                return;
              }
              const identity = identifyMuseTool(item);
              const title = museToolTitle(item, identity);
              const detail = museToolDetail(item, identity);
              const data = museToolData({
                item,
                identity,
                root: ctx.directory,
                storedPatch: ctx.storedPatches.get(item.itemId),
              });
              if (!state.started) {
                state.started = true;
                yield* emit({
                  type: "item.started",
                  ...base,
                  itemId,
                  payload: {
                    itemType: identity.itemType,
                    status: "inProgress",
                    title,
                    ...(detail ? { detail } : {}),
                    data,
                  },
                });
              } else if (!finished) {
                yield* emit({
                  type: "item.updated",
                  ...base,
                  itemId,
                  payload: {
                    itemType: identity.itemType,
                    status: "inProgress",
                    title,
                    ...(detail ? { detail } : {}),
                    data,
                  },
                });
              }
              // A shell moved to the background keeps running past its turn.
              if (
                identity.kind === "shell" &&
                item.background === true &&
                !state.background &&
                !finished
              ) {
                yield* startBackground(ctx, state, state.turnId, detail);
              }
              if (identity.kind === "shell") {
                const output = museCommandOutput(item);
                if (output.startsWith(state.streamed) && output.length > state.streamed.length) {
                  const delta = output.slice(state.streamed.length);
                  state.streamed = output;
                  yield* emit({
                    type: "content.delta",
                    ...base,
                    itemId,
                    payload: { streamKind: "command_output", delta },
                  });
                }
              }
              if (!finished) return;
              state.completed = true;
              yield* emit({
                type: "item.completed",
                ...base,
                itemId,
                payload: {
                  itemType: identity.itemType,
                  status: museItemDeclined(item)
                    ? "declined"
                    : museToolFailed(item, identity)
                      ? "failed"
                      : "completed",
                  title,
                  ...(detail ? { detail } : {}),
                  data: {
                    ...data,
                    ...(item.failureReason ? { error: item.failureReason } : {}),
                  },
                },
              });
              if (state.background) {
                yield* endBackground(
                  ctx,
                  state,
                  museToolFailed(item, identity) ? "failed" : "completed",
                );
              }
              return;
            }
            case "userMessage":
            case "reminderChild":
            case "hookRun":
            case "sideChat":
            case "monitorFeed":
              state.completed = finished;
              return;
            default: {
              // An item kind this driver does not know: shown generically.
              const summary = item.fallbackText ?? item.kind;
              if (!state.started) {
                state.started = true;
                yield* emit({
                  type: "item.started",
                  ...base,
                  itemId,
                  payload: {
                    itemType: "dynamic_tool_call",
                    status: "inProgress",
                    title: summary.slice(0, 200),
                  },
                });
              }
              if (!finished) return;
              state.completed = true;
              yield* emit({
                type: "item.completed",
                ...base,
                itemId,
                payload: {
                  itemType: "dynamic_tool_call",
                  status: museItemFailed(item) ? "failed" : "completed",
                  title: summary.slice(0, 200),
                },
              });
            }
          }
        } finally {
          if (state.completed) {
            retireCompletedItem(ctx, state);
          }
        }
      });

    /** Every piece of background work still running, as one level signal. */
    const publishBackgroundTasks = (ctx: SessionContext) =>
      Effect.gen(function* () {
        yield* emit({
          type: "task.snapshot.updated",
          ...(yield* eventBase(ctx, ctx.activeTurn?.turnId)),
          payload: {
            tasks: [...ctx.items.values()]
              .filter((state) => state.background)
              .map((state) => ({
                taskId: RuntimeTaskId.make(state.item.itemId),
                toolUseId: state.item.itemId,
                ...museBackgroundTaskType(state.item),
                ...(state.backgroundDescription
                  ? { description: state.backgroundDescription }
                  : {}),
                ...(museStopCommand(state.item) ? { stoppable: true } : {}),
                ...(state.released === true ? { awaited: false } : {}),
              })),
          },
        });
      });

    const startBackground = (
      ctx: SessionContext,
      state: ItemState,
      turnId: TurnId | undefined,
      description: string | undefined,
    ) =>
      Effect.gen(function* () {
        state.background = true;
        state.backgroundSinceMs = yield* Clock.currentTimeMillis;
        state.backgroundDescription = description?.trim() || undefined;
        yield* emit({
          type: "task.started",
          ...(yield* eventBase(ctx, turnId)),
          payload: {
            taskId: RuntimeTaskId.make(state.item.itemId),
            taskType: museBackgroundTaskType(state.item).taskType,
            toolUseId: state.item.itemId,
            isBackgrounded: true,
            pendingCountManagedBySnapshot: true,
            ...(state.backgroundDescription ? { description: state.backgroundDescription } : {}),
            ...(museStopCommand(state.item) ? { stoppable: true } : {}),
          },
        } as ProviderRuntimeEvent);
        yield* publishBackgroundTasks(ctx);
      });

    /** The user moved on: commands left running on purpose are not awaited. */
    const releaseCommands = (ctx: SessionContext, release: CommandRelease) =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        let released = false;
        for (const state of ctx.items.values()) {
          if (
            state.background &&
            state.released !== true &&
            museBackgroundTaskType(state.item).kind === "command" &&
            releasesCommand(release, state.backgroundSinceMs, nowMs)
          ) {
            state.released = true;
            released = true;
          }
        }
        if (released) yield* publishBackgroundTasks(ctx);
      });

    const endBackground = (
      ctx: SessionContext,
      state: ItemState,
      status: "completed" | "failed" | "interrupted",
    ) =>
      Effect.gen(function* () {
        if (!state.background) return;
        state.background = false;
        yield* emit({
          type: "task.completed",
          ...(yield* eventBase(ctx, state.turnId)),
          payload: {
            taskId: RuntimeTaskId.make(state.item.itemId),
            taskType: museBackgroundTaskType(state.item).taskType,
            toolUseId: state.item.itemId,
            pendingCountManagedBySnapshot: true,
            status:
              status === "completed" ? "completed" : status === "failed" ? "failed" : "stopped",
          },
        } as ProviderRuntimeEvent);
        yield* publishBackgroundTasks(ctx);
      });

    /** Reads a finished edit's stored patch to the end, so its line counts are exact. */
    const readStoredPatch = (ctx: SessionContext, item: MuseItem) =>
      Effect.gen(function* () {
        const ref = item.patchRef;
        if (!ref || ctx.storedPatches.has(item.itemId)) return;
        if (ref.availability !== undefined && ref.availability !== "available") return;
        if ((ref.byteLen ?? 0) > PATCH_READ_LIMIT_BYTES) return;
        let content = "";
        let offset = 0;
        const result = yield* Effect.gen(function* () {
          for (let page = 0; page < 64; page += 1) {
            const raw = yield* sessionRequest(ctx, "item/readOutput", {
              itemId: item.itemId,
              outputRef: ref.id,
              offsetBytes: offset,
            });
            const decoded = decodeReadOutput(raw);
            if (Option.isNone(decoded)) return false;
            const chunk = decoded.value;
            content +=
              chunk.encoding === "base64"
                ? Buffer.from(chunk.content, "base64").toString("utf8")
                : chunk.content;
            offset = chunk.offsetBytes + chunk.byteLen;
            if (chunk.eof) return true;
            if (chunk.byteLen === 0) return false;
          }
          return false;
        }).pipe(Effect.orElseSucceed(() => false));
        if (
          result &&
          content &&
          !ctx.completedItemRevisions.has(item.itemId) &&
          ctx.items.get(item.itemId)?.completed !== true
        ) {
          ctx.storedPatches.set(item.itemId, content);
        }
      });

    const recordMuseCumulativeItemUsage = (
      ctx: SessionContext,
      key: string,
      raw: typeof MuseTokenUsage.Type | undefined,
      model: string | null | undefined,
      consentSnapshot?: TokenUsageConsentSnapshot,
    ) => {
      if (raw === undefined || Option.isNone(tokenTelemetry)) return;
      const current = tokenTotalsFromInclusiveInput({
        inputTokens: raw.inputTokens,
        cachedInputTokens: raw.cacheReadTokens ?? raw.cachedTokens,
        cacheCreationTokens: raw.cacheWriteTokens,
        outputTokens: raw.outputTokens,
        reasoningTokens: raw.reasoningTokens,
      });
      if (current === null) return;
      const prev = ctx.recordedItemUsage.get(key);
      const nextHighWater: UsageTokenTotals = prev
        ? {
            uncachedInputTokens: Math.max(prev.uncachedInputTokens, current.uncachedInputTokens),
            cachedInputTokens: Math.max(prev.cachedInputTokens, current.cachedInputTokens),
            cacheCreationTokens: Math.max(prev.cacheCreationTokens, current.cacheCreationTokens),
            outputTokens: Math.max(prev.outputTokens, current.outputTokens),
            reasoningTokens: Math.max(prev.reasoningTokens, current.reasoningTokens),
          }
        : current;
      ctx.recordedItemUsage.set(key, nextHighWater);
      const delta = prev
        ? tokenTotalsFromDisjointInput({
            uncachedInputTokens: nextHighWater.uncachedInputTokens - prev.uncachedInputTokens,
            cachedInputTokens: nextHighWater.cachedInputTokens - prev.cachedInputTokens,
            cacheCreationTokens: nextHighWater.cacheCreationTokens - prev.cacheCreationTokens,
            outputTokens: nextHighWater.outputTokens - prev.outputTokens,
            reasoningTokens: nextHighWater.reasoningTokens - prev.reasoningTokens,
          })
        : current;
      if (delta !== null) {
        tokenTelemetry.value.record(
          {
            provider: PROVIDER,
            model: model ?? ctx.model,
            totals: delta,
          },
          consentSnapshot,
        );
      }
    };

    const recordMuseItemTelemetry = (
      ctx: SessionContext,
      item: MuseItem,
      consentSnapshot?: TokenUsageConsentSnapshot,
    ) => {
      if (item.kind === "subagent" && !item.workflowRunId) {
        recordMuseCumulativeItemUsage(
          ctx,
          `subagent:${item.itemId}`,
          item.usage,
          ctx.model,
          consentSnapshot,
        );
        return;
      }
      if (item.kind === "reminderChild") {
        recordMuseCumulativeItemUsage(
          ctx,
          `reminderChild:${item.itemId}`,
          item.usage,
          ctx.model,
          consentSnapshot,
        );
        return;
      }
      if (item.kind === "workflow" && item.children) {
        const runKey = item.workflowRunId ?? item.itemId;
        for (const child of item.children) {
          recordMuseCumulativeItemUsage(
            ctx,
            `workflow:${runKey}:${child.childId}:${child.attempt ?? 0}`,
            child.usage,
            child.modelId ?? ctx.model,
            consentSnapshot,
          );
        }
      }
    };

    const applyItem = (
      ctx: SessionContext,
      item: MuseItem,
      consentSnapshot?: TokenUsageConsentSnapshot,
    ) =>
      Effect.gen(function* () {
        recordMuseItemTelemetry(ctx, item, consentSnapshot);
        const completedRevision = ctx.completedItemRevisions.get(item.itemId);
        if (completedRevision !== undefined) {
          if (item.revision > completedRevision) {
            ctx.completedItemRevisions.set(item.itemId, item.revision);
          }
          return;
        }
        const existing = ctx.items.get(item.itemId);
        if (existing && existing.item.revision > item.revision) return;
        if (existing?.completed) {
          existing.item = item;
          return;
        }
        const state: ItemState = existing ?? {
          item,
          turnId: itemTurnId(ctx, item),
          streamed: "",
          summaryStreamed: new Map(),
          started: false,
          completed: false,
          background: false,
        };
        if (!existing) ctx.items.set(item.itemId, state);
        // A finished edit with a stored patch is published once the patch is read.
        if (
          item.status === "completed" &&
          item.patchRef !== undefined &&
          !ctx.storedPatches.has(item.itemId) &&
          (item.kind === "toolCall" || item.kind === "userShell")
        ) {
          const turn = ctx.activeTurn?.turnId === state.turnId ? ctx.activeTurn : undefined;
          // The turn settles only after this edit is published with its counts.
          const read = yield* Deferred.make<void>();
          turn?.pendingReads.add(read);
          state.item = item;
          yield* readStoredPatch(ctx, item).pipe(
            Effect.andThen(Effect.suspend(() => emitItem(ctx, state, state.item))),
            Effect.ensuring(
              Effect.suspend(() => {
                turn?.pendingReads.delete(read);
                return Deferred.succeed(read, undefined);
              }),
            ),
            Effect.forkIn(ctx.scope),
          );
          return;
        }
        yield* emitItem(ctx, state, item);
      });

    const applyDelta = (ctx: SessionContext, delta: typeof MuseItemDelta.Type) =>
      Effect.gen(function* () {
        const state = ctx.items.get(delta.itemId);
        if (!state || state.completed || delta.delta.length === 0) return;
        const field = delta.field ?? "text";
        const item = state.item;
        if (field === "text" && item.kind === "agentMessage") {
          const base = yield* eventBase(ctx, state.turnId);
          const itemId = RuntimeItemId.make(item.itemId);
          if (!state.started) {
            state.started = true;
            yield* emit({
              type: "item.started",
              ...base,
              itemId,
              payload: { itemType: "assistant_message", status: "inProgress" },
            });
          }
          const prevText = item.text ?? "";
          const nextText = prevText + delta.delta;
          state.item = { ...item, text: nextText };
          if (prevText === state.streamed) {
            state.streamed = nextText;
            yield* emit({
              type: "content.delta",
              ...base,
              itemId,
              payload: { streamKind: "assistant_text", delta: delta.delta },
            });
          } else if (
            nextText.length > state.streamed.length &&
            nextText.startsWith(state.streamed)
          ) {
            const unseen = nextText.slice(state.streamed.length);
            state.streamed = nextText;
            yield* emit({
              type: "content.delta",
              ...base,
              itemId,
              payload: { streamKind: "assistant_text", delta: unseen },
            });
          }
          return;
        }
        if (field.startsWith("summary.") && item.kind === "reasoning") {
          const index = Number(field.slice("summary.".length));
          if (!Number.isSafeInteger(index) || index < 0 || index > 100) return;
          const base = yield* eventBase(ctx, state.turnId);
          const itemId = RuntimeItemId.make(item.itemId);
          if (!state.started) {
            state.started = true;
            yield* emit({
              type: "item.started",
              ...base,
              itemId,
              payload: { itemType: "reasoning", status: "inProgress", title: "Thinking" },
            });
          }
          const prevPart = item.summary?.[index] ?? "";
          const seen = state.summaryStreamed.get(index) ?? "";
          const nextPart = prevPart + delta.delta;
          const summary = [...(item.summary ?? [])];
          summary[index] = nextPart;
          state.item = { ...item, summary };
          if (prevPart === seen) {
            state.summaryStreamed.set(index, nextPart);
            yield* emit({
              type: "content.delta",
              ...base,
              itemId,
              payload: {
                streamKind: "reasoning_summary_text",
                delta: delta.delta,
                summaryIndex: index,
              },
            });
          } else if (nextPart.length > seen.length && nextPart.startsWith(seen)) {
            const unseen = nextPart.slice(seen.length);
            state.summaryStreamed.set(index, nextPart);
            yield* emit({
              type: "content.delta",
              ...base,
              itemId,
              payload: {
                streamKind: "reasoning_summary_text",
                delta: unseen,
                summaryIndex: index,
              },
            });
          }
          return;
        }
        if (
          (field === "output" || field === "visibleOutput") &&
          (item.kind === "toolCall" || item.kind === "userShell")
        ) {
          if (isMuseNativeRowTool(item)) return;
          const identity = identifyMuseTool(item);
          if (identity.kind === "shell" && state.started) {
            const prevOutput = item.visibleOutput ?? "";
            if (prevOutput.length >= MUSE_STREAM_OUTPUT_MAX_CHARS) return;
            const remaining = MUSE_STREAM_OUTPUT_MAX_CHARS - prevOutput.length;
            const chunk =
              delta.delta.length <= remaining ? delta.delta : delta.delta.slice(0, remaining);
            const nextOutput = prevOutput + chunk;
            state.item = { ...item, visibleOutput: nextOutput };
            if (prevOutput === state.streamed) {
              state.streamed = nextOutput;
              yield* emit({
                type: "content.delta",
                ...(yield* eventBase(ctx, state.turnId)),
                itemId: RuntimeItemId.make(item.itemId),
                payload: { streamKind: "command_output", delta: chunk },
              });
            } else if (
              nextOutput.length > state.streamed.length &&
              nextOutput.startsWith(state.streamed)
            ) {
              const unseen = nextOutput.slice(state.streamed.length);
              state.streamed = nextOutput;
              yield* emit({
                type: "content.delta",
                ...(yield* eventBase(ctx, state.turnId)),
                itemId: RuntimeItemId.make(item.itemId),
                payload: { streamKind: "command_output", delta: unseen },
              });
            }
            return;
          }
          yield* emitItem(ctx, state, {
            ...item,
            visibleOutput: (item.visibleOutput ?? "") + delta.delta,
          });
          return;
        }
        if (field === "text") {
          yield* emitItem(ctx, state, { ...item, text: (item.text ?? "") + delta.delta });
        } else if (field === "output" || field === "visibleOutput") {
          yield* emitItem(ctx, state, {
            ...item,
            visibleOutput: (item.visibleOutput ?? "") + delta.delta,
          });
        } else if (field.startsWith("summary.")) {
          const index = Number(field.slice("summary.".length));
          if (!Number.isSafeInteger(index) || index < 0 || index > 100) return;
          const summary = [...(item.summary ?? [])];
          summary[index] = (summary[index] ?? "") + delta.delta;
          yield* emitItem(ctx, state, { ...item, summary });
        }
      });

    // ── Approvals and questions ──────────────────────────────────────────

    /** The tool call an approval is about, so the chat shows it on that call's row. */
    const approvalItemId = (approval: MuseApproval) =>
      approval.itemId ? { itemId: RuntimeItemId.make(approval.itemId) } : {};

    const resolveApproval = (
      ctx: SessionContext,
      requestId: ApprovalRequestId,
      decision: ProviderApprovalDecision,
    ) =>
      Effect.gen(function* () {
        const pending = ctx.approvals.get(requestId);
        if (!pending) return;
        ctx.approvals.delete(requestId);
        if (ctx.approvalIds.get(pending.approval.approvalId) === requestId) {
          ctx.approvalIds.delete(pending.approval.approvalId);
        }
        yield* emit({
          type: "request.resolved",
          ...(yield* eventBase(ctx, pending.turnId)),
          ...approvalItemId(pending.approval),
          requestId: RuntimeRequestId.make(requestId),
          payload: { requestType: museRequestType(pending.approval.subject), decision },
        });
      });

    const resolveQuestion = (
      ctx: SessionContext,
      requestId: ApprovalRequestId,
      answers: ProviderUserInputAnswers,
    ) =>
      Effect.gen(function* () {
        const pending = ctx.questions.get(requestId);
        if (!pending) return;
        ctx.questions.delete(requestId);
        ctx.questionIds.delete(pending.input.userInputId);
        yield* emit({
          type: "user-input.resolved",
          ...(yield* eventBase(ctx, pending.turnId)),
          requestId: RuntimeRequestId.make(requestId),
          payload: { answers },
        });
      });

    const decideApproval = (
      ctx: SessionContext,
      approval: MuseApproval,
      choice: MuseApprovalChoice,
    ) =>
      sessionCommand(
        ctx,
        "approval/decide",
        {
          approvalId: approval.approvalId,
          requirementId: approval.currentRequirementId,
          choiceId: choice.choiceId,
        },
        { maxAttempts: 1 },
      );

    /** A file write inside the workspace roots that auto-accept edits may approve. */
    const isWorkspaceWrite = (ctx: SessionContext, approval: MuseApproval) =>
      Effect.gen(function* () {
        const subject = approval.subject;
        if (subject.kind !== "fileAccess" || subject.access === "read") return false;
        if (approval.protectedWrite === true || !subject.path) return false;
        if (!NodePath.isAbsolute(subject.path)) return false;
        // A file (or folder) that does not exist yet: its nearest existing
        // folder decides, so links are still resolved.
        const missing: Array<string> = [];
        let existing = NodePath.normalize(subject.path);
        let target: string | undefined;
        while (target === undefined) {
          const resolved = yield* fileSystem.realPath(existing).pipe(Effect.option);
          if (resolved._tag === "Some") {
            target = NodePath.join(resolved.value, ...missing.toReversed());
            break;
          }
          const parent = NodePath.dirname(existing);
          if (parent === existing) return false;
          missing.push(NodePath.basename(existing));
          existing = parent;
        }
        if (missing.includes("..")) return false;
        const root = ctx.directory.replace(/[\\/]+$/u, "");
        return target === root || target.startsWith(`${root}/`) || target.startsWith(`${root}\\`);
      });

    const openApproval = (ctx: SessionContext, approval: MuseApproval) =>
      Effect.gen(function* () {
        if (approval.sessionId !== ctx.museSessionId) return;
        const existingId = ctx.approvalIds.get(approval.approvalId);
        const existing = existingId ? ctx.approvals.get(existingId) : undefined;
        if (
          existing &&
          existing.approval.currentRequirementId.sourceIndex ===
            approval.currentRequirementId.sourceIndex
        ) {
          // The same stage again (request and notification both carry it).
          existing.approval = approval;
          return;
        }
        if (existing) {
          // The previous stage was decided; the next one is its own request.
          yield* resolveApproval(ctx, existing.requestId, existing.decided ?? "accept");
        }
        const host = ctx.host;
        const choices = museChoicesByDecision(approval.availableChoices);
        const once = choices.get("accept");
        const autoApprove =
          host !== undefined &&
          !host.plan &&
          once !== undefined &&
          once.scope === "once" &&
          ((approval.subagentOrigin !== undefined && host.profile.autoApproveSubagents) ||
            (host.profile.autoApproveWorkspaceWrites &&
              approval.subagentOrigin === undefined &&
              (yield* isWorkspaceWrite(ctx, approval))));
        if (autoApprove) {
          const approved = yield* decideApproval(ctx, approval, once).pipe(
            Effect.as(true),
            Effect.catch((error) =>
              Effect.logWarning("Muse auto-approval failed; asking the user", { error }).pipe(
                Effect.as(false),
              ),
            ),
          );
          if (approved) return;
        }
        const requestId = ApprovalRequestId.make(yield* randomUUIDv4);
        const turnId =
          approval.subagentOrigin === undefined && approval.turnId
            ? ctx.activeTurn?.turnId === approval.turnId
              ? ctx.activeTurn.turnId
              : TurnId.make(approval.turnId)
            : ctx.activeTurn?.turnId;
        ctx.approvals.set(requestId, { requestId, approval, turnId, decided: undefined });
        ctx.approvalIds.set(approval.approvalId, requestId);
        const requestType = museRequestType(approval.subject);
        const detail = museApprovalDetail(approval);
        const reason = approval.reviewerReason?.trim();
        yield* emit({
          type: "request.opened",
          ...(yield* eventBase(ctx, turnId, approval.subagentOrigin?.childSessionId)),
          ...approvalItemId(approval),
          requestId: RuntimeRequestId.make(requestId),
          payload: {
            requestType,
            ...(detail ? { detail: detail.slice(0, 2_000) } : {}),
            ...(reason ? { reason } : {}),
            availableDecisions: museAvailableDecisions(approval.availableChoices),
            args: {
              kind: approval.subject.kind,
              ...(approval.subject.command ? { command: approval.subject.command } : {}),
              ...(approval.subject.path ? { path: approval.subject.path } : {}),
              ...(approval.subject.host ? { host: approval.subject.host } : {}),
              ...(approval.toolName ? { toolName: approval.toolName } : {}),
            },
          },
          raw: { source: "muse.msp.notification", method: "approval/requested", payload: approval },
        });
      });

    const updateApproval = (ctx: SessionContext, update: typeof MuseApprovalUpdate.Type) =>
      Effect.gen(function* () {
        const requestId = ctx.approvalIds.get(update.approvalId);
        const pending = requestId ? ctx.approvals.get(requestId) : undefined;
        if (!pending) return;
        yield* openApproval(ctx, {
          ...pending.approval,
          currentRequirementId: update.currentRequirementId,
          availableChoices: update.availableChoices,
          subject: update.subject,
        });
      });

    const openQuestion = (ctx: SessionContext, input: MuseUserInput) =>
      Effect.gen(function* () {
        if (input.sessionId !== ctx.museSessionId || ctx.questionIds.has(input.userInputId)) return;
        const requestId = ApprovalRequestId.make(yield* randomUUIDv4);
        const turnId = ctx.activeTurn?.turnId;
        ctx.questions.set(requestId, { requestId, input, turnId });
        ctx.questionIds.set(input.userInputId, requestId);
        yield* emit({
          type: "user-input.requested",
          ...(yield* eventBase(ctx, turnId)),
          requestId: RuntimeRequestId.make(requestId),
          payload: {
            questions: input.questions.map((question) => ({
              id: question.id,
              header: question.header.trim() || "Question",
              question: question.question.trim() || question.header.trim() || "Question",
              options: question.options
                .filter((option) => option.label.trim())
                .map((option) => ({
                  label: option.label.trim(),
                  description: option.description?.trim() || option.label.trim(),
                })),
              multiSelect: question.selection.mode === "multiple",
            })),
          },
          raw: { source: "muse.msp.notification", method: "userInput/requested", payload: input },
        });
      });

    // ── Notifications ────────────────────────────────────────────────────

    const onHostLost = (ctx: SessionContext, state: HostState, reason: string) =>
      Effect.gen(function* () {
        if (ctx.host !== state || state.closing || ctx.stopped) return;
        yield* stopContext(ctx, reason);
      });

    /** Pages the durable events a delivery gap dropped and applies them like live ones. */
    const fillGap = (ctx: SessionContext, gap: typeof MuseViewGap.Type, generation: number) =>
      Effect.gen(function* () {
        const consentSnapshot = Option.isSome(tokenTelemetry)
          ? tokenTelemetry.value.captureConsent()
          : null;
        let cursor: string = gap.after;
        for (let page = 0; page < 200; page += 1) {
          const raw = yield* sessionRequest(ctx, "view/page", {
            cursor,
            direction: "forward",
            limit: 500,
          });
          const events = Array.isArray(raw.events) ? raw.events : [];
          for (const event of events) {
            if (!isRecord(event) || typeof event.method !== "string") continue;
            const params = isRecord(event.params) ? event.params : {};
            yield* handleNotification(
              ctx,
              generation,
              { method: event.method, params },
              consentSnapshot,
            );
            if (params.viewCursor === gap.next) return;
          }
          const next = typeof raw.nextCursor === "string" ? raw.nextCursor : undefined;
          if (!next || next === cursor) return;
          cursor = next;
        }
      }).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            // The turn cannot be observed any more: stop its work before saying so.
            const turn = ctx.activeTurn;
            if (!turn) return;
            yield* sessionCommand(ctx, "turn/interrupt", { turnId: turn.turnId }).pipe(
              Effect.ignore,
            );
            yield* finishTurn(ctx, turn, {
              kind: "failed",
              message: `Lost part of Muse Code's progress and could not read it back: ${error.message}`,
            });
          }),
        ),
      );

    const decodeGoal = decodeWith(Schema.NullOr(MuseGoal));
    const applyGoal = (ctx: SessionContext, goal: MuseGoal | null) =>
      Effect.gen(function* () {
        const base = yield* eventBase(ctx, undefined);
        if (!goal) {
          ctx.goal = null;
          yield* emit({ ...base, type: "goal.cleared", payload: {} });
        } else {
          if (!goal.objective.trim()) return;
          const iso = (ms: number | undefined) =>
            ms !== undefined && Number.isFinite(new Date(ms).getTime())
              ? new Date(ms).toISOString()
              : undefined;
          const status =
            goal.status === "paused" || goal.status === "blocked" || goal.status === "active"
              ? goal.status
              : goal.status === "completed" || goal.status === "complete" || goal.status === "done"
                ? "complete"
                : "blocked";
          ctx.goal = {
            objective: goal.objective.trim(),
            status,
            createdAt: iso(goal.createdAtMs) ?? ctx.goal?.createdAt ?? base.createdAt,
            updatedAt: iso(goal.updatedAtMs) ?? base.createdAt,
            tokensUsed: 0,
            timeUsedSeconds: 0,
            lastCheck: [`${goal.percentComplete}%`, goal.currentWork, goal.nextWork]
              .filter(Boolean)
              .join(" "),
          };
          yield* emit({ ...base, type: "goal.updated", payload: { goal: ctx.goal } });
        }
        if (ctx.goalChanged) yield* ctx.goalChanged(ctx.goal);
      });

    const handleNotification = (
      ctx: SessionContext,
      generation: number,
      notification: MuseNotification,
      consentSnapshot?: TokenUsageConsentSnapshot,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (ctx.stopped || ctx.host?.generation !== generation) return;
        const { method, params } = notification;
        yield* logNative(ctx, method, params);
        // Host-level notifications carry no session id.
        switch (method) {
          case "usage/changed": {
            const usage = decodeSubscriptionUsage(params);
            if (Option.isSome(usage)) {
              yield* options.onSubscriptionUsage(usage.value, {
                accountEmail: ctx.host?.accountEmail,
              });
            }
            return;
          }
          case "account/changed": {
            const currentHost = ctx.host;
            if (currentHost) {
              currentHost.accountEmail = undefined;
              const updatedAccount = yield* readHostAccount(currentHost.host);
              if (ctx.host === currentHost) {
                currentHost.accountEmail = accountEmailFromState(updatedAccount);
              }
            }
            yield* options.onAccountChanged;
            return;
          }
          case "session/listChanged":
          case "account/loginCompleted":
            return;
        }
        if (params.sessionId !== ctx.museSessionId) return;
        switch (method) {
          case "session/goalChanged": {
            const goal = decodeGoal(params.goal);
            if (Option.isSome(goal)) yield* applyGoal(ctx, goal.value);
            return;
          }
          case "turn/started": {
            const started = decodeTurnStarted(params);
            if (Option.isNone(started)) return;
            const turnId = started.value.turnId;
            ctx.queued.delete(turnId);
            if (ctx.startedTurnIds.has(turnId)) return;
            ctx.startedTurnIds.add(turnId);
            if (ctx.activeTurn?.turnId === turnId) return;
            if (ctx.activeTurn) {
              // Muse runs its own turn next to ours: the running turn shows it.
              ctx.joined.set(turnId, ctx.activeTurn.turnId);
              return;
            }
            // Muse started a turn on its own: a finished workflow or task reporting back.
            if (ctx.stoppedWork.size > 0) {
              yield* sessionCommand(ctx, "turn/interrupt", { turnId }).pipe(Effect.ignore);
              return;
            }
            yield* beginTurn(ctx, {
              turnId: TurnId.make(turnId),
              origin: "provider",
              plan: ctx.host?.plan ?? false,
            });
            return;
          }
          case "turn/completed": {
            const completed = decodeTurnCompleted(params);
            if (Option.isNone(completed)) return;
            if (ctx.joined.delete(completed.value.turnId)) return;
            const turn = ctx.activeTurn;
            if (!turn || turn.turnId !== completed.value.turnId) return;
            const value = completed.value;
            yield* finishTurn(
              ctx,
              turn,
              museTurnSucceeded(value)
                ? { kind: "completed" }
                : value.terminal === "cancelled" || turn.stopRequested
                  ? {
                      kind: "interrupted",
                      reason: turn.stopRequested ? "user" : (value.reason ?? "cancelled"),
                    }
                  : {
                      kind: "failed",
                      message: museTurnErrorMessage(value),
                      ...withFailureCategory(museFailureCategory(value)),
                    },
            );
            if (value.error?.kind === "authRequired") yield* options.onAccountChanged;
            return;
          }
          case "turn/foregroundCompleted": {
            const foreground = decodeTurnForegroundCompleted(params);
            if (Option.isNone(foreground)) return;
            if (ctx.activeTurn?.turnId === foreground.value.turnId) {
              ctx.activeTurn.foregroundDone = true;
            }
            return;
          }
          case "turn/unqueued": {
            const unqueued = decodeTurnUnqueued(params);
            if (Option.isNone(unqueued)) return;
            ctx.queued.delete(unqueued.value.turnId);
            const turn = ctx.activeTurn;
            if (turn && turn.turnId === unqueued.value.turnId) {
              yield* finishTurn(ctx, turn, { kind: "interrupted", reason: "user" });
            }
            return;
          }
          case "turn/retryScheduled":
          case "turn/modelRetryScheduled": {
            const retry = decodeTurnRetry(params);
            if (Option.isNone(retry) || !ctx.activeTurn) return;
            const attempt = retry.value.nextAttempt;
            const reason = retry.value.reason?.trim();
            yield* emit({
              type: "runtime.warning",
              ...(yield* eventBase(ctx, ctx.activeTurn.turnId)),
              payload: {
                message: `Muse Code is retrying the model request${attempt ? ` (attempt ${attempt}${retry.value.maxAttempts ? ` of ${retry.value.maxAttempts}` : ""})` : ""}${reason ? `: ${reason}` : "."}`,
                warningKind: "api-retry",
              },
            } as ProviderRuntimeEvent);
            return;
          }
          case "item/started":
          case "item/updated":
          case "item/completed": {
            const event = decodeItemEvent(params);
            if (Option.isSome(event)) yield* applyItem(ctx, event.value.item, consentSnapshot);
            return;
          }
          case "item/delta": {
            const delta = decodeDelta(params);
            if (Option.isSome(delta)) yield* applyDelta(ctx, delta.value);
            return;
          }
          case "approval/requested": {
            const approval = decodeApproval(params);
            if (Option.isSome(approval)) yield* openApproval(ctx, approval.value);
            return;
          }
          case "approval/updated": {
            const update = decodeApprovalUpdate(params);
            if (Option.isSome(update)) yield* updateApproval(ctx, update.value);
            return;
          }
          case "approval/resolved": {
            const resolved = decodeApprovalResolved(params);
            if (Option.isNone(resolved)) return;
            const requestId = ctx.approvalIds.get(resolved.value.approvalId);
            const pending = requestId ? ctx.approvals.get(requestId) : undefined;
            if (!requestId || !pending) return;
            const decision =
              pending.decided ??
              (resolved.value.decision.startsWith("approved")
                ? "accept"
                : resolved.value.decision === "abort"
                  ? "cancel"
                  : "decline");
            yield* resolveApproval(ctx, requestId, decision);
            return;
          }
          case "userInput/requested": {
            const input = decodeUserInput(params);
            if (Option.isSome(input)) yield* openQuestion(ctx, input.value);
            return;
          }
          case "userInput/settled": {
            const settled = decodeUserInputSettled(params);
            if (Option.isNone(settled)) return;
            const requestId = ctx.questionIds.get(settled.value.userInputId);
            if (requestId) yield* resolveQuestion(ctx, requestId, {});
            return;
          }
          case "session/todoListChanged": {
            const todo = decodeTodoList(params);
            if (Option.isNone(todo)) return;
            const plan = todo.value.items
              .filter((entry) => entry.text.trim() && entry.status !== "cancelled")
              .map((entry) => ({ step: entry.text.trim(), status: todoStatus(entry.status) }));
            yield* emit({
              type: "turn.plan.updated",
              ...(yield* eventBase(ctx, ctx.activeTurn?.turnId)),
              payload: { plan },
            });
            return;
          }
          case "session/tokenUsage": {
            const usage = decodeTokenUsage(params);
            if (Option.isNone(usage)) return;
            const raw = usage.value.usage;
            const prompt = Math.round(usage.value.promptTokens ?? raw.inputTokens ?? 0);
            const output = Math.round(raw.outputTokens ?? 0);
            const used = prompt + output;
            if (used <= 0) return;
            if (Option.isSome(tokenTelemetry)) {
              const dedupeCursor =
                typeof params.viewCursor === "string" && params.viewCursor.length > 0
                  ? params.viewCursor
                  : typeof params.eventId === "string" && params.eventId.length > 0
                    ? params.eventId
                    : undefined;
              const alreadyCounted =
                dedupeCursor !== undefined && ctx.recordedTokenUsageCursors.has(dedupeCursor);
              if (!alreadyCounted) {
                if (dedupeCursor !== undefined) {
                  ctx.recordedTokenUsageCursors.add(dedupeCursor);
                }
                const totals = tokenTotalsFromInclusiveInput({
                  inputTokens: prompt,
                  cachedInputTokens: raw.cacheReadTokens ?? raw.cachedTokens,
                  cacheCreationTokens: raw.cacheWriteTokens,
                  outputTokens: output,
                  reasoningTokens: raw.reasoningTokens,
                });
                if (totals !== null) {
                  tokenTelemetry.value.record(
                    {
                      provider: PROVIDER,
                      model: usage.value.modelId ?? ctx.model,
                      totals,
                    },
                    consentSnapshot,
                  );
                }
              }
            }
            yield* emit({
              type: "thread.token-usage.updated",
              ...(yield* eventBase(ctx, ctx.activeTurn?.turnId)),
              payload: {
                usage: {
                  usedTokens: used,
                  lastUsedTokens: used,
                  lastInputTokens: prompt,
                  lastCachedInputTokens: Math.round(raw.cacheReadTokens ?? raw.cachedTokens ?? 0),
                  lastOutputTokens: output,
                  ...(raw.reasoningTokens
                    ? { lastReasoningOutputTokens: Math.round(raw.reasoningTokens) }
                    : {}),
                  compactsAutomatically: true,
                },
              },
            });
            return;
          }
          case "session/contextUsage": {
            const usage = decodeContextUsage(params);
            if (Option.isNone(usage)) return;
            yield* emit({
              type: "thread.token-usage.updated",
              ...(yield* eventBase(ctx, ctx.activeTurn?.turnId)),
              payload: {
                usage: {
                  usedTokens: Math.round(usage.value.usedTokens),
                  ...(usage.value.windowTokens && usage.value.windowTokens > 0
                    ? { maxTokens: Math.round(usage.value.windowTokens) }
                    : {}),
                  compactsAutomatically: true,
                },
              },
            });
            return;
          }
          case "session/modelChanged": {
            const changed = decodeModelChanged(params);
            if (Option.isSome(changed) && changed.value.modelId) {
              ctx.model = changed.value.modelId;
              ctx.session = { ...ctx.session, model: changed.value.modelId };
            }
            return;
          }
          case "view/gap": {
            const gap = decodeViewGap(params);
            if (Option.isSome(gap)) yield* fillGap(ctx, gap.value, generation);
            return;
          }
          case "session/closed": {
            const closed = decodeSessionClosed(params);
            if (Option.isSome(closed) && ctx.host && !ctx.host.closing) {
              yield* onHostLost(ctx, ctx.host, museSessionClosedMessage(closed.value.reason));
            }
            return;
          }
          case "session/viewHealthChanged": {
            const health = decodeViewHealth(params);
            if (Option.isSome(health) && health.value.health === "unavailable" && ctx.host) {
              yield* onHostLost(
                ctx,
                ctx.host,
                "Muse Code can no longer report this conversation's progress.",
              );
            }
            return;
          }
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Muse notification handling failed", {
            method: notification.method,
            cause,
          }),
        ),
      );

    const handleServerRequest = (
      ctx: SessionContext,
      generation: number,
      request: { readonly method: string; readonly params: Record<string, unknown> },
    ) =>
      Effect.gen(function* () {
        if (ctx.stopped || ctx.host?.generation !== generation) return;
        yield* logNative(ctx, request.method, request.params);
        if (request.method === "approval/request") {
          const approval = decodeApproval(request.params);
          if (Option.isSome(approval)) yield* openApproval(ctx, approval.value);
        } else if (request.method === "userInput/request") {
          const input = decodeUserInput(request.params);
          if (Option.isSome(input)) yield* openQuestion(ctx, input.value);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Muse server request handling failed", {
            method: request.method,
            cause,
          }),
        ),
      );

    // ── Hosts ────────────────────────────────────────────────────────────

    const mcpConfig = (ctx: SessionContext, granted: ReadonlyArray<string>) => {
      if (!granted.includes("sessionMcp")) return undefined;
      const headers = { Authorization: `Bearer ${ctx.mcpToken}` };
      // Optional: Muse fails every turn when a required server is unreachable.
      const server = (url: string) => ({
        transport: "streamableHttp",
        mode: "optional",
        url,
        headers,
      });
      return {
        mcpServers: {
          [BROWSER_MCP_SERVER_NAME]: server(mcpEndpointUrl(serverConfig.port)),
          ...(ctx.roomEndpoint
            ? { [ROOM_MCP_SERVER_NAME]: server(mcpRoomEndpointUrl(serverConfig.port)) }
            : {}),
          ...(ctx.agentPageAssetsDir !== undefined
            ? { [PAGES_MCP_SERVER_NAME]: server(mcpPagesEndpointUrl(serverConfig.port)) }
            : {}),
          ...(ctx.commandRequests
            ? { [COMMANDS_MCP_SERVER_NAME]: server(mcpCommandsEndpointUrl(serverConfig.port)) }
            : {}),
          ...(ctx.deviceTools
            ? { [DEVICE_MCP_SERVER_NAME]: server(mcpDeviceEndpointUrl(serverConfig.port)) }
            : {}),
          ...(ctx.computerTools
            ? { [COMPUTER_MCP_SERVER_NAME]: server(mcpComputerEndpointUrl(serverConfig.port)) }
            : {}),
        },
      };
    };

    const instructionsFor = (ctx: SessionContext) =>
      [
        buildPreviewPanelInstructions("muse"),
        ...(ctx.agentPageAssetsDir !== undefined
          ? [buildAgentPageInstructions({ assetsDir: ctx.agentPageAssetsDir })]
          : []),
        // Muse's own names for outside tools are not ours to guess; the bare name is unambiguous.
        ...(ctx.commandRequests ? [buildCommandRequestInstructions({ toolPrefix: "" })] : []),
        ...(ctx.deviceTools ? [buildDeviceInstructions("")] : []),
        ...(ctx.computerTools ? [buildComputerInstructions("")] : []),
        ...(ctx.scheduleTools ? [buildScheduleInstructions({ toolPrefix: "" })] : []),
        ...(ctx.roomEndpoint ? [buildGuideInstructions({ toolPrefix: "" })] : []),
        PROGRESS_NOTE_INSTRUCTIONS,
        FILE_LINK_INSTRUCTIONS,
        ...(ctx.managedWorktree ? [MANAGED_WORKTREE_INSTRUCTION] : []),
      ].join("\n\n");

    const accountEmailFromState = (
      account: typeof MuseAccountState.Type | undefined,
    ): string | undefined => {
      if (account?.state !== "accountLogin") return undefined;
      const trimmed = account.label?.trim();
      return trimmed && /^[^\s@]+@[^\s@]+$/u.test(trimmed) ? trimmed.toLowerCase() : undefined;
    };

    const readHostAccount = (
      host: MuseHost,
    ): Effect.Effect<typeof MuseAccountState.Type | undefined> =>
      host.initialize.experimentalApi
        ? host.request("account/read", {}).pipe(
            Effect.map((raw) => Option.getOrUndefined(decodeAccountState(raw))),
            Effect.orElseSucceed(() => undefined),
          )
        : Effect.succeed(undefined);

    /** Refuses an API-key credential unless the instance allows per-use billing, and returns the verified Meta account email if signed in. */
    const checkBilling = (host: MuseHost) =>
      Effect.gen(function* () {
        const account = yield* readHostAccount(host);
        if (!options.settings.allowApiKeyBilling) {
          const refusal = museBillingRefusal({
            allowApiKeyBilling: options.settings.allowApiKeyBilling,
            accountState: account?.state,
            instanceEnvironment: options.instanceEnvironment,
          });
          if (refusal) {
            return yield* new ProviderAdapterValidationError({
              provider: PROVIDER,
              operation: "startSession",
              issue: describeMuseBillingRefusal(refusal),
            });
          }
        }
        return accountEmailFromState(account);
      });

    /**
     * Starts a host for `ctx` and loads its conversation on it: resume, fork,
     * or a new one. The previous host must be gone (its lease released).
     *
     * When `binaryPath` is a bare command or absolute path, `muse serve` does
     * not depend on its spawn `cwd` (`session/start` takes `directory`), so
     * the pool key omits `directory` and allows cross-worktree adoption. A
     * relative binary path stays scoped to `directory`.
     */
    const museStandbyPoolKey = (input: {
      readonly directory: string | undefined;
      readonly runtimeMode: RuntimeMode;
      readonly plan: boolean;
      readonly contributorMode: boolean | undefined;
      readonly sandboxAvailable: boolean | undefined;
      readonly binaryPath: string;
      readonly hostArgs: ReadonlyArray<string>;
    }): string | undefined => {
      const relativeBinary = isRelativeMuseBinaryPath(input.binaryPath);
      if (relativeBinary && !input.directory) {
        return undefined;
      }
      return [
        relativeBinary ? input.directory! : "",
        input.runtimeMode,
        input.plan ? "plan" : "chat",
        String(input.contributorMode ?? ""),
        input.sandboxAvailable ? "1" : "0",
        input.binaryPath,
        JSON.stringify(input.hostArgs),
      ].join("\u0000");
    };

    const launchHost = (
      ctx: SessionContext,
      input: {
        readonly plan: boolean;
        readonly mode:
          | { readonly kind: "resume"; readonly sessionId: string }
          | {
              readonly kind: "fork";
              readonly sourceSessionId: string;
              readonly lastTurnId?: string;
            }
          | { readonly kind: "new"; readonly modelId?: string };
      },
    ) =>
      Effect.gen(function* () {
        let ownedScope: Scope.Closeable | undefined;
        let scopeTransferred = false;
        let installedState: HostState | undefined;
        return yield* Effect.gen(function* () {
          const contributorMode = yield* options.readContributorMode;
          const sandboxAvailable = options.sandboxAvailable();
          const binaryPath = options.binaryPath();
          const hostArgs = options.hostArgs ?? [];
          const profile = museHostProfile({
            purpose: input.plan ? "plan" : "chat",
            runtimeMode: ctx.runtimeMode,
            contributorMode,
            sandboxAvailable,
          });
          const poolKey = museStandbyPoolKey({
            directory: ctx.directory,
            runtimeMode: ctx.runtimeMode,
            plan: input.plan,
            contributorMode,
            sandboxAvailable,
            binaryPath,
            hostArgs,
          });
          const rawAdopted = yield* standbyHosts.take(ctx.threadId, "", poolKey, (scope) => {
            ownedScope = scope;
            poolWarmedByThreadId = undefined;
          });
          const adopted =
            rawAdopted !== undefined && !(yield* rawAdopted.value.host.hasExited)
              ? rawAdopted
              : rawAdopted !== undefined
                ? yield* Scope.close(rawAdopted.scope, Exit.void).pipe(
                    Effect.ignore,
                    Effect.tap(() =>
                      Effect.sync(() => {
                        ownedScope = undefined;
                      }),
                    ),
                    Effect.as(undefined),
                  )
                : undefined;
          const scope = adopted
            ? adopted.scope
            : yield* Effect.uninterruptible(
                Scope.make("sequential").pipe(
                  Effect.tap((created) =>
                    Effect.sync(() => {
                      ownedScope = created;
                    }),
                  ),
                ),
              );
          const generation = ctx.nextGeneration++;
          const host = adopted
            ? adopted.value.host
            : yield* (options.startHost ?? startMuseHost)({
                binaryPath,
                args: [...profile.args, ...hostArgs],
                environment: options.environment,
                cwd: ctx.directory,
                experimentalApi: true,
                requestedCapabilities: ["sessionMcp"],
              }).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.provideService(Scope.Scope, scope),
                Effect.mapError(
                  (error) =>
                    new ProviderAdapterProcessError({
                      provider: PROVIDER,
                      threadId: ctx.threadId,
                      detail: error.detail,
                      cause: error,
                    }),
                ),
              );
          // Pooled standbys are never tracked under the warming thread; track
          // ownership here once adopted (or spawned) by `ctx.threadId`.
          if (host.pid !== undefined) {
            yield* processes.track(ctx.threadId, {
              pid: host.pid,
              exited: Effect.asVoid(host.exited),
            });
          }
          const hostAccountEmail = yield* checkBilling(host);
          const config = mcpConfig(ctx, host.initialize.grantedCapabilities);
          const permission = profile.permissionProfile
            ? { permissionProfile: profile.permissionProfile }
            : {};
          ctx.nativeGoals = supportsMuse15(host.initialize.serverVersion);
          const load = (() => {
            switch (input.mode.kind) {
              case "resume": {
                const sessionId = input.mode.sessionId;
                // The previous host can take a moment to release the lease.
                return host
                  .command("session/resume", {
                    sessionId,
                    ...(ctx.nativeGoals ? { history: "snapshot" } : { excludeItems: true }),
                    ...permission,
                    ...(config ? { config } : {}),
                  })
                  .pipe(
                    Effect.retry({
                      while: (error) => error.kind === "sessionInUse",
                      schedule: Schedule.exponential(Duration.millis(50), 1.6).pipe(
                        Schedule.modifyDelay(({ duration }) =>
                          Effect.succeed(Duration.min(duration, Duration.millis(500))),
                        ),
                      ),
                      times: 28,
                    }),
                    Effect.timeoutOption(LEASE_RETRY_WINDOW),
                    Effect.flatMap(
                      Option.match({
                        onNone: () =>
                          Effect.fail(
                            new ProviderAdapterRequestError({
                              provider: PROVIDER,
                              method: "session/resume",
                              detail: "Another Muse Code process is still using this conversation.",
                              code: "sessionInUse",
                            }),
                          ),
                        onSome: Effect.succeed,
                      }),
                    ),
                    Effect.mapError((error) =>
                      error._tag === "MuseHostError"
                        ? requestError("session/resume")(error)
                        : error,
                    ),
                  );
              }
              case "fork":
                return host
                  .command("session/fork", {
                    sessionId: input.mode.sourceSessionId,
                    excludeItems: true,
                    ...(input.mode.lastTurnId
                      ? { cutPoint: { lastTurnId: input.mode.lastTurnId } }
                      : {}),
                  })
                  .pipe(Effect.mapError(requestError("session/fork")));
              case "new":
                return host
                  .command("session/start", {
                    workspaceRoot: ctx.workspaceRoot,
                    providerId: options.providerId ?? "meta",
                    approvalMode: profile.approvalMode,
                    ...permission,
                    ...(input.mode.modelId ? { modelId: input.mode.modelId } : {}),
                    ...(config ? { config } : {}),
                  })
                  .pipe(Effect.mapError(requestError("session/start")));
            }
          })();
          const loaded = yield* load;
          const result = decodeSessionResult(loaded);
          if (Option.isNone(result)) {
            return yield* new ProviderAdapterRequestError({
              provider: PROVIDER,
              method: input.mode.kind === "new" ? "session/start" : `session/${input.mode.kind}`,
              detail: "Muse Code answered with a session Threadlines could not read.",
            });
          }
          const session: MuseSessionResult = result.value;
          const noneReason = session.history?.noneReason;
          if (noneReason === "projectionUnavailable" || noneReason === "projectionReadLimit") {
            return yield* new ProviderAdapterRequestError({
              provider: PROVIDER,
              method: "session/resume",
              detail: "Muse Code could not load this conversation's progress.",
              code: "viewUnavailable",
            });
          }
          ctx.museSessionId = session.session.sessionId;
          // A resumed session keeps the approval mode it was saved with. A
          // fork is reopened as a resume right after (startSession).
          if (
            input.mode.kind === "resume" &&
            session.session.approvalMode?.mode !== profile.approvalMode
          ) {
            yield* host
              .command("session/setApprovalMode", {
                sessionId: ctx.museSessionId,
                mode: profile.approvalMode,
              })
              .pipe(Effect.mapError(requestError("session/setApprovalMode")));
          }
          const effectiveProfile = session.session.permissionState?.profileId;
          if (
            input.mode.kind !== "fork" &&
            profile.permissionProfile &&
            effectiveProfile &&
            effectiveProfile !== profile.permissionProfile
          ) {
            return yield* new ProviderAdapterRequestError({
              provider: PROVIDER,
              method: "session/resume",
              detail: `Muse Code kept the ${effectiveProfile} permission profile instead of ${profile.permissionProfile}.`,
            });
          }
          if (session.session.modelId) ctx.model = session.session.modelId;
          ctx.effort = input.mode.kind === "new" ? null : savedEffort(session);
          const state: HostState = {
            generation,
            host,
            scope,
            profile,
            contributorMode,
            plan: input.plan,
            accountEmail: hostAccountEmail,
            closing: false,
          };
          installedState = state;
          ctx.host = state;
          const restoredGoal = session.history?.snapshot?.state.goal;
          if (restoredGoal !== undefined && (restoredGoal || ctx.goal))
            yield* applyGoal(ctx, restoredGoal);
          yield* Stream.merge(
            host.notifications.pipe(
              Stream.map((n) => ({ kind: "notification" as const, value: n })),
            ),
            host.serverRequests.pipe(Stream.map((r) => ({ kind: "request" as const, value: r }))),
          ).pipe(
            Stream.runForEach((entry) =>
              entry.kind === "notification"
                ? handleNotification(ctx, generation, entry.value)
                : handleServerRequest(ctx, generation, entry.value),
            ),
            Effect.forkIn(scope),
          );
          yield* host.exited.pipe(
            Effect.flatMap((exit) =>
              onHostLost(ctx, state, describeMuseExit(exit, host.stderrTail())),
            ),
            Effect.forkIn(scope),
          );
          scopeTransferred = true;
          // Pending approvals and questions on resume come back as server
          // requests right after the response; nothing more to read here.
          return session;
        }).pipe(
          Effect.onExit((exit) => {
            if (scopeTransferred && Exit.isSuccess(exit)) {
              return Effect.void;
            }
            if (installedState !== undefined && ctx.host === installedState) {
              ctx.host = undefined;
            }
            return ownedScope !== undefined
              ? Scope.close(ownedScope, Exit.void).pipe(Effect.ignore)
              : Effect.void;
          }),
        );
      });

    /** Closes the thread's host on purpose and waits for the process to go. */
    const closeHost = (ctx: SessionContext) =>
      Effect.gen(function* () {
        const state = ctx.host;
        if (!state) return;
        state.closing = true;
        ctx.host = undefined;
        yield* Scope.close(state.scope, Exit.void);
      });

    /** Subagents, workflows or background commands still running on the host. */
    const hasBackgroundWork = (ctx: SessionContext) =>
      [...ctx.items.values()].some((state) => state.background);

    /** Whether the host can be replaced without cutting off work. */
    const canRecycle = (ctx: SessionContext) =>
      ctx.activeTurn === undefined &&
      ctx.queued.size === 0 &&
      ctx.approvals.size === 0 &&
      ctx.questions.size === 0 &&
      !hasBackgroundWork(ctx);

    /** Makes the host match what the next turn needs, replacing it between turns. */
    const ensureHost = (ctx: SessionContext, plan: boolean) =>
      Effect.gen(function* () {
        const current = ctx.host;
        const contributorMode = yield* options.readContributorMode;
        const wanted = museHostProfile({
          purpose: plan ? "plan" : "chat",
          runtimeMode: ctx.runtimeMode,
          contributorMode,
          sandboxAvailable: options.sandboxAvailable(),
        });
        if (
          current &&
          !current.closing &&
          current.plan === plan &&
          !museHostProfilesDiffer(current.profile, wanted)
        ) {
          // A login can switch a host from a subscription to a per-use key.
          if (!options.settings.allowApiKeyBilling)
            current.accountEmail = yield* checkBilling(current.host);
          return;
        }
        if (current && !canRecycle(ctx)) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "sendTurn",
            issue: BACKGROUND_WORK_REFUSAL,
          });
        }
        yield* closeHost(ctx);
        yield* launchHost(ctx, { plan, mode: { kind: "resume", sessionId: ctx.museSessionId } });
      });

    // ── Session lifecycle ────────────────────────────────────────────────

    /**
     * Ends a context: pending requests settle, a running turn ends, the host
     * goes, and the thread hears `session.exited`. `failure` is set when the
     * session ended on its own (the host died or Muse closed it).
     */
    const stopContext = (ctx: SessionContext, failure: string | undefined) =>
      Effect.gen(function* () {
        if (ctx.stopped) return;
        ctx.stopped = true;
        sessions.delete(ctx.threadId);
        yield* dropPendingRequests(ctx);
        const turn = ctx.activeTurn;
        if (turn) {
          ctx.activeTurn = undefined;
          yield* emit({
            type: "turn.completed",
            ...(yield* eventBase(ctx, turn.turnId)),
            payload: failure
              ? { state: "failed", errorMessage: failure }
              : { state: "interrupted", stopReason: "session-stopped" },
          });
          yield* Deferred.succeed(turn.done, undefined);
        }
        for (const compaction of Array.from(ctx.activeCompactions.values())) {
          yield* emit({
            type: "item.completed",
            ...(yield* eventBase(ctx, compaction.turnId)),
            itemId: compaction.itemId,
            payload: {
              itemType: "context_compaction",
              status: "failed",
              title: "Context compaction failed",
              detail: failure ?? "Session stopped during context compaction.",
              data: {
                trigger: compaction.trigger,
                error: failure ?? "Session stopped during context compaction.",
              },
            },
          });
        }
        ctx.activeCompactions.clear();
        for (const state of ctx.items.values()) {
          if (state.background) yield* endBackground(ctx, state, "interrupted");
        }
        if (ctx.host) ctx.host.closing = true;
        yield* Scope.close(ctx.scope, Exit.void);
        if (failure) {
          yield* emit({
            type: "runtime.error",
            ...(yield* eventBase(ctx, undefined)),
            payload: { message: failure, class: "provider_error" },
          });
        }
        yield* emit({
          type: "session.exited",
          ...(yield* eventBase(ctx, undefined)),
          payload: failure ? { exitKind: "error", reason: failure } : { exitKind: "graceful" },
        } as ProviderRuntimeEvent);
      });

    const startSession: MuseAdapterShape["startSession"] = (input) =>
      Effect.gen(function* () {
        if (input.provider !== undefined && input.provider !== PROVIDER) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: `Expected provider '${PROVIDER}' but received '${input.provider}'.`,
          });
        }
        // Muse loads the user's hooks, plugins and MCP servers in every host,
        // so a locked-down side answer cannot be promised.
        if (input.lockdown !== undefined) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: "Muse Code cannot answer on the side while another agent works.",
          });
        }
        if (!input.cwd?.trim()) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: "cwd is required and must be non-empty.",
          });
        }
        if (!options.settings.enabled) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: "Muse Code is turned off in Settings.",
          });
        }
        // A restart (an access change) replaces the host, which would kill
        // background work; it waits for that the way a switch between turns
        // does. A running turn ends as it would on any provider.
        const existing = sessions.get(input.threadId);
        if (existing) {
          yield* existing.lifecycle.withPermit(
            Effect.gen(function* () {
              if (hasBackgroundWork(existing)) {
                return yield* new ProviderAdapterValidationError({
                  provider: PROVIDER,
                  operation: "startSession",
                  issue: BACKGROUND_WORK_REFUSAL,
                });
              }
              yield* stopContext(existing, undefined);
            }),
          );
        }

        // Muse rejects symlinked workspace roots (macOS /tmp) and reports
        // canonical paths in approvals.
        const directory = yield* fileSystem.realPath(input.cwd.trim()).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapterValidationError({
                provider: PROVIDER,
                operation: "startSession",
                issue: `Working directory not found: ${input.cwd}`,
                cause,
              }),
          ),
        );
        const scope = yield* Scope.make("sequential");
        return yield* Effect.gen(function* () {
          const roomTools = input.roomTools === true;
          const roomGrant = roomEndpointGrant(input, undefined);
          const commandRequests = input.commandRequests === true;
          const deviceTools = input.deviceTools === true;
          const computerTools = input.computerTools === true;
          const [agentPageAssetsDir, managedWorktree] = yield* Effect.all(
            [
              input.agentPages === true
                ? ensurePageAssetsDir(parseSessionKey(input.threadId).threadId).pipe(
                    Effect.map((dir): string | undefined => dir),
                    Effect.orElseSucceed(() => undefined),
                  )
                : Effect.succeed<string | undefined>(undefined),
              isLinkedWorktreeCheckout(directory).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
              ),
            ],
            { concurrency: 2 },
          );
          const credential = yield* mcpSessionRegistry.credentialFor({
            sessionKey: input.threadId,
            browser: true,
            room: roomGrant.attach,
            pages: agentPageAssetsDir !== undefined,
            commands: commandRequests,
            device: deviceTools,
            computer: computerTools,
            scheduledRun: input.scheduledRunTools === true,
            guideOnly: roomGrant.guideOnly,
          });
          yield* Scope.addFinalizer(
            scope,
            mcpSessionRegistry.revoke(input.threadId, credential.generation),
          );
          const boundSelection =
            input.modelSelection?.instanceId === boundInstanceId ? input.modelSelection : undefined;
          const now = yield* nowIso;
          const ctx: SessionContext = {
            threadId: input.threadId,
            session: {
              provider: PROVIDER,
              providerInstanceId: boundInstanceId,
              status: "ready",
              runtimeMode: input.runtimeMode,
              cwd: directory,
              ...(boundSelection ? { model: boundSelection.model } : {}),
              threadId: input.threadId,
              ...(roomTools ? { roomTools: true } : {}),
              createdAt: now,
              updatedAt: now,
            },
            directory,
            workspaceRoot: museWorkspaceRoot(directory),
            scope,
            runtimeMode: input.runtimeMode,
            roomEndpoint: roomGrant.attach,
            scheduleTools: roomTools && input.scheduleTools === true,
            agentPageAssetsDir,
            commandRequests,
            deviceTools,
            computerTools,
            managedWorktree,
            mcpToken: credential.token,
            museSessionId: "",
            projectInstructions: input.projectInstructions,
            goal: null,
            nativeGoals: false,
            host: undefined,
            nextGeneration: 1,
            model: boundSelection?.model,
            effort: null,
            pendingSeed: undefined,
            instructionsPending: true,
            projectBrief: { text: undefined, hash: undefined },
            projectBriefHash: undefined,
            activeTurn: undefined,
            suggestionsAllowed: input.promptSuggestions !== false,
            queued: new Set(),
            joined: new Map(),
            items: new Map(),
            completedItemRevisions: new Map(),
            approvals: new Map(),
            approvalIds: new Map(),
            questions: new Map(),
            questionIds: new Map(),
            storedPatches: new Map(),
            stoppedWork: new Set(),
            turns: [],
            startedTurnIds: new Set(),
            activeCompactions: new Map(),
            recordedTokenUsageCursors: new Set(),
            recordedItemUsage: new Map(),
            lifecycle: yield* Semaphore.make(1),
            stopped: false,
          };
          // Hosts live inside the context's scope: closing it ends them all.
          yield* Scope.addFinalizer(scope, closeHost(ctx));

          // Boot directly in the requested interaction mode so Plan turns do not
          // start a chat host only to tear it down and launch a plan host.
          const plan = input.interactionMode === "plan";
          const resumeId = parseMuseResumeCursor(input.resumeCursor)?.sessionId;
          let resumed = false;
          if (resumeId) {
            resumed = yield* launchHost(ctx, {
              plan,
              mode: { kind: "resume", sessionId: resumeId },
            }).pipe(
              Effect.as(true),
              // A conversation Muse no longer has starts fresh, with the
              // thread's history, unless the caller needs that exact one.
              Effect.catchIf(
                (error) =>
                  input.resumePolicy !== "required" &&
                  error._tag === "ProviderAdapterRequestError" &&
                  (error.code === "sessionNotFound" ||
                    error.code === "notFound" ||
                    error.code === "viewUnavailable"),
                () =>
                  closeHost(ctx).pipe(
                    Effect.andThen(
                      Effect.sync(() => {
                        ctx.session = { ...ctx.session, resumeFailed: true };
                      }),
                    ),
                    Effect.as(false),
                  ),
              ),
            );
          }
          if (!resumed && input.forkFrom) {
            if (input.forkFrom.beforeTurnId) {
              return yield* new ProviderAdapterValidationError({
                provider: PROVIDER,
                operation: "startSession",
                issue: "Muse Code can only fork a conversation after a whole turn.",
              });
            }
            yield* launchHost(ctx, {
              plan,
              mode: {
                kind: "fork",
                sourceSessionId: input.forkFrom.providerThreadId,
                ...(input.forkFrom.lastTurnId ? { lastTurnId: input.forkFrom.lastTurnId } : {}),
              },
            }).pipe(
              Effect.mapError(
                (error) =>
                  new ProviderAdapterValidationError({
                    provider: PROVIDER,
                    operation: "startSession",
                    issue: `Muse Code could not fork the conversation there: ${error.message}`,
                  }),
              ),
            );
            // session/fork takes no config or permission profile, so the
            // copy has neither Threadlines' tools nor this access level yet:
            // reopen it the way a resume does.
            yield* closeHost(ctx);
            yield* launchHost(ctx, {
              plan,
              mode: { kind: "resume", sessionId: ctx.museSessionId },
            });
            resumed = true;
          }
          if (!resumed) {
            yield* launchHost(ctx, {
              plan,
              mode: { kind: "new", ...(boundSelection ? { modelId: boundSelection.model } : {}) },
            });
            if (input.contextSeed !== undefined) {
              ctx.pendingSeed = renderThreadContextSeed(input.contextSeed);
            }
          } else {
            // A rewind can remove the turn that carried the instructions.
            ctx.instructionsPending =
              ctx.museSessionId === resumeId &&
              isRecord(input.resumeCursor) &&
              input.resumeCursor.instructionsPending === true;
          }
          // The brief is sent again whenever it changed, resumed or not: a
          // fork's copy is taken not to hold this thread's.
          // Only the thread's own conversation, reopened from its cursor, holds
          // the brief the cursor names; a fork's copy is taken not to.
          ctx.projectBriefHash =
            resumed && ctx.museSessionId === resumeId
              ? readProjectBriefHash(input.resumeCursor)
              : undefined;
          ctx.projectBrief = projectBriefPreface({
            projectInstructions: input.projectInstructions,
            sentHash: ctx.projectBriefHash,
          });
          ctx.session = {
            ...ctx.session,
            resumeCursor: museResumeCursor(ctx),
            providerThreadId: ctx.museSessionId,
            ...(ctx.model ? { model: ctx.model } : {}),
          };
          sessions.set(input.threadId, ctx);
          yield* emit({
            type: "session.started",
            ...(yield* eventBase(ctx, undefined)),
            payload: {},
          });
          yield* emit({
            type: "session.state.changed",
            ...(yield* eventBase(ctx, undefined)),
            payload: { state: "ready", reason: "Muse Code session ready" },
          });
          yield* emit({
            type: "thread.started",
            ...(yield* eventBase(ctx, undefined)),
            payload: { providerThreadId: ctx.museSessionId },
          });
          return ctx.session;
        }).pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
      });

    /** Text, images and staged files as Muse turn input parts. */
    const inputParts = (
      method: "turn/start" | "turn/steer",
      input: {
        readonly input?: string | undefined;
        readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
      },
    ) =>
      Effect.gen(function* () {
        const parts: Array<Record<string, unknown>> = [];
        const notes: Array<string> = [];
        type ResolvedMuseAttachment =
          | { readonly kind: "note"; readonly note: string }
          | { readonly kind: "part"; readonly part: Record<string, unknown> };
        const resolved = yield* Effect.forEach(
          input.attachments ?? [],
          (attachment): Effect.Effect<ResolvedMuseAttachment, ProviderAdapterRequestError> => {
            const path = resolveAttachmentPath({
              attachmentsDir: serverConfig.attachmentsDir,
              attachment,
            });
            if (!path) {
              return Effect.fail(
                new ProviderAdapterRequestError({
                  provider: PROVIDER,
                  method,
                  detail: `Invalid attachment id '${attachment.id}'.`,
                }),
              );
            }
            if (attachment.type === "file") {
              return Effect.succeed({
                kind: "note" as const,
                note: buildFileAttachmentNote(attachment, path),
              });
            }
            return fileSystem.readFile(path).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapterRequestError({
                    provider: PROVIDER,
                    method,
                    detail: `Failed to read attachment file: ${cause.message}.`,
                    cause,
                  }),
              ),
              Effect.map((bytes) => ({
                kind: "part" as const,
                part: {
                  type: "image",
                  base64Data: Buffer.from(bytes).toString("base64"),
                  mediaType: attachment.mimeType,
                } as Record<string, unknown>,
              })),
            );
          },
          { concurrency: 4 },
        );
        for (const item of resolved) {
          if (item.kind === "note") notes.push(item.note);
          else parts.push(item.part);
        }
        const text = [input.input?.trim() ?? "", ...notes].filter(Boolean).join("\n\n");
        return { text, parts };
      });

    const reasoningEffortFor = (
      selection: { readonly model: string; readonly options?: unknown } | undefined,
    ) => {
      if (!selection) return undefined;
      const effort = getModelSelectionStringOptionValue(selection as never, "reasoningEffort");
      if (!effort) return undefined;
      const model = options.models().find((entry) => entry.slug === selection.model);
      const descriptor = model?.capabilities?.optionDescriptors?.find(
        (option) => option.id === "reasoningEffort",
      );
      if (!descriptor || descriptor.type !== "select") return effort;
      return descriptor.options.some((option) => option.id === effort) ? effort : undefined;
    };

    /** Set the effort of the turns Muse starts itself. A message carries its own. */
    const setSessionEffort = (ctx: SessionContext, picked: string | undefined) =>
      Effect.gen(function* () {
        const effort = picked ?? null;
        if (effort === ctx.effort) return;
        const method = "session/setReasoningEffort";
        const state = yield* requireHost(ctx, method);
        // Not known until Muse answers: a change that timed out can still land.
        ctx.effort = undefined;
        yield* state.host
          .command(method, { sessionId: ctx.museSessionId, reasoningEffort: effort })
          .pipe(
            Effect.andThen(
              Effect.sync(() => {
                ctx.effort = effort;
              }),
            ),
            // A Muse Code without it still runs the goal, on its default effort.
            Effect.catchIf(museMethodUnavailable, (cause) =>
              Effect.logWarning("muse cannot set the effort for a goal", {
                threadId: ctx.threadId,
                cause,
              }),
            ),
            Effect.mapError(requestError(method)),
          );
      });

    const sendTurn: MuseAdapterShape["sendTurn"] = (input) =>
      Effect.flatMap(requireSession(input.threadId), (ctx) =>
        ctx.lifecycle.withPermit(
          Effect.gen(function* () {
            // One turn at a time: a send while Muse works on its own turn
            // starts once that turn ends.
            if (ctx.activeTurn) yield* Deferred.await(ctx.activeTurn.done);
            if (ctx.stopped) {
              return yield* new ProviderAdapterSessionNotFoundError({
                provider: PROVIDER,
                threadId: input.threadId,
              });
            }
            const plan = input.interactionMode === "plan";
            yield* ensureHost(ctx, plan);
            // The user is talking again: earlier stops no longer gate wakes.
            ctx.stoppedWork.clear();
            yield* releaseCommands(ctx, "left-running");
            const content = yield* inputParts("turn/start", input);
            if (!content.text && content.parts.length === 0) {
              return yield* new ProviderAdapterValidationError({
                provider: PROVIDER,
                operation: "sendTurn",
                issue: `Turn for ${input.threadId} requires text or attachments.`,
              });
            }
            const selection =
              input.modelSelection?.instanceId === boundInstanceId
                ? input.modelSelection
                : undefined;
            if (selection && selection.model !== ctx.model) {
              yield* sessionCommand(ctx, "session/setModel", {
                model: { modelId: selection.model, providerId: options.providerId ?? "meta" },
              });
              ctx.model = selection.model;
              ctx.session = { ...ctx.session, model: selection.model };
            }
            const effort = reasoningEffortFor(selection);
            // A goal goes on with the message's effort, as it does with its
            // model. The message has its own, so it goes out either way.
            if (selection && (ctx.goal || ctx.effort)) {
              yield* setSessionEffort(ctx, effort).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("muse did not take the effort for its goal", {
                    threadId: ctx.threadId,
                    cause,
                  }),
                ),
              );
            }
            const host = yield* requireHost(ctx, "turn/start");
            const turnId = TurnId.make(host.host.mintCommandId());
            // The device note is a part of its own, so Muse shows only the
            // user's words as theirs (displayText).
            const projectBrief = ctx.projectBrief;
            const preface = [
              ...(ctx.instructionsPending ? [instructionsFor(ctx)] : []),
              ...(projectBrief.text !== undefined ? [projectBrief.text] : []),
              ...(plan ? [MUSE_PLAN_MODE_INSTRUCTION] : []),
              ...(input.deviceNote !== undefined ? [input.deviceNote] : []),
            ];
            const userText = ctx.pendingSeed
              ? withContextSeedPreamble(ctx.pendingSeed, content.text)
              : content.text;
            const turn = yield* beginTurn(ctx, {
              turnId,
              origin: "user",
              plan,
              suggestionReady:
                ctx.suggestionsAllowed && input.suggestNextMessage && !plan
                  ? (input.suggestionReady ?? Effect.succeed(true))
                  : undefined,
            });
            const sent = yield* sessionCommand(
              ctx,
              "turn/start",
              {
                input: [
                  ...preface.map((text) => ({ type: "text", text })),
                  ...(userText ? [{ type: "text", text: userText }] : []),
                  ...content.parts,
                ],
                displayText: content.text || "Image attachment",
                workspaceRoots: [ctx.workspaceRoot],
                ifBusy: "queue",
                ...(effort ? { reasoningEffort: effort } : {}),
              },
              { commandId: turnId },
            ).pipe(Effect.exit);
            if (Exit.isFailure(sent)) {
              yield* finishTurn(ctx, turn, {
                kind: "failed",
                message: `Muse Code did not accept the message: ${Cause.squash(sent.cause) instanceof Error ? (Cause.squash(sent.cause) as Error).message : String(Cause.squash(sent.cause))}`,
              });
            } else {
              const ack = decodeTurnStartResult(sent.value);
              if (Option.isSome(ack) && ack.value.disposition === "queued") ctx.queued.add(turnId);
              ctx.instructionsPending = false;
              ctx.pendingSeed = undefined;
              if (projectBrief.text !== undefined) {
                ctx.projectBrief = { text: undefined, hash: projectBrief.hash };
                ctx.projectBriefHash = projectBrief.hash;
              }
              ctx.session = { ...ctx.session, resumeCursor: museResumeCursor(ctx) };
            }
            return { threadId: input.threadId, turnId, resumeCursor: ctx.session.resumeCursor };
          }),
        ),
      );

    const steerTurn: NonNullable<MuseAdapterShape["steerTurn"]> = (input) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(input.threadId);
        const turn = ctx.activeTurn;
        // Steering a turn whose visible work is done reaches only its background
        // checks, and the agent never answers: the message waits for the next turn.
        const steerable = Effect.suspend(() =>
          !turn || ctx.activeTurn !== turn || turn.turnId !== input.expectedTurnId
            ? Effect.fail(steerRejectedError(PROVIDER, "Muse Code", "no-active-turn"))
            : turn.stopRequested || turn.foregroundDone
              ? Effect.fail(steerRejectedError(PROVIDER, "Muse Code", "turn-finishing"))
              : Effect.succeed(turn),
        );
        yield* steerable;
        const content = yield* inputParts("turn/steer", input);
        // Reading attachments can outlast the turn's visible work.
        const live = yield* steerable;
        const result = yield* sessionCommand(ctx, "turn/steer", {
          expectedTurnId: live.turnId,
          input: [
            // A part of its own, like a turn's (sendTurn).
            ...(input.deviceNote !== undefined ? [{ type: "text", text: input.deviceNote }] : []),
            ...(content.text ? [{ type: "text", text: content.text }] : []),
            ...content.parts,
          ],
        });
        const ack = decodeTurnStartResult(result);
        if (Option.isSome(ack) && ack.value.turnId !== live.turnId) {
          return yield* new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "turn/steer",
            detail: "Muse Code added the message to a different turn.",
          });
        }
        return {
          threadId: input.threadId,
          turnId: live.turnId,
          resumeCursor: ctx.session.resumeCursor,
        };
      });

    /**
     * Stop means everything stops: queued input is withdrawn, subagents,
     * workflows and background commands are stopped, and their reports do not
     * wake the agent. If Muse has not ended the turn within the grace period,
     * the host is recycled and the turn ends interrupted.
     */
    const interruptTurn: MuseAdapterShape["interruptTurn"] = (threadId, turnId) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        if (turnId === undefined || ctx.suggestionTurnId === turnId)
          ctx.suggestionTurnId = undefined;
        const turn = ctx.activeTurn;
        // A stop that arrives late, for a turn that already ended, must not stop the next one.
        if (turnId !== undefined && turn?.turnId !== turnId) return;
        if (turn) turn.stopRequested = true;
        for (const queuedTurn of Array.from(ctx.queued)) {
          yield* sessionCommand(ctx, "turn/unqueue", { turnId: queuedTurn }).pipe(Effect.ignore);
        }
        for (const state of ctx.items.values()) {
          if (state.completed || state.item.status !== "inProgress") continue;
          if (state.item.kind === "subagent" && state.item.subagentId) {
            ctx.stoppedWork.add(state.item.itemId);
            yield* sessionCommand(ctx, "subagent/stop", { subagentId: state.item.subagentId }).pipe(
              Effect.ignore,
            );
          } else if (state.item.kind === "workflow" && state.item.workflowRunId) {
            ctx.stoppedWork.add(state.item.itemId);
            yield* sessionCommand(ctx, "workflow/cancel", {
              workflowRunId: state.item.workflowRunId,
            }).pipe(Effect.ignore);
          } else if (state.background) {
            ctx.stoppedWork.add(state.item.itemId);
          }
        }
        yield* sessionCommand(ctx, "task/stopAll", {}).pipe(Effect.ignore);
        for (const joinedTurn of Array.from(ctx.joined.keys())) {
          yield* sessionCommand(ctx, "turn/interrupt", { turnId: joinedTurn }).pipe(Effect.ignore);
        }
        yield* dropPendingRequests(ctx);
        if (!turn) return;
        yield* sessionCommand(ctx, "turn/interrupt", { turnId: turn.turnId }).pipe(Effect.ignore);
        const settled = yield* Deferred.await(turn.done).pipe(
          Effect.timeoutOption(STOP_SETTLE_TIMEOUT),
        );
        if (Option.isSome(settled) || ctx.activeTurn !== turn) return;
        yield* emit({
          type: "runtime.warning",
          ...(yield* eventBase(ctx, turn.turnId)),
          payload: { message: "Muse Code did not stop in time; restarting it." },
        } as ProviderRuntimeEvent);
        // The host goes before the turn ends. A send waiting for this turn
        // holds the lifecycle permit, so taking it here would wait forever,
        // and closing after the turn ends would close the host the next turn
        // starts on. Nothing uses the host while the turn is active (that
        // send waits first), and closeHost detaches it at once.
        yield* closeHost(ctx);
        // Subagents, workflows and background commands went with the host
        // (the turn's own become background work as it ends).
        const lost = [...ctx.items.values()].filter((state) => !state.completed);
        yield* finishTurn(ctx, turn, { kind: "interrupted", reason: "user" });
        for (const state of lost) yield* endBackground(ctx, state, "interrupted");
      });

    const respondToRequest: MuseAdapterShape["respondToRequest"] = (
      threadId,
      requestId,
      decision,
    ) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        const pending = ctx.approvals.get(requestId);
        if (!pending) {
          return yield* new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "approval/decide",
            detail: `Unknown pending approval request: ${requestId}`,
          });
        }
        const choice = museChoicesByDecision(pending.approval.availableChoices).get(decision);
        if (!choice) {
          if (decision === "cancel") {
            yield* interruptTurn(threadId);
            return;
          }
          return yield* new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "approval/decide",
            detail: "Muse Code did not offer that answer for this request.",
          });
        }
        // Recorded first: Muse can settle the approval before it acknowledges.
        pending.decided = decision;
        const result = yield* decideApproval(ctx, pending.approval, choice).pipe(
          Effect.tapError(() => Effect.sync(() => (pending.decided = undefined))),
        );
        // A multi-stage approval stays open for its next stage (it arrives as an update).
        if (result.terminal !== false) yield* resolveApproval(ctx, requestId, decision);
      });

    const respondToUserInput: MuseAdapterShape["respondToUserInput"] = (
      threadId,
      requestId,
      answers,
    ) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        const pending = ctx.questions.get(requestId);
        if (!pending) {
          return yield* new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "userInput/answer",
            detail: `Unknown pending user-input request: ${requestId}`,
          });
        }
        const entries = pending.input.questions.map((question) => {
          const raw = answers[question.id];
          const values = (Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw])
            .map((value) => String(value).trim())
            .filter(Boolean);
          const labels = new Set(question.options.map((option) => option.label.trim()));
          const selected = values.filter((value) => labels.has(value));
          const freeText = values
            .filter((value) => !labels.has(value))
            .join("\n")
            .slice(0, ANSWER_TEXT_MAX);
          return { question, selected, freeText };
        });
        const answered = entries.some((entry) => entry.selected.length > 0 || entry.freeText);
        if (!answered) {
          yield* sessionCommand(ctx, "userInput/cancel", {
            userInputId: pending.input.userInputId,
            reason: "The user dismissed the question without answering.",
          });
        } else {
          yield* sessionCommand(ctx, "userInput/answer", {
            userInputId: pending.input.userInputId,
            answers: entries.map(({ question, selected, freeText }) => {
              const multiple = question.selection.mode === "multiple";
              if (selected.length === 0)
                return { questionId: question.id, freeText: freeText || "(no answer)" };
              return {
                questionId: question.id,
                ...(multiple ? { selectedLabels: selected } : { selectedLabel: selected[0] }),
                ...(freeText ? { note: freeText } : {}),
              };
            }),
          });
        }
        yield* resolveQuestion(ctx, requestId, answers);
      });

    const compactContext: NonNullable<MuseAdapterShape["compactContext"]> = (threadId) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        const markedRunning = !ctx.activeTurn && !ctx.stopped && ctx.session.status !== "closed";
        if (markedRunning) {
          ctx.session = { ...ctx.session, status: "running", updatedAt: yield* nowIso };
        }
        const raw = yield* sessionCommand(ctx, "session/compact", {}).pipe(
          Effect.tapError(() =>
            Effect.gen(function* () {
              if (
                markedRunning &&
                !ctx.activeTurn &&
                ctx.activeCompactions.size === 0 &&
                !ctx.stopped &&
                ctx.session.status === "running"
              ) {
                ctx.session = { ...ctx.session, status: "ready", updatedAt: yield* nowIso };
              }
            }),
          ),
        );
        const result = decodeCompactResult(raw);
        if (Option.isSome(result) && result.value.status === "noop") {
          yield* emit({
            type: "runtime.warning",
            ...(yield* eventBase(ctx, ctx.activeTurn?.turnId)),
            payload: { message: "Muse Code had nothing to compact yet." },
          } as ProviderRuntimeEvent);
          if (!ctx.activeTurn && ctx.activeCompactions.size === 0 && !ctx.stopped) {
            if (ctx.session.status === "running") {
              ctx.session = { ...ctx.session, status: "ready", updatedAt: yield* nowIso };
            }
            yield* emit({
              type: "session.state.changed",
              ...(yield* eventBase(ctx, undefined)),
              payload: { state: "ready", reason: "status:compact_noop" },
            });
          }
        }
      });

    // Goal replies only acknowledge admission. The change may arrive before the reply.
    const changeGoal = (ctx: SessionContext, method: string, objective?: string) =>
      Effect.gen(function* () {
        const state = yield* requireHost(ctx, method);
        const changed = yield* Deferred.make<void>();
        ctx.goalChanged = (goal) => {
          const matches =
            method === "goal/clear"
              ? goal === null
              : method === "goal/pause"
                ? goal?.status === "paused"
                : method === "goal/resume"
                  ? goal !== null && goal.status !== "paused"
                  : goal?.objective === objective;
          return matches ? Deferred.succeed(changed, undefined).pipe(Effect.asVoid) : Effect.void;
        };
        const failed = (detail: string) =>
          new ProviderAdapterRequestError({ provider: PROVIDER, method, detail });
        return yield* Effect.gen(function* () {
          const ack = yield* state.host
            .command(method, { sessionId: ctx.museSessionId, ...(objective ? { objective } : {}) })
            .pipe(
              Effect.tapError((error) =>
                Effect.sync(() => {
                  if (museMethodUnavailable(error)) ctx.nativeGoals = false;
                }),
              ),
              Effect.mapError((error) =>
                museMethodUnavailable(error) && method === "goal/set"
                  ? new ProviderAdapterRequestError({
                      provider: PROVIDER,
                      method,
                      code: "nativeGoalUnavailable",
                      detail: error.detail,
                    })
                  : requestError(method)(error),
              ),
            );
          if (ack.status !== "accepted")
            return yield* failed("Muse Code did not accept the goal change.");
          const result = yield* Deferred.await(changed).pipe(
            Effect.timeoutOption(Duration.seconds(10)),
          );
          if (Option.isNone(result))
            return yield* failed("Muse Code did not confirm the goal change.");
          return ctx.goal;
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              ctx.goalChanged = undefined;
            }),
          ),
        );
      });

    const setThreadGoal: NonNullable<MuseAdapterShape["setThreadGoal"]> = (input) =>
      Effect.flatMap(requireSession(input.threadId), (ctx) =>
        ctx.lifecycle.withPermit(
          Effect.gen(function* () {
            const objective = input.objective?.trim();
            const invalid = (issue: string) =>
              new ProviderAdapterValidationError({
                provider: PROVIDER,
                operation: "setThreadGoal",
                issue,
              });
            if (input.tokenBudget != null)
              return yield* invalid("Muse Code goals do not support a token budget.");
            if (input.objective !== undefined && !objective)
              return yield* invalid("Enter a goal objective.");
            if (!objective && !ctx.goal) return yield* invalid("No Muse Code goal to update.");
            if (
              input.status !== undefined &&
              input.status !== "active" &&
              input.status !== "paused"
            )
              return yield* invalid("Muse Code can only pause or resume a goal.");
            if (objective || input.status === "active") {
              yield* ensureHost(ctx, ctx.host?.plan ?? false);
              ctx.stoppedWork.clear();
              const selection =
                input.modelSelection?.instanceId === boundInstanceId
                  ? input.modelSelection
                  : undefined;
              if (selection && selection.model !== ctx.model) {
                yield* sessionCommand(ctx, "session/setModel", {
                  model: { modelId: selection.model, providerId: options.providerId ?? "meta" },
                });
                ctx.model = selection.model;
                ctx.session = { ...ctx.session, model: selection.model };
              }
              if (selection && ctx.nativeGoals) {
                yield* setSessionEffort(ctx, reasoningEffortFor(selection));
              }
            }
            if (objective && objective !== ctx.goal?.objective)
              yield* changeGoal(ctx, ctx.goal ? "goal/edit" : "goal/set", objective);
            if (input.status === "paused" && ctx.goal?.status !== "paused")
              yield* changeGoal(ctx, "goal/pause");
            if (input.status === "active" && ctx.goal?.status === "paused")
              yield* changeGoal(ctx, "goal/resume");
            if (!ctx.goal) return yield* invalid("Muse Code cleared the goal.");
            return ctx.goal;
          }),
        ),
      );

    const clearThreadGoal: NonNullable<MuseAdapterShape["clearThreadGoal"]> = (threadId) =>
      Effect.flatMap(requireSession(threadId), (ctx) =>
        ctx.lifecycle.withPermit(
          Effect.suspend(() =>
            ctx.goal ? Effect.asVoid(changeGoal(ctx, "goal/clear")) : Effect.void,
          ),
        ),
      );

    const rollbackThread: MuseAdapterShape["rollbackThread"] = (threadId, numTurns) =>
      Effect.gen(function* () {
        if (!Number.isInteger(numTurns) || numTurns < 1) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "rollbackThread",
            issue: "numTurns must be an integer >= 1.",
          });
        }

        // Checkpoint revert already restored the files. Report what Muse still
        // remembers so the revert can finish even if the host exited.
        const ctx = sessions.get(threadId);
        const snapshot = (conversationRolledBack: boolean) => ({
          threadId,
          conversationRolledBack,
          turns: ctx?.turns.map((turn) => ({ id: turn.id, items: [] })) ?? [],
        });
        if (!ctx) return snapshot(false);
        return yield* ctx.lifecycle.withPermit(
          Effect.gen(function* () {
            const state = ctx.host;
            if (!state || state.closing || ctx.stopped || !canRecycle(ctx)) return snapshot(false);
            const { host, profile } = state;
            const config = mcpConfig(ctx, host.initialize.grantedCapabilities);
            const child = yield* rewindMuse(host, ctx.museSessionId, numTurns, ctx.turns, {
              ...(profile.permissionProfile
                ? { permissionProfile: profile.permissionProfile }
                : {}),
              ...(config ? { config } : {}),
            }).pipe(Effect.orElseSucceed(() => undefined));
            if (child) {
              if (ctx.host !== state || ctx.stopped) return snapshot(false);
              if (
                profile.permissionProfile &&
                child.session.permissionState?.profileId &&
                child.session.permissionState.profileId !== profile.permissionProfile
              ) {
                // A child with different permissions must not serve the next turn.
                yield* closeHost(ctx);
                return snapshot(false);
              }
              if (child.session.approvalMode?.mode !== profile.approvalMode) {
                const changed = yield* host
                  .command("session/setApprovalMode", {
                    sessionId: child.session.sessionId,
                    mode: profile.approvalMode,
                  })
                  .pipe(Effect.result);
                if (ctx.host !== state || ctx.stopped) return snapshot(false);
                if (changed._tag === "Failure") {
                  yield* closeHost(ctx);
                  return snapshot(false);
                }
              }
              ctx.museSessionId = child.session.sessionId;
              ctx.model = child.session.modelId ?? undefined;
              ctx.effort = savedEffort(child);
              ctx.instructionsPending = true;
              ctx.projectBriefHash = undefined;
              ctx.projectBrief = projectBriefPreface({
                projectInstructions: ctx.projectInstructions,
                sentHash: undefined,
              });
              ctx.items.clear();
              ctx.completedItemRevisions.clear();
              ctx.startedTurnIds.clear();
              ctx.storedPatches.clear();
              ctx.stoppedWork.clear();
              ctx.queued.clear();
              ctx.joined.clear();
              ctx.approvals.clear();
              ctx.approvalIds.clear();
              ctx.questions.clear();
              ctx.questionIds.clear();
              ctx.session = {
                ...ctx.session,
                providerThreadId: ctx.museSessionId,
                resumeCursor: museResumeCursor(ctx),
                updatedAt: yield* nowIso,
                ...(ctx.model ? { model: ctx.model } : {}),
              };
              const goal = child.history?.snapshot?.state.goal;
              if (goal || ctx.goal) yield* applyGoal(ctx, goal ?? null);
              ctx.suggestionTurnId = undefined;
              ctx.turns.splice(Math.max(0, ctx.turns.length - numTurns));
            }
            return snapshot(!!child);
          }),
        );
      });

    /** A subagent's conversation, when Muse can read its session; else its brief and result. */
    const readSubagentTranscript: NonNullable<MuseAdapterShape["readSubagentTranscript"]> = (
      threadId,
      input,
    ) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        const state = [...ctx.items.values()].find(
          (entry) =>
            entry.item.kind === "subagent" &&
            (entry.item.childSessionId === input.agentId ||
              entry.item.subagentId === input.agentId ||
              entry.item.itemId === input.agentId),
        );
        if (!state) {
          return yield* new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "readSubagentTranscript",
            detail: `Agent ${input.agentId} does not belong to this thread.`,
          });
        }
        const entries: Array<ProviderSubagentTranscriptEntry> = [];
        const childSessionId = state.item.childSessionId;
        const read = childSessionId
          ? yield* Effect.flatMap(requireHost(ctx, "session/read"), (host) =>
              host.host.request("session/read", { sessionId: childSessionId, excludeItems: false }),
            ).pipe(
              Effect.map(decodeSessionResult),
              Effect.orElseSucceed(() => Option.none()),
            )
          : Option.none<MuseSessionResult>();
        const items = Option.isSome(read) ? (read.value.history?.items ?? []) : [];
        for (const item of items) {
          if (item.kind === "userMessage" && item.text) {
            entries.push({ id: item.itemId, role: "user", text: item.text, toolUses: [] });
          } else if (item.kind === "agentMessage" && item.text) {
            entries.push({ id: item.itemId, role: "assistant", text: item.text, toolUses: [] });
          } else if (item.kind === "reasoning" && item.summary?.length) {
            entries.push({ role: "thinking", text: item.summary.join("\n\n"), toolUses: [] });
          } else if (item.kind === "toolCall") {
            const identity = identifyMuseTool(item);
            entries.push({
              id: item.itemId,
              role: "assistant",
              text: "",
              toolUses: [
                {
                  name: item.tool ?? identity.title,
                  summary: museToolDetail(item, identity) ?? identity.title,
                },
              ],
              ...(item.visibleOutput ? { outputPreview: item.visibleOutput.slice(0, 2_000) } : {}),
              ...(museItemFailed(item) ? { outputIsError: true } : {}),
            });
          }
        }
        if (entries.length === 0) {
          if (state.item.objective) {
            entries.push({ role: "user", text: state.item.objective, toolUses: [] });
          }
          const result = state.item.result?.text ?? state.item.result?.summary;
          if (result) entries.push({ role: "assistant", text: result, toolUses: [] });
        }
        const total = entries.length;
        const limit = input.limit && input.limit > 0 ? input.limit : total;
        const offset = input.fromEnd
          ? Math.max(0, total - limit)
          : Math.min(input.offset ?? 0, total);
        return {
          entries: entries.slice(offset, offset + limit),
          truncated: offset + limit < total || offset > 0,
          offset,
          totalEntries: total,
          agent: {
            id: input.agentId,
            ...(state.item.role ? { agentType: state.item.role } : {}),
            ...(state.item.objective ? { description: state.item.objective.slice(0, 200) } : {}),
            directInput: "parentOnly",
          },
        };
      });

    // One subagent or workflow left running past its turn. Muse stops a
    // background command only along with all the others (task/stopAll), so
    // those are not offered. The agent is not stopped: the work's report still
    // reaches it, as it would for any task that ended.
    const stopBackgroundTask: NonNullable<MuseAdapterShape["stopBackgroundTask"]> = (
      threadId,
      taskId,
    ) =>
      Effect.gen(function* () {
        const ctx = sessions.get(threadId);
        if (!ctx || ctx.stopped) return false;
        const state = ctx.items.get(taskId);
        const command =
          state && !state.completed && state.background ? museStopCommand(state.item) : null;
        if (!command) return false;
        yield* sessionCommand(ctx, command.method, command.params);
        return true;
      });

    const releaseBackgroundCommands: NonNullable<MuseAdapterShape["releaseBackgroundCommands"]> = (
      threadId,
    ) => Effect.flatMap(requireSession(threadId), (ctx) => releaseCommands(ctx, "all"));

    const stopSessionContext = (ctx: SessionContext) =>
      Effect.gen(function* () {
        // Background work nobody would hear from is stopped with the host.
        if (ctx.host && !ctx.host.closing) {
          yield* sessionCommand(ctx, "task/stopAll", {}).pipe(
            Effect.ignore,
            Effect.timeoutOption(Duration.seconds(3)),
          );
        }
        yield* ctx.lifecycle.withPermit(stopContext(ctx, undefined));
      });

    const stopSession: MuseAdapterShape["stopSession"] = (threadId) =>
      Effect.gen(function* () {
        yield* standbyHosts.discard(threadId);
        if (poolWarmedByThreadId === threadId) {
          poolWarmedByThreadId = undefined;
          yield* standbyHosts.discardAllPools;
        }
        const ctx = sessions.get(threadId);
        if (!ctx) return;
        yield* stopSessionContext(ctx);
      });

    const stopAll: MuseAdapterShape["stopAll"] = () =>
      Effect.gen(function* () {
        poolWarmedByThreadId = undefined;
        yield* standbyHosts.closeAll;
        const exits = yield* Effect.forEach(
          Array.from(sessions.values()),
          (ctx) => Effect.exit(stopSessionContext(ctx)),
          { concurrency: "unbounded" },
        );
        const firstFailure = exits.find(Exit.isFailure);
        if (firstFailure) {
          return yield* Effect.failCause(firstFailure.cause);
        }
      });

    yield* Effect.addFinalizer(() =>
      stopAll().pipe(Effect.ignore, Effect.andThen(PubSub.shutdown(runtimeEvents))),
    );

    /**
     * Pooled zero-session-artifact standby warm-up: starts `muse serve` +
     * `initialize` + `account/read` before `session/start` so Send skips
     * process spawn and handshake while leaving no Muse session on disk if the
     * draft is abandoned. Transferable across threads and worktrees unless
     * `binaryPath` is a relative path.
     */
    const warmUpStandby: NonNullable<MuseAdapterShape["warmUpStandby"]> = (input) =>
      Effect.gen(function* () {
        if (input.lockdown !== undefined) return;
        if (input.poolOnly !== true && sessions.has(input.threadId)) return;
        const rawCwd = input.cwd?.trim();
        const directory = rawCwd
          ? yield* fileSystem
              .realPath(rawCwd)
              .pipe(Effect.orElseSucceed(() => NodePath.resolve(rawCwd)))
          : undefined;
        const plan = input.interactionMode === "plan";
        const contributorMode = yield* options.readContributorMode;
        const sandboxAvailable = options.sandboxAvailable();
        const binaryPath = options.binaryPath();
        const hostArgs = options.hostArgs ?? [];
        const profile = museHostProfile({
          purpose: plan ? "plan" : "chat",
          runtimeMode: input.runtimeMode,
          contributorMode,
          sandboxAvailable,
        });
        const poolKey = museStandbyPoolKey({
          directory,
          runtimeMode: input.runtimeMode,
          plan,
          contributorMode,
          sandboxAvailable,
          binaryPath,
          hostArgs,
        });
        if (poolKey === undefined) return;
        poolWarmedByThreadId = input.poolOnly === true ? undefined : input.threadId;
        yield* standbyHosts.warmUpPool(poolKey, (standbyScope) =>
          Effect.gen(function* () {
            const host = yield* (options.startHost ?? startMuseHost)({
              binaryPath,
              args: [...profile.args, ...hostArgs],
              environment: options.environment,
              // Process-pooled hosts stay transferable across worktrees and must not
              // hold an OS directory handle on an ephemeral standby checkout.
              cwd: isRelativeMuseBinaryPath(binaryPath)
                ? (directory ?? serverConfig.cwd)
                : serverConfig.cwd,
              experimentalApi: true,
              requestedCapabilities: ["sessionMcp"],
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(Scope.Scope, standbyScope),
            );
            yield* checkBilling(host);
            return { host };
          }),
        );
      }).pipe(Effect.ignoreCause({ log: false }));

    const discardStandby: NonNullable<MuseAdapterShape["discardStandby"]> = (key, options) =>
      key === "pool"
        ? Effect.sync(() => {
            poolWarmedByThreadId = undefined;
          }).pipe(
            Effect.andThen(
              options?.awaitInterrupt === true
                ? standbyHosts.discardAllPoolsAwaiting
                : standbyHosts.discardAllPools,
            ),
          )
        : standbyHosts.discard(key, options);

    const releaseCwdCache: NonNullable<MuseAdapterShape["releaseCwdCache"]> = (cwd) =>
      Effect.gen(function* () {
        const trimmed = cwd.trim();
        if (!trimmed) return;
        const resolved = NodePath.resolve(trimmed);
        const real = yield* fileSystem.realPath(trimmed).pipe(Effect.orElseSucceed(() => resolved));
        const prefixes = new Set(
          [trimmed, resolved, real].map((value) =>
            process.platform === "win32" ? value.toLowerCase() : value,
          ),
        );
        yield* standbyHosts.discardPoolsMatching(
          (poolKey) => {
            const sep = poolKey.indexOf("\u0000");
            if (sep <= 0) return false;
            const keyDir = poolKey.slice(0, sep);
            return prefixes.has(process.platform === "win32" ? keyDir.toLowerCase() : keyDir);
          },
          { awaitInterrupt: true },
        );
      }).pipe(Effect.ignoreCause({ log: false }));

    return {
      provider: PROVIDER,
      capabilities: {
        sessionModelSwitch: "in-session",
        manualContextCompaction: "supported",
        activeTurnSteering: "supported",
        nativeThreadFork: "supported",
        conversationRollback: "native",
        threadGoals: "supported",
        threadGoalBudget: "supported",
      },
      // A preface part of its own (sendTurn).
      sendsDeviceNote: true,
      startSession,
      warmUpStandby,
      discardStandby,
      releaseCwdCache,
      standbyPoolScope: "process" as const,
      sendTurn,
      steerTurn,
      interruptTurn,
      compactContext,
      respondToRequest,
      respondToUserInput,
      stopSession,
      stopBackgroundTask,
      releaseBackgroundCommands,
      listSessions: () =>
        Effect.sync(() =>
          [...sessions.values()].map((ctx) => ({
            ...ctx.session,
            pendingBackgroundTaskCount: [...ctx.items.values()].filter((state) => state.background)
              .length,
          })),
        ),
      hasSession: (threadId) => Effect.sync(() => sessions.has(threadId)),
      readThread: (threadId) =>
        Effect.map(requireSession(threadId), (ctx) => ({
          threadId,
          turns: ctx.turns.map((turn) => ({ id: turn.id, items: [] })),
        })),
      needsManagedGoal: (threadId, context?: string, tokenBudget?: number | null) => {
        const ctx = sessions.get(threadId);
        return (
          !!ctx &&
          !ctx.goal &&
          (!ctx.nativeGoals ||
            ctx.instructionsPending ||
            !!ctx.pendingSeed ||
            !!ctx.projectBrief.text ||
            !!context ||
            tokenBudget != null)
        );
      },
      getThreadGoal: (threadId) => Effect.map(requireSession(threadId), (ctx) => ctx.goal),
      setThreadGoal,
      clearThreadGoal,
      rollbackThread,
      readSubagentTranscript,
      stopAll,
      noteBeforeStop: processes.beforeStop,
      confirmThreadStopped: processes.confirm,
      listProcesses: processes.owners,
      streamEvents: Stream.fromPubSub(runtimeEvents),
    } satisfies MuseAdapterShape;
  });
}
