/**
 * ProviderServiceLive - Cross-provider orchestration layer.
 *
 * Routes validated transport/API calls to provider adapters through
 * `ProviderAdapterRegistry` and `ProviderSessionDirectory`, and exposes a
 * unified provider event stream for subscribers.
 *
 * It does not implement provider protocol details (adapter concern).
 *
 * @module ProviderServiceLive
 */
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import { SecretScrubber } from "../../secrets/SecretScrubber.ts";
import {
  EventId,
  MessageId,
  ModelSelection,
  NonNegativeInt,
  RuntimeItemId,
  ThreadId,
  ProviderInterruptTurnInput,
  ProviderExternalThreadListInput,
  ProviderRealtimeAppendAudioInput,
  ProviderRealtimeListVoicesInput,
  ProviderRealtimeStartInput,
  ProviderRealtimeStopInput,
  ProviderRespondToRequestInput,
  ProviderRespondToUserInputInput,
  ProviderSendTurnInput,
  ProviderSessionStartInput,
  ProviderStartReviewInput,
  ProviderSubagentInputRequest,
  ProviderCommandOutputInput,
  ProviderSubagentTranscriptInput,
  SwarmReadMemberTranscriptInput,
  SwarmReadStateInput,
  type SwarmSnapshot,
  ProviderSteerTurnInput,
  ProviderStopSessionInput,
  ThreadGoalStatus,
  TrimmedNonEmptyString,
  ProviderInstanceId,
  defaultInstanceIdForDriver,
  type ProviderDriverKind,
  type ProviderRuntimeEvent,
  type ProviderSession,
  type RuntimeThreadGoalSnapshot,
  type TurnId,
} from "@threadlines/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { restartAdmission } from "../../fleet/restartAdmission.ts";
import { listsNotesByTitle } from "../../projectContext/projectNotesAccess.ts";
import * as Fiber from "effect/Fiber";
import { parseSessionKey, sessionKeyThreadId } from "@threadlines/shared/threadParticipants";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as SchemaIssue from "effect/SchemaIssue";
import * as Stream from "effect/Stream";

import {
  increment,
  providerMetricAttributes,
  providerRuntimeEventsTotal,
  providerSessionsTotal,
  providerTurnDuration,
  providerTurnsTotal,
  providerTurnMetricAttributes,
  withMetrics,
} from "../../observability/Metrics.ts";
import {
  type ProviderAdapterError,
  ProviderAdapterRequestError,
  ProviderValidationError,
} from "../Errors.ts";
import { negotiatesSuggestionsAtStartup } from "../promptSuggestions.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import { ThreadSessionAdmission } from "../Services/ThreadSessionAdmission.ts";
import { ProjectInstructions } from "../Services/ProjectInstructions.ts";
import { ProviderAdapterRegistry } from "../Services/ProviderAdapterRegistry.ts";
import {
  type ProviderListedProcess,
  ProviderService,
  type ProviderServiceShape,
} from "../Services/ProviderService.ts";
import {
  ProviderSessionDirectory,
  type ProviderRuntimeBinding,
} from "../Services/ProviderSessionDirectory.ts";
import { type EventNdjsonLogger } from "./EventNdjsonLogger.ts";
import { ProviderEventLoggers } from "./ProviderEventLoggers.ts";
import { withDeviceNoteInFront } from "../deviceNote.ts";
import { withMergedContextAttachments } from "../contextAttachments.ts";
import { makeTurnLatencyTracker, type TurnLatencySample } from "../turnLatency.ts";
import {
  EARLY_SESSION_LIMIT,
  type EarlySessionEndReason,
  makeEarlySessionLedger,
} from "../earlySessions.ts";
import { DEFAULT_STANDBY_IDLE_MS } from "../standbyWarmUp.ts";
import {
  MANAGED_GOAL_MAX_ROUNDS,
  type ManagedGoalState,
  accumulateManagedGoalElapsedSeconds,
  appendManagedGoalReplyTail,
  bindManagedGoalToTurn,
  computeManagedGoalTurnTokens,
  evaluateManagedGoalTurn,
  formatManagedGoalContinuePrompt,
  formatManagedGoalStartPrompt,
} from "../ManagedThreadGoals.ts";

/** An early start that takes longer than this is given up. */
const EARLY_SESSION_START_TIMEOUT = Duration.seconds(60);
/** The most of a running command's output a read hands back: its end, which
 *  holds the lines a client shows. Claude itself keeps the last 8 KiB. */
const COMMAND_OUTPUT_TAIL_CHARS = 4_096;
/** How often unused early sessions are checked for expiry. */
const EARLY_SESSION_SWEEP_INTERVAL = Duration.seconds(30);
/** How long quiesceThread waits for a start or recovery of the thread already under way. */
const QUIESCE_START_WAIT = Duration.seconds(90);
/** How long a revert waits for a stopping agent's process to go, before ending it, and after. */
const REVERT_STOP_WAIT = Duration.seconds(20);
import { AnalyticsService } from "../../telemetry/Services/AnalyticsService.ts";
import { holdWorktree } from "../../vcs/worktreeGate.ts";
import {
  analyticsAgentProperties,
  analyticsModelProperties,
  classifyModelRerouteReason,
  classifyProviderSessionStart,
  classifyProviderFailure,
  providerTurnClientAnalyticsProperties,
} from "../../telemetry/AnalyticsProperties.ts";

const isProviderValidationError = Schema.is(ProviderValidationError);
const isModelSelection = Schema.is(ModelSelection);

/**
 * Hook for tests that want to override the canonical event logger pulled
 * from `ProviderEventLoggers`. Production wiring leaves this undefined and
 * reads the logger off the tag.
 */
export interface ProviderServiceLiveOptions {
  readonly canonicalEventLogger?: EventNdjsonLogger;
}

const ProviderRollbackConversationInput = Schema.Struct({
  threadId: ThreadId,
  numTurns: NonNegativeInt,
  targetUserMessageId: Schema.optional(MessageId),
});
const ProviderCompactContextInput = Schema.Struct({
  threadId: ThreadId,
});
const ProviderDeleteThreadInput = Schema.Struct({
  threadId: ThreadId,
});
const ProviderSetThreadGoalServiceInput = Schema.Struct({
  threadId: ThreadId,
  objective: Schema.optional(TrimmedNonEmptyString),
  status: Schema.optional(ThreadGoalStatus),
  tokenBudget: Schema.optional(Schema.NullOr(NonNegativeInt)),
  modelSelection: Schema.optional(ModelSelection),
  context: Schema.optional(Schema.String),
  origin: Schema.optional(Schema.Literals(["user", "automatic"])),
  restore: Schema.optional(
    Schema.Struct({
      tokensUsed: NonNegativeInt,
      timeUsedSeconds: NonNegativeInt,
      checks: Schema.optional(NonNegativeInt),
      createdAt: Schema.String,
    }),
  ),
});
const ProviderClearThreadGoalServiceInput = Schema.Struct({
  threadId: ThreadId,
});

/**
 * A canonical piece of an agent's thinking. Each driver's native log holds the
 * same thinking, whole in the item that ends it or piece by piece, so the
 * canonical copy is left out. Reply text and tool output pieces are kept: a
 * reply cut off mid-stream may have no whole copy anywhere.
 */
function isCanonicalStreamFragment(event: ProviderRuntimeEvent): boolean {
  return (
    event.type === "content.delta" &&
    (event.payload.streamKind === "reasoning_text" ||
      event.payload.streamKind === "reasoning_summary_text")
  );
}

function readCodexResumeThreadId(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const threadId = (value as { readonly threadId?: unknown }).threadId;
  return typeof threadId === "string" && threadId.trim().length > 0 ? threadId : undefined;
}

function readOpenCodeResumeSessionId(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const cursor = value as { readonly schemaVersion?: unknown; readonly sessionId?: unknown };
  if (cursor.schemaVersion !== 1) return undefined;
  return typeof cursor.sessionId === "string" && cursor.sessionId.startsWith("ses_")
    ? cursor.sessionId
    : undefined;
}

function readExternalResumeThreadId(
  driverKind: ProviderDriverKind,
  cursor: unknown,
): string | undefined {
  return String(driverKind) === "opencode"
    ? readOpenCodeResumeSessionId(cursor)
    : readCodexResumeThreadId(cursor);
}

function toValidationError(
  operation: string,
  issue: string,
  cause?: unknown,
): ProviderValidationError {
  return new ProviderValidationError({
    operation,
    issue,
    ...(cause !== undefined ? { cause } : {}),
  });
}

const decodeInputOrValidationError = <S extends Schema.Top>(input: {
  readonly operation: string;
  readonly schema: S;
  readonly payload: unknown;
}) => {
  const decodeProviderRequestInput = Schema.decodeUnknownEffect(input.schema);
  return decodeProviderRequestInput(input.payload).pipe(
    Effect.mapError(
      (schemaError) =>
        new ProviderValidationError({
          operation: input.operation,
          issue: SchemaIssue.makeFormatterDefault()(schemaError.issue),
          cause: schemaError,
        }),
    ),
  );
};

function isMissingProviderBindingForReview(error: unknown): error is ProviderValidationError {
  return (
    isProviderValidationError(error) &&
    error.operation === "ProviderService.startReview" &&
    error.issue.includes("no persisted provider binding exists")
  );
}

function toRuntimeStatus(session: ProviderSession): "starting" | "running" | "stopped" | "error" {
  switch (session.status) {
    case "connecting":
      return "starting";
    case "error":
      return "error";
    case "closed":
      return "stopped";
    case "ready":
    case "running":
    default:
      return "running";
  }
}

interface PersistedStartTools {
  readonly guideTools: boolean;
  readonly scheduleTools: boolean;
  readonly scheduledRunTools: boolean;
  readonly agentPages: boolean;
  readonly artifacts: boolean;
  readonly commandRequests: boolean;
  readonly deviceTools: boolean;
  readonly computerTools: boolean;
  readonly promptSuggestions: boolean;
}

function toRuntimePayloadFromSession(
  session: ProviderSession,
  extra?: {
    readonly modelSelection?: unknown;
    readonly lastRuntimeEvent?: string;
    readonly lastRuntimeEventAt?: string;
    readonly earlyUnused?: boolean;
    /** See readPersistedHistoryOwed. */
    readonly historyOwed?: boolean;
    /** A start: the tool grants it asked for, recorded over any older start's. */
    readonly startedWith?: PersistedStartTools;
  },
): Record<string, unknown> {
  return {
    cwd: session.cwd ?? null,
    model: session.model ?? null,
    activeTurnId: session.activeTurnId ?? null,
    lastError: session.lastError ?? null,
    // Which runtime the binding describes: history acknowledgements and
    // forgets name it (noteHistoryDelivered, forgetConversation).
    sessionCreatedAt: session.createdAt,
    // Kept so a recovered runtime gets the room tools it was started with.
    ...(session.roomTools !== undefined ? { roomTools: session.roomTools } : {}),
    // A start replaces every tool grant (null clears an older start's room
    // tools in the merged payload), so a recovered runtime starts with the
    // exact same MCP servers and prompt sections as the session it replaces.
    ...(extra?.startedWith !== undefined
      ? {
          roomTools: session.roomTools ?? null,
          guideTools: extra.startedWith.guideTools,
          scheduleTools: extra.startedWith.scheduleTools,
          scheduledRunTools: extra.startedWith.scheduledRunTools,
          agentPages: extra.startedWith.agentPages,
          artifacts: extra.startedWith.artifacts,
          commandRequests: extra.startedWith.commandRequests,
          deviceTools: extra.startedWith.deviceTools,
          computerTools: extra.startedWith.computerTools,
          promptSuggestions: extra.startedWith.promptSuggestions,
        }
      : {}),
    ...(extra?.modelSelection !== undefined ? { modelSelection: extra.modelSelection } : {}),
    ...(extra?.lastRuntimeEvent !== undefined ? { lastRuntimeEvent: extra.lastRuntimeEvent } : {}),
    ...(extra?.lastRuntimeEventAt !== undefined
      ? { lastRuntimeEventAt: extra.lastRuntimeEventAt }
      : {}),
    ...(extra?.earlyUnused !== undefined ? { earlyUnused: extra.earlyUnused } : {}),
    ...(extra?.historyOwed !== undefined ? { historyOwed: extra.historyOwed } : {}),
  };
}

/**
 * The agent's conversation lacks the thread's history: Threadlines forgot it
 * (a revert on an agent that can't rewind, a conversation the agent can't go
 * on with), or a start handed the history over and no send has carried it
 * yet. Every start then opens a new conversation and reports `resumeFailed`,
 * so the thread seeds its next message; a send that carried the history
 * clears it (`noteHistoryDelivered`). Kept in the binding, so a restart in
 * between can't reopen the conversation as it was.
 */
function readPersistedHistoryOwed(runtimePayload: ProviderRuntimeBinding["runtimePayload"]) {
  return (
    runtimePayload !== null &&
    typeof runtimePayload === "object" &&
    !Array.isArray(runtimePayload) &&
    "historyOwed" in runtimePayload &&
    runtimePayload.historyOwed === true
  );
}

/**
 * A fresh session started early whose conversation nothing has used: its
 * resume cursor points at a conversation the provider may never have
 * written, so the next start begins fresh instead of resuming it.
 */
function readPersistedEarlyUnused(runtimePayload: ProviderRuntimeBinding["runtimePayload"]) {
  return (
    runtimePayload !== null &&
    typeof runtimePayload === "object" &&
    !Array.isArray(runtimePayload) &&
    "earlyUnused" in runtimePayload &&
    runtimePayload.earlyUnused === true
  );
}

function readPersistedModelSelection(
  runtimePayload: ProviderRuntimeBinding["runtimePayload"],
): ModelSelection | undefined {
  if (!runtimePayload || typeof runtimePayload !== "object" || Array.isArray(runtimePayload)) {
    return undefined;
  }
  const raw = "modelSelection" in runtimePayload ? runtimePayload.modelSelection : undefined;
  return isModelSelection(raw) ? raw : undefined;
}

/**
 * Whether the runtime was asked for the room tools. Reported either way
 * (ProviderSession.roomTools is true or false once asked), so a recovered
 * runtime is asked again and answers again, even one that could not take them.
 */
function readPersistedRoomToolsRequest(
  runtimePayload: ProviderRuntimeBinding["runtimePayload"],
): boolean {
  if (readPersistedStartToolFlag(runtimePayload, "guideTools")) {
    return false;
  }
  return (
    runtimePayload !== null &&
    typeof runtimePayload === "object" &&
    !Array.isArray(runtimePayload) &&
    "roomTools" in runtimePayload &&
    typeof runtimePayload.roomTools === "boolean"
  );
}

/** Whether the runtime was started with a boolean tool grant (ProviderSessionStartInput). */
function readPersistedStartToolFlag(
  runtimePayload: ProviderRuntimeBinding["runtimePayload"],
  key: keyof PersistedStartTools,
): boolean {
  return (
    runtimePayload !== null &&
    typeof runtimePayload === "object" &&
    !Array.isArray(runtimePayload) &&
    key in runtimePayload &&
    (runtimePayload as Record<string, unknown>)[key] === true
  );
}

/** Whether a default-true start flag was explicitly persisted as false. */
function readPersistedStartFlagDisabled(
  runtimePayload: ProviderRuntimeBinding["runtimePayload"],
  key: keyof PersistedStartTools,
): boolean {
  return (
    runtimePayload !== null &&
    typeof runtimePayload === "object" &&
    !Array.isArray(runtimePayload) &&
    key in runtimePayload &&
    (runtimePayload as Record<string, unknown>)[key] === false
  );
}

function readPersistedCwd(
  runtimePayload: ProviderRuntimeBinding["runtimePayload"],
): string | undefined {
  if (!runtimePayload || typeof runtimePayload !== "object" || Array.isArray(runtimePayload)) {
    return undefined;
  }
  const rawCwd = "cwd" in runtimePayload ? runtimePayload.cwd : undefined;
  if (typeof rawCwd !== "string") return undefined;
  const trimmed = rawCwd.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readResumeCursorIdentity(cursor: unknown): string | undefined {
  if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) return undefined;
  const record = cursor as { readonly sessionId?: unknown; readonly resume?: unknown };
  if (typeof record.sessionId === "string" && record.sessionId.trim().length > 0) {
    return `sessionId:${record.sessionId.trim()}`;
  }
  if (typeof record.resume === "string" && record.resume.trim().length > 0) {
    return `resume:${record.resume.trim()}`;
  }
  return undefined;
}

const dieOnMissingBindingInstanceId = (
  operation: string,
  payload: {
    readonly providerInstanceId?: ProviderInstanceId | undefined;
    readonly provider?: ProviderDriverKind | undefined;
  },
): ProviderInstanceId => {
  if (payload.providerInstanceId !== undefined) {
    return payload.providerInstanceId;
  }
  throw new Error(
    payload.provider
      ? `${operation}: provider instance id is required for provider '${payload.provider}'.`
      : `${operation}: provider instance id is required.`,
  );
};

const correlateRuntimeEventWithInstance = (
  source: {
    readonly instanceId: ProviderInstanceId;
    readonly provider: ProviderDriverKind;
  },
  event: ProviderRuntimeEvent,
): ProviderRuntimeEvent => {
  if (event.provider !== source.provider) {
    throw new Error(
      `ProviderService.streamEvents: provider instance '${source.instanceId}' is backed by driver '${source.provider}' but emitted driver '${event.provider}'.`,
    );
  }
  if (event.providerInstanceId !== undefined && event.providerInstanceId !== source.instanceId) {
    throw new Error(
      `ProviderService.streamEvents: provider instance '${source.instanceId}' emitted event for instance '${event.providerInstanceId}'.`,
    );
  }
  return { ...event, providerInstanceId: source.instanceId };
};

/**
 * Consumers see the thread an event belongs to. A room agent runs under a
 * derived session key (see `threadParticipants`); it is mapped back here, the
 * one place events leave the provider layer, and the agent is kept on the
 * event. A side answer's runtime also stamps its side answer, so every
 * consumer can tell it from the agent's working session by the event alone.
 * Logs and the session directory above still use the key.
 */
const toThreadRuntimeEvent = (event: ProviderRuntimeEvent): ProviderRuntimeEvent => {
  const target = parseSessionKey(event.threadId);
  if (target.kind === "side") {
    return {
      ...event,
      threadId: target.threadId,
      ...(target.participantId !== null ? { participantId: target.participantId } : {}),
      sideTurnId: target.sideTurnId,
    };
  }
  if (target.participantId === null) {
    return event;
  }
  return { ...event, threadId: target.threadId, participantId: target.participantId };
};

/** Whole milliseconds since a `Clock.monotonicTimeNanos` reading; a wall-clock change can't skew it. */
const millisSince = (startNanos: bigint) =>
  Clock.monotonicTimeNanos.pipe(
    Effect.map((nowNanos) => Math.round(Number(nowNanos - startNanos) / 1_000_000)),
  );

const makeProviderService = Effect.fn("makeProviderService")(function* (
  options?: ProviderServiceLiveOptions,
) {
  const analytics = yield* Effect.service(AnalyticsService);
  const eventLoggers = yield* ProviderEventLoggers;
  // Options-provided logger wins (test overrides); otherwise we take whatever
  // the `ProviderEventLoggers` tag exposes — `undefined` means "no canonical
  // log writer is attached", which downstream code already handles as a
  // no-op.
  const canonicalEventLogger = options?.canonicalEventLogger ?? eventLoggers.canonical;

  const registry = yield* ProviderAdapterRegistry;
  const directory = yield* ProviderSessionDirectory;
  // Watched keys are hidden here, before anything stores, logs or sends an
  // event.
  const secretScrubber = yield* SecretScrubber;
  const admission = yield* ThreadSessionAdmission;
  const projectInstructions = yield* Effect.serviceOption(ProjectInstructions);
  /**
   * The project's text for a session about to start (docs/design/
   * project-brief-notes.md, "Delivery"), read at every adapter start so a
   * restarted session gets the brief as it is now. Whatever a caller passed
   * is replaced: only this lookup decides it.
   */
  const withProjectInstructions = <T extends ProviderSessionStartInput>(input: T) =>
    Effect.gen(function* () {
      const {
        projectInstructions: _ignored,
        projectInstructionsWithoutNoteTools: _ignoredToo,
        ...rest
      } = input;
      if (Option.isNone(projectInstructions)) return rest;
      // General Chats have no Device tab; strip persisted or passed `deviceTools`
      // on start, standby, and recovery alike.
      const generalChat =
        rest.deviceTools === true && projectInstructions.value.isGeneralChat !== undefined
          ? yield* projectInstructions.value.isGeneralChat(input.threadId)
          : false;
      const { deviceTools: _strippedDeviceTools, ...withoutDeviceTools } = rest;
      const gated = generalChat ? withoutDeviceTools : rest;
      const textFor = (canUseNoteTools: boolean) =>
        projectInstructions.value.forSession({
          sessionKey: input.threadId,
          runtimeMode: input.runtimeMode,
          canUseNoteTools,
        });
      const text = yield* textFor(input.roomTools === true || input.guideTools === true);
      const worktree =
        input.cwd !== undefined && projectInstructions.value.worktreeSetup !== undefined
          ? yield* projectInstructions.value.worktreeSetup({
              sessionKey: input.threadId,
              cwd: input.cwd,
            })
          : null;
      const withPorts = (instructions: string | undefined) =>
        worktree === null
          ? instructions
          : [worktree.instruction, instructions].filter((part) => part !== undefined).join("\n\n");
      const instructions = withPorts(text);
      if (instructions === undefined) return gated;
      const withoutNoteTools =
        text !== undefined && listsNotesByTitle(text)
          ? withPorts(yield* textFor(false))
          : undefined;
      return {
        ...gated,
        projectInstructions: instructions,
        ...(withoutNoteTools !== undefined
          ? { projectInstructionsWithoutNoteTools: withoutNoteTools }
          : {}),
        ...(worktree !== null ? { worktreeEnvironment: worktree.environment } : {}),
      };
    });
  const runtimeEventPubSub = yield* PubSub.unbounded<ProviderRuntimeEvent>();
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const turnLatency = makeTurnLatencyTracker();
  /** Who is answering a question in the user's place, by request, until its
   *  provider says it took the answer. */
  const outsideAnswerers = new Map<string, string>();
  const earlySessions = makeEarlySessionLedger<ProviderRuntimeEvent>();
  /**
   * Server-wide admission tracker for process-holding standbys so waiting
   * early sessions plus warm standby processes share `EARLY_SESSION_LIMIT`.
   */
  type ActiveStandbyEntry = {
    readonly instanceId: ProviderInstanceId;
    readonly discardKey: ThreadId | "pool";
    readonly poolScope: "thread" | "cwd" | "process";
    cwd: string | undefined;
    warmedByThreadId: ThreadId | undefined;
    lastSignalAtMs: number;
  };
  const activeStandbys = new Map<string, ActiveStandbyEntry>();
  const canonicalCwd = (cwd: string | undefined): Effect.Effect<string | undefined> => {
    const trimmed = cwd?.trim();
    if (!trimmed) return Effect.succeed(undefined);
    return Effect.promise(() =>
      NodeFs.realpath(trimmed).catch(() => NodePath.resolve(trimmed)),
    ).pipe(
      Effect.map((resolved) => (process.platform === "win32" ? resolved.toLowerCase() : resolved)),
    );
  };
  const evictStandbyEntry = (
    slotKey: string,
    entry: { readonly instanceId: ProviderInstanceId; readonly discardKey: ThreadId | "pool" },
    options?: { readonly awaitInterrupt?: boolean },
  ) =>
    Effect.gen(function* () {
      activeStandbys.delete(slotKey);
      const adapterOption = yield* registry.getByInstance(entry.instanceId).pipe(Effect.option);
      if (Option.isSome(adapterOption) && adapterOption.value.discardStandby !== undefined) {
        yield* adapterOption.value.discardStandby(entry.discardKey, options).pipe(Effect.ignore);
      }
    });
  const discardOtherThreadStandby = (threadId: ThreadId, instanceId: ProviderInstanceId) => {
    const entry = activeStandbys.get(threadId);
    return entry !== undefined && entry.instanceId !== instanceId
      ? evictStandbyEntry(threadId, entry, { awaitInterrupt: true })
      : Effect.void;
  };
  const pruneExpiredStandbys = (nowMs: number) =>
    Effect.gen(function* () {
      const expired: Array<readonly [string, ActiveStandbyEntry]> = [];
      for (const [slotKey, entry] of activeStandbys) {
        if (nowMs - entry.lastSignalAtMs >= DEFAULT_STANDBY_IDLE_MS) {
          expired.push([slotKey, entry] as const);
        }
      }
      for (const [slotKey, entry] of expired) {
        if (activeStandbys.get(slotKey) === entry) {
          yield* evictStandbyEntry(slotKey, entry);
        }
      }
    });
  const poolStandbyMatchesStart = (entry: ActiveStandbyEntry, cwd: string | undefined): boolean =>
    entry.poolScope === "process" ||
    (entry.poolScope === "cwd" &&
      entry.cwd !== undefined &&
      cwd !== undefined &&
      entry.cwd === cwd);
  const evictOldestStandbyForBudget = (keepSlotKey?: string) =>
    Effect.gen(function* () {
      while (earlySessions.waitingCount() + activeStandbys.size >= EARLY_SESSION_LIMIT) {
        let evicted = false;
        for (const [slotKey, entry] of activeStandbys) {
          if (slotKey === keepSlotKey) continue;
          yield* evictStandbyEntry(slotKey, entry);
          evicted = true;
          break;
        }
        if (!evicted) {
          return false;
        }
      }
      return true;
    });
  /**
   * An early session that is starting, or being stopped unused, holds its
   * key's gate. An ordinary start or a use of that key waits for it, so none
   * of them races the runtime being started or stopped.
   */
  const earlyGates = new Map<string, Deferred.Deferred<void>>();
  /**
   * Each early start still running: its fiber, and the clean-up that ends
   * it (once, whoever runs it first: the start itself, or whoever stops it).
   */
  const earlyStartRuns = new Map<
    string,
    { readonly fiber: Fiber.Fiber<unknown, unknown>; readonly settle: Effect.Effect<void> }
  >();
  /** Interrupts the key's running early start and waits for its clean-up. */
  const endEarlyStartRun = (threadId: string) => {
    const run = earlyStartRuns.get(threadId);
    return run === undefined
      ? Effect.void
      : Fiber.interrupt(run.fiber).pipe(Effect.andThen(run.settle));
  };
  /** Early sessions that finished starting, kept for whoever adopts them. */
  const earlyStartedSessions = new Map<string, ProviderSession>();
  /**
   * Sessions mid-handoff/start whose adapter may already list the new runtime
   * before `stopStaleSessionsForThread` and `upsertSessionBinding` finish.
   */
  const startingInstancesByThread = new Map<
    ThreadId,
    {
      readonly fromInstanceId: ProviderInstanceId | undefined;
      readonly toInstanceId: ProviderInstanceId;
    }
  >();
  /**
   * Monotonic counter and last completed handoff per thread so a `listSessions`
   * call that snapshotted adapters before a handoff finished can distinguish a
   * stale outgoing runtime from genuine binding corruption.
   */
  const handoffEpochByThread = new Map<ThreadId, number>();
  const lastHandoffByThread = new Map<
    ThreadId,
    {
      readonly fromInstanceId: ProviderInstanceId | undefined;
      readonly toInstanceId: ProviderInstanceId;
    }
  >();
  const bumpHandoffEpoch = (threadId: ThreadId) => {
    handoffEpochByThread.set(threadId, (handoffEpochByThread.get(threadId) ?? 0) + 1);
  };
  const awaitEarlyGate = (threadId: string): Effect.Effect<void> => {
    const gate = earlyGates.get(threadId);
    return gate === undefined ? Effect.void : Deferred.await(gate);
  };
  const releaseEarlyGate = (threadId: string, gate: Deferred.Deferred<void>) =>
    Effect.sync(() => {
      if (earlyGates.get(threadId) === gate) earlyGates.delete(threadId);
    }).pipe(Effect.andThen(Deferred.succeed(gate, undefined)), Effect.asVoid);
  /**
   * Runs `effect` holding the key's gate, once whatever holds it lets go: an
   * ordinary start, a recovery, or the stop of an unused early session. An
   * early start meanwhile is turned away; a use or a stop waits.
   */
  const withEarlyGate = <A, E, R>(threadId: string, effect: Effect.Effect<A, E, R>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        while (earlyGates.has(threadId)) {
          yield* restore(awaitEarlyGate(threadId));
        }
        earlyGates.set(threadId, gate);
        return yield* restore(effect).pipe(Effect.ensuring(releaseEarlyGate(threadId, gate)));
      }),
    );
  // Early starts run in the service's scope: the caller only reserves.
  const serviceScope = yield* Effect.scope;

  const runtimeEventModel = (event: ProviderRuntimeEvent) =>
    directory.getBinding(event.threadId).pipe(
      Effect.map(
        (binding) =>
          readPersistedModelSelection(Option.getOrUndefined(binding)?.runtimePayload)?.model,
      ),
      Effect.catch(() => Effect.succeed(undefined)),
    );

  /** The community agent an instance runs, for analytics; undefined for every other instance. */
  const communityAgentIdOf = (instanceId: ProviderInstanceId | undefined) =>
    instanceId === undefined
      ? Effect.succeed(undefined)
      : registry.getInstanceInfo(instanceId).pipe(
          Effect.map((info) => info.communityAgentId),
          Effect.catch(() => Effect.succeed(undefined)),
        );

  const recordTurnLatency = (latency: TurnLatencySample | undefined) =>
    latency === undefined
      ? Effect.void
      : analytics.record("provider.turn.first_output", {
          ...analyticsAgentProperties(latency),
          ...analyticsModelProperties({ model: latency.model, provider: latency.provider }),
          attachmentCount: latency.attachmentCount,
          ...(latency.origin !== undefined ? { origin: latency.origin } : {}),
          ...(latency.lane !== undefined ? { lane: latency.lane } : {}),
          ...(latency.roomAgentCount !== undefined
            ? { roomAgentCount: latency.roomAgentCount }
            : {}),
          ...(latency.chatMessageCount !== undefined
            ? { chatMessageCount: latency.chatMessageCount }
            : {}),
          sessionStarted: latency.sessionStarted,
          sessionStartedEarly: latency.sessionStartedEarly,
          ...(latency.sessionStart !== undefined
            ? {
                sessionStartKind: latency.sessionStart.kind,
                agentStartMs: latency.sessionStart.startMs,
                ...(latency.sessionStart.standbyAdopted !== undefined
                  ? { standbyAdopted: latency.sessionStart.standbyAdopted }
                  : {}),
              }
            : {}),
          handoffMs: latency.handoffMs,
          ...(latency.routeMs !== undefined ? { handoffRouteMs: latency.routeMs } : {}),
          ...(latency.handoffSteps !== undefined
            ? {
                handoffQueueMs: latency.handoffSteps.queueMs,
                handoffPrepareMs: latency.handoffSteps.prepareMs,
                handoffCheckpointMs: latency.handoffSteps.checkpointMs,
                ...(latency.handoffSteps.beforePrepareMs !== undefined
                  ? { handoffBeforePrepareMs: latency.handoffSteps.beforePrepareMs }
                  : {}),
                ...(latency.handoffSteps.restoreMs !== undefined
                  ? { handoffRestoreMs: latency.handoffSteps.restoreMs }
                  : {}),
                ...(latency.handoffSteps.buildRequestMs !== undefined
                  ? { handoffBuildRequestMs: latency.handoffSteps.buildRequestMs }
                  : {}),
                ...(latency.handoffSteps.stageMs !== undefined
                  ? { handoffStageMs: latency.handoffSteps.stageMs }
                  : {}),
                ...(latency.handoffSteps.claimWaitMs !== undefined
                  ? { handoffClaimWaitMs: latency.handoffSteps.claimWaitMs }
                  : {}),
                ...(latency.handoffSteps.fallbackMs !== undefined
                  ? { handoffFallbackMs: latency.handoffSteps.fallbackMs }
                  : {}),
                ...(latency.handoffSteps.checkpointFailed !== undefined
                  ? { handoffCheckpointFailed: latency.handoffSteps.checkpointFailed }
                  : {}),
                ...(latency.handoffSteps.checkpointFailKind !== undefined
                  ? { handoffCheckpointFailKind: latency.handoffSteps.checkpointFailKind }
                  : {}),
              }
            : {}),
          ...(latency.agentAcceptMs !== undefined ? { agentAcceptMs: latency.agentAcceptMs } : {}),
          firstOutputMs: latency.firstOutputMs,
        });

  const recordRuntimeEventAnalytics = (event: ProviderRuntimeEvent): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* recordTurnLatency(turnLatency.observe(event, yield* Clock.currentTimeMillis));
      switch (event.type) {
        case "model.rerouted": {
          const reason = classifyModelRerouteReason(event.payload.reason);
          yield* analytics.record("provider.model.rerouted", {
            ...analyticsAgentProperties({
              provider: event.provider,
              communityAgentId: yield* communityAgentIdOf(event.providerInstanceId),
            }),
            ...analyticsModelProperties({
              model: event.payload.fromModel,
              provider: event.provider,
              prefix: "from",
            }),
            ...analyticsModelProperties({
              model: event.payload.toModel,
              provider: event.provider,
              prefix: "to",
            }),
            reasonCategory: reason.reasonCategory,
            isFallback: reason.isFallback,
          });
          return;
        }
        case "turn.completed": {
          if (event.payload.state !== "failed") return;
          const selectedModel = yield* runtimeEventModel(event);
          yield* analytics.record("provider.turn.failed", {
            ...analyticsAgentProperties({
              provider: event.provider,
              communityAgentId: yield* communityAgentIdOf(event.providerInstanceId),
            }),
            ...analyticsModelProperties({
              model: selectedModel,
              provider: event.provider,
            }),
            failureCategory: classifyProviderFailure({
              category: event.payload.failureCategory,
              message: event.payload.errorMessage,
              reason: event.payload.stopReason ?? undefined,
            }),
            hasTurnId: event.turnId !== undefined,
          });
          return;
        }
        // With "provider.request.responded": a chat left waiting for an answer.
        case "request.opened": {
          yield* analytics.record("provider.request.opened", {
            ...analyticsAgentProperties({
              provider: event.provider,
              communityAgentId: yield* communityAgentIdOf(event.providerInstanceId),
            }),
            requestType: event.payload.requestType,
          });
          return;
        }
        case "session.exited": {
          if (event.payload.resendTurn === undefined) return;
          yield* analytics.record("provider.turn.resent", {
            ...analyticsAgentProperties({
              provider: event.provider,
              communityAgentId: yield* communityAgentIdOf(event.providerInstanceId),
            }),
            ...analyticsModelProperties({
              model: yield* runtimeEventModel(event),
              provider: event.provider,
            }),
            reason: "stale_sign_in",
          });
          return;
        }
        case "runtime.error": {
          const selectedModel = yield* runtimeEventModel(event);
          yield* analytics.record("provider.runtime.error", {
            ...analyticsAgentProperties({
              provider: event.provider,
              communityAgentId: yield* communityAgentIdOf(event.providerInstanceId),
            }),
            ...analyticsModelProperties({
              model: selectedModel,
              provider: event.provider,
            }),
            failureCategory: classifyProviderFailure({
              category: event.payload.failureCategory,
              errorClass: event.payload.class,
              message: event.payload.message,
            }),
            errorClass: event.payload.class ?? "unknown",
            hasTurnId: event.turnId !== undefined,
          });
          return;
        }
        default:
          return;
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logDebug("provider runtime analytics capture failed", {
          eventId: event.eventId,
          eventType: event.type,
          threadId: event.threadId,
          cause: Cause.pretty(cause),
        }),
      ),
    );

  /** The answer's own record says when the user didn't give it, so nothing can
   *  show it as theirs. */
  const namingOutsideAnswerer = (event: ProviderRuntimeEvent): ProviderRuntimeEvent => {
    if (event.type !== "user-input.resolved" || event.requestId === undefined) return event;
    const answeredBy = outsideAnswerers.get(event.requestId);
    if (answeredBy === undefined) return event;
    outsideAnswerers.delete(event.requestId);
    return { ...event, payload: { ...event.payload, answeredBy } };
  };

  const publishRuntimeEvent = (event: ProviderRuntimeEvent): Effect.Effect<void> =>
    Effect.sync(() => namingOutsideAnswerer(event)).pipe(
      Effect.tap((canonicalEvent) =>
        canonicalEventLogger
          ? canonicalEventLogger
              .write(canonicalEvent, canonicalEvent.threadId, {
                streamFragment: isCanonicalStreamFragment(canonicalEvent),
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("provider canonical event log write failed", {
                    eventId: canonicalEvent.eventId,
                    eventType: canonicalEvent.type,
                    threadId: canonicalEvent.threadId,
                    cause: Cause.pretty(cause),
                  }),
                ),
              )
          : Effect.void,
      ),
      Effect.flatMap((canonicalEvent) =>
        withholdEarlyRuntimeEvent(canonicalEvent).pipe(
          Effect.flatMap((withheld) =>
            withheld ? Effect.void : deliverRuntimeEvent(canonicalEvent),
          ),
        ),
      ),
    );

  /** Hands a runtime event to its thread: analytics, then every consumer. */
  const deliverRuntimeEvent = (event: ProviderRuntimeEvent): Effect.Effect<void> =>
    recordRuntimeEventAnalytics(event).pipe(
      Effect.andThen(PubSub.publish(runtimeEventPubSub, toThreadRuntimeEvent(event))),
      Effect.asVoid,
    );

  const requireBindingInstanceId = (
    operation: string,
    payload: {
      readonly providerInstanceId?: ProviderInstanceId | undefined;
      readonly provider?: ProviderDriverKind | undefined;
    },
  ): Effect.Effect<ProviderInstanceId, ProviderValidationError> =>
    payload.providerInstanceId !== undefined
      ? Effect.succeed(payload.providerInstanceId)
      : Effect.fail(
          toValidationError(
            operation,
            payload.provider
              ? `Provider instance id is required for provider '${payload.provider}'.`
              : "Provider instance id is required.",
          ),
        );

  const upsertSessionBinding = (
    session: ProviderSession,
    threadId: ThreadId,
    extra?: {
      readonly modelSelection?: unknown;
      readonly lastRuntimeEvent?: string;
      readonly lastRuntimeEventAt?: string;
      readonly earlyUnused?: boolean;
      readonly historyOwed?: boolean;
      readonly startedWith?: PersistedStartTools;
    },
  ) =>
    Effect.gen(function* () {
      const providerInstanceId = yield* requireBindingInstanceId(
        "ProviderService.upsertSessionBinding",
        session,
      );
      yield* directory.upsert({
        threadId,
        provider: session.provider,
        providerInstanceId,
        runtimeMode: session.runtimeMode,
        status: toRuntimeStatus(session),
        ...(session.resumeCursor !== undefined ? { resumeCursor: session.resumeCursor } : {}),
        runtimePayload: toRuntimePayloadFromSession(session, extra),
      });
    });

  const processRuntimeEvent = (
    source: {
      readonly instanceId: ProviderInstanceId;
      readonly provider: ProviderDriverKind;
    },
    event: ProviderRuntimeEvent,
  ): Effect.Effect<void> =>
    Effect.sync(() => correlateRuntimeEventWithInstance(source, event)).pipe(
      // An agent that can't go on with its conversation: forgotten before
      // anyone hears the session ended, so no start can reopen it.
      Effect.tap((canonicalEvent) =>
        canonicalEvent.type === "session.exited" &&
        canonicalEvent.payload.conversationLost !== undefined
          ? forgetConversation(canonicalEvent.threadId, {
              onlySession: canonicalEvent.payload.conversationLost.sessionCreatedAt,
            })
          : canonicalEvent.type === "turn.started" &&
              parseSessionKey(canonicalEvent.threadId).kind !== "side" &&
              canonicalEvent.providerRefs?.providerThreadId === undefined
            ? Effect.gen(function* () {
                // Agent-initiated turns (e.g. Antigravity background wakeups) append to the
                // session's turn history outside `sendTurn`; persist the updated cursor right
                // away so an unclean restart cannot leave a stale fork boundary on disk.
                const adapter = yield* registry.getByInstance(source.instanceId);
                const live = (yield* adapter.listSessions()).find(
                  (session) => session.threadId === canonicalEvent.threadId,
                );
                if (live?.resumeCursor === undefined) return;
                const existing = Option.getOrUndefined(
                  yield* directory.getBinding(canonicalEvent.threadId),
                );
                if (
                  existing === undefined ||
                  existing.providerInstanceId !== source.instanceId ||
                  readPersistedHistoryOwed(existing.runtimePayload)
                ) {
                  return;
                }
                if (JSON.stringify(existing.resumeCursor) === JSON.stringify(live.resumeCursor)) {
                  return;
                }
                yield* directory.upsert({
                  threadId: canonicalEvent.threadId,
                  provider: source.provider,
                  providerInstanceId: source.instanceId,
                  resumeCursor: live.resumeCursor,
                });
              }).pipe(Effect.ignore)
            : Effect.void,
      ),
      Effect.flatMap((canonicalEvent) =>
        increment(providerRuntimeEventsTotal, {
          provider: canonicalEvent.provider,
          eventType: canonicalEvent.type,
        }).pipe(
          Effect.andThen(
            Effect.forEach(secretScrubber.scrubRuntimeEvent(canonicalEvent), publishRuntimeEvent, {
              discard: true,
            }),
          ),
          Effect.andThen(observeManagedGoalEvent(source, canonicalEvent)),
        ),
      ),
    );

  let nextManagedGoalRevision = 1;
  const allocateManagedGoalRevision = () => {
    nextManagedGoalRevision += 1;
    return nextManagedGoalRevision;
  };
  const managedGoals = new Map<ThreadId, ManagedGoalState>();
  const managedTurnRunning = new Map<
    ThreadId,
    { readonly instanceId: ProviderInstanceId; turnId: TurnId | null }
  >();
  /** Per-key count of turn/review/compact/rollback admissions in flight, so
   *  conditional idle stops never race with work entering the session. */
  const turnAdmissionsInFlight = new Map<ThreadId, number>();
  const withTurnAdmissionInFlight = <A, E, R>(
    threadId: ThreadId,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        turnAdmissionsInFlight.set(threadId, (turnAdmissionsInFlight.get(threadId) ?? 0) + 1);
      }),
      () => effect,
      () =>
        Effect.sync(() => {
          const remaining = (turnAdmissionsInFlight.get(threadId) ?? 1) - 1;
          if (remaining <= 0) {
            turnAdmissionsInFlight.delete(threadId);
          } else {
            turnAdmissionsInFlight.set(threadId, remaining);
          }
        }),
    );
  const managedLatestContextTokens = new Map<ThreadId, number>();

  const flushManagedGoalTurnTokens = (entry: ManagedGoalState) => {
    const { addedTokens, nextBaselineContextTokens } = computeManagedGoalTurnTokens(entry);
    if (addedTokens > 0) {
      entry.snapshot = {
        ...entry.snapshot,
        tokensUsed: entry.snapshot.tokensUsed + addedTokens,
      };
    }
    entry.baselineContextTokens = nextBaselineContextTokens;
    entry.turnLastTokensSum = 0;
    entry.turnPeakUsedTokens = 0;
  };

  const usesManagedGoals = (
    adapter: ProviderAdapterShape<ProviderAdapterError>,
    threadId?: ThreadId,
  ): boolean =>
    adapter.capabilities.threadGoals !== "supported" ||
    (adapter.needsManagedGoal !== undefined &&
      threadId !== undefined &&
      managedGoals.has(threadId));

  const managedGoalSupportsBudget = (
    adapter: ProviderAdapterShape<ProviderAdapterError>,
  ): boolean => adapter.capabilities.threadGoalBudget === "supported";

  const emitManagedGoalEvent = (
    source: {
      readonly instanceId: ProviderInstanceId;
      readonly provider: ProviderDriverKind;
    },
    threadId: ThreadId,
    goal: RuntimeThreadGoalSnapshot | null,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const createdAt = yield* nowIso;
      yield* processRuntimeEvent(
        source,
        goal !== null
          ? {
              eventId: EventId.make(crypto.randomUUID()),
              provider: source.provider,
              providerInstanceId: source.instanceId,
              threadId,
              createdAt,
              type: "goal.updated",
              payload: { goal },
            }
          : {
              eventId: EventId.make(crypto.randomUUID()),
              provider: source.provider,
              providerInstanceId: source.instanceId,
              threadId,
              createdAt,
              type: "goal.cleared",
              payload: {},
            },
      );
    });

  /** Counts what a subagent spent, and ends the goal when that reaches its budget between rounds. */
  const chargeManagedGoalForChild = (
    source: {
      readonly instanceId: ProviderInstanceId;
      readonly provider: ProviderDriverKind;
    },
    threadId: ThreadId,
    entry: ManagedGoalState,
    spent: number,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const tokensUsed = entry.snapshot.tokensUsed + spent;
      entry.snapshot = { ...entry.snapshot, tokensUsed };
      // The end of a running round checks the budget and publishes the total.
      if (entry.boundTurnId !== null || entry.awaitingTurnStart) return;
      if (entry.snapshot.status === "active") {
        const nowMs = yield* Clock.currentTimeMillis;
        const tokenBudget = entry.supportsTokenBudget ? entry.snapshot.tokenBudget : null;
        const overBudget = tokenBudget != null && tokensUsed >= tokenBudget;
        entry.snapshot = {
          ...entry.snapshot,
          timeUsedSeconds: accumulateManagedGoalElapsedSeconds(entry, nowMs),
          updatedAt: yield* nowIso,
          ...(overBudget
            ? { status: "budgetLimited" as const, lastCheck: "Token budget reached" }
            : {}),
        };
        entry.activeSinceMs = overBudget ? null : nowMs;
        if (overBudget) {
          entry.pendingPromptKind = null;
          entry.revision = allocateManagedGoalRevision();
        }
      }
      yield* emitManagedGoalEvent(source, threadId, entry.snapshot);
    });

  const observeManagedGoalEvent = (
    source: {
      readonly instanceId: ProviderInstanceId;
      readonly provider: ProviderDriverKind;
    },
    event: ProviderRuntimeEvent,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (parseSessionKey(event.threadId).kind === "side") {
        return;
      }
      // Child-session events (for example OpenCode subagent sessions) carry a
      // distinct providerThreadId and must not evaluate the parent's goal. What
      // a child spends still counts toward the goal whose turn started it, even
      // when it reports between two turns.
      if (event.providerRefs?.providerThreadId !== undefined) {
        const parentGoal = managedGoals.get(event.threadId);
        // Cursor names its own session on every event. Only a child's reading
        // leaves out the context in use.
        const spent =
          event.type === "thread.token-usage.updated" && event.payload.usage.usedTokens === 0
            ? (event.payload.usage.lastUsedTokens ?? 0)
            : 0;
        if (
          spent > 0 &&
          parentGoal !== undefined &&
          parentGoal.providerInstanceId === source.instanceId &&
          event.turnId !== undefined &&
          parentGoal.turnIds.has(event.turnId)
        ) {
          yield* chargeManagedGoalForChild(source, event.threadId, parentGoal, spent);
        }
        return;
      }
      if (event.type === "thread.token-usage.updated") {
        const usedTokens = event.payload.usage.usedTokens;
        if (usedTokens > 0) {
          managedLatestContextTokens.set(event.threadId, usedTokens);
        }
      }
      const entry = managedGoals.get(event.threadId);
      const matchesEntry = entry !== undefined && entry.providerInstanceId === source.instanceId;

      if (event.type === "turn.started") {
        managedTurnRunning.set(event.threadId, {
          instanceId: source.instanceId,
          turnId: event.turnId ?? null,
        });
        if (matchesEntry && entry.awaitingTurnStart && event.turnId !== undefined) {
          bindManagedGoalToTurn(entry, event.turnId);
        }
        return;
      }

      if (event.type === "content.delta") {
        if (
          matchesEntry &&
          event.payload.streamKind === "assistant_text" &&
          entry.boundTurnId !== null &&
          event.turnId === entry.boundTurnId
        ) {
          entry.replyTail = appendManagedGoalReplyTail(entry.replyTail, event.payload.delta);
        }
        return;
      }

      if (event.type === "thread.token-usage.updated") {
        if (
          matchesEntry &&
          entry.boundTurnId !== null &&
          (event.turnId === undefined || event.turnId === entry.boundTurnId)
        ) {
          const lastUsed = event.payload.usage.lastUsedTokens;
          if (lastUsed !== undefined && lastUsed > 0) {
            entry.turnLastTokensSum += lastUsed;
          } else if (event.payload.usage.usedTokens > 0) {
            entry.turnPeakUsedTokens = Math.max(
              entry.turnPeakUsedTokens,
              event.payload.usage.usedTokens,
            );
          }
        }
        return;
      }

      if (event.type === "turn.completed" || event.type === "turn.aborted") {
        const running = managedTurnRunning.get(event.threadId);
        if (
          running !== undefined &&
          running.instanceId === source.instanceId &&
          (running.turnId === null || event.turnId === undefined || running.turnId === event.turnId)
        ) {
          managedTurnRunning.delete(event.threadId);
        }
        if (
          !matchesEntry ||
          entry.snapshot.status !== "active" ||
          entry.boundTurnId === null ||
          event.turnId === undefined ||
          event.turnId !== entry.boundTurnId
        ) {
          return;
        }
        // Consume the terminal turn once so stray or duplicate events never re-evaluate.
        entry.boundTurnId = null;
        entry.awaitingTurnStart = false;
        const nowMs = yield* Clock.currentTimeMillis;
        const createdAt = yield* nowIso;
        const turnState =
          event.type === "turn.aborted"
            ? ("interrupted" as const)
            : event.payload.state === "failed"
              ? ("failed" as const)
              : event.payload.state === "interrupted" || event.payload.state === "cancelled"
                ? event.payload.state
                : ("completed" as const);
        const evaluation = evaluateManagedGoalTurn({
          state: entry,
          turnState,
          errorMessage:
            event.type === "turn.completed" ? (event.payload.errorMessage ?? undefined) : undefined,
          usageLimit: event.type === "turn.completed" ? event.payload.usageLimit : undefined,
          nowMs,
          nowIso: createdAt,
        });
        entry.replyTail = "";
        entry.turnLastTokensSum = 0;
        entry.turnPeakUsedTokens = 0;
        if (evaluation.kind === "clear") {
          entry.revision = allocateManagedGoalRevision();
          managedGoals.delete(event.threadId);
          yield* emitManagedGoalEvent(source, event.threadId, null);
          return;
        }
        entry.snapshot = evaluation.snapshot;
        entry.roundsSinceResume = evaluation.nextRoundsSinceResume;
        entry.baselineContextTokens = evaluation.nextBaselineContextTokens;
        if (evaluation.kind === "continue") {
          entry.activeSinceMs = nowMs;
          entry.pendingPromptKind = "continue";
        } else {
          entry.activeSinceMs = null;
          entry.pendingPromptKind = null;
          entry.revision = allocateManagedGoalRevision();
        }
        yield* emitManagedGoalEvent(source, event.threadId, entry.snapshot);
        return;
      }

      if (event.type === "session.exited") {
        const running = managedTurnRunning.get(event.threadId);
        if (running !== undefined && running.instanceId === source.instanceId) {
          managedTurnRunning.delete(event.threadId);
        }
        managedLatestContextTokens.delete(event.threadId);
        if (!matchesEntry || entry.snapshot.status !== "active") {
          return;
        }
        // Keep the goal active across an intentional same-instance restart
        // (for example reloading MCP/plugin extensions or switching checkouts).
        const inFlight = startingInstancesByThread.get(event.threadId);
        const restartingSameInstance =
          inFlight !== undefined &&
          inFlight.fromInstanceId === source.instanceId &&
          inFlight.toInstanceId === source.instanceId;
        const adapter = yield* registry.getByInstance(source.instanceId).pipe(Effect.option);
        const replacedOnSameInstance =
          Option.isSome(adapter) && (yield* adapter.value.hasSession(event.threadId));
        if (restartingSameInstance || replacedOnSameInstance) {
          return;
        }
        flushManagedGoalTurnTokens(entry);
        const nowMs = yield* Clock.currentTimeMillis;
        const createdAt = yield* nowIso;
        const timeUsedSeconds = accumulateManagedGoalElapsedSeconds(entry, nowMs);
        entry.snapshot = {
          ...entry.snapshot,
          status: "paused",
          timeUsedSeconds,
          lastCheck: "Paused when session exited",
          updatedAt: createdAt,
        };
        entry.activeSinceMs = null;
        entry.boundTurnId = null;
        entry.awaitingTurnStart = false;
        entry.pendingPromptKind = null;
        entry.revision = allocateManagedGoalRevision();
        yield* emitManagedGoalEvent(source, event.threadId, entry.snapshot);
      }
    });

  // `subscribedAdapters` is our source-of-truth for "which instance adapters
  // are currently wired into the runtime event bus". It both tracks the set
  // of live subscriptions (so `reconcileInstanceSubscriptions` can diff and
  // fork only the *new* or *rebuilt* ones) and serves as the dynamic adapter
  // list consumed by `stopStaleSessionsForThread`, `listSessions`, and
  // `runStopAll` — replacing the pre-Slice-D startup snapshot so hot-added
  // instances become visible to those call sites as soon as settings edits
  // land.
  const subscribedAdapters = yield* Ref.make(
    new Map<ProviderInstanceId, ProviderAdapterShape<ProviderAdapterError>>(),
  );

  const getAdapterEntries = Ref.get(subscribedAdapters).pipe(
    Effect.map((map) => Array.from(map.entries())),
  );

  // Rebuild the map of id → adapter from the registry and fork a new event
  // subscription for every instance that is either brand new or whose adapter
  // identity changed (indicating the underlying `ProviderInstance` was torn
  // down and rebuilt by `ProviderInstanceRegistry.reconcile`). Orphaned
  // fibers for removed/replaced instances exit on their own because their
  // adapter's `streamEvents` source terminates when the old scope closes.
  const reconcileInstanceSubscriptions = Effect.gen(function* () {
    const previous = yield* Ref.get(subscribedAdapters);
    const currentIds = yield* registry.listInstances();
    const next = new Map<ProviderInstanceId, ProviderAdapterShape<ProviderAdapterError>>();
    for (const id of currentIds) {
      const adapterOption = yield* registry
        .getByInstance(id)
        .pipe(Effect.tapError(Effect.logWarning), Effect.option);
      if (Option.isNone(adapterOption)) continue;
      const adapter = adapterOption.value;
      next.set(id, adapter);
      if (previous.get(id) !== adapter) {
        yield* Stream.runForEach(adapter.streamEvents, (event) =>
          processRuntimeEvent(
            {
              instanceId: id,
              provider: adapter.provider,
            },
            event,
          ),
        ).pipe(Effect.forkScoped);
      }
    }
    yield* Ref.set(subscribedAdapters, next);
  });

  const instanceChanges = yield* registry.subscribeChanges;
  yield* reconcileInstanceSubscriptions;
  yield* Stream.runForEach(
    Stream.fromSubscription(instanceChanges),
    () => reconcileInstanceSubscriptions,
  ).pipe(Effect.forkScoped);

  /**
   * The session fence (ThreadSessionAdmission): no session of a thread that
   * is moving, moved, or having its sessions ended for a move starts or
   * recovers, whatever its key and whoever asks.
   */
  const requireAdmission = (operation: string, sessionKey: ThreadId) =>
    Effect.gen(function* () {
      const refusal = yield* admission.refusal(parseSessionKey(sessionKey).threadId);
      if (refusal !== null) return yield* toValidationError(operation, refusal);
    });

  const recoverSessionForThread = Effect.fn("recoverSessionForThread")(function* (input: {
    readonly binding: ProviderRuntimeBinding;
    readonly operation: string;
  }) {
    const bindingInstanceId = yield* requireBindingInstanceId(input.operation, input.binding);
    yield* Effect.annotateCurrentSpan({
      "provider.operation": "recover-session",
      "provider.kind": input.binding.provider,
      "provider.instance_id": bindingInstanceId,
      "provider.thread_id": input.binding.threadId,
    });
    // Brought back as an ordinary start would be: holding the key, and with
    // no early marker left to withhold the new runtime's events.
    return yield* withEarlyGate(
      input.binding.threadId,
      Effect.gen(function* () {
        // The fence is read holding the gate, so a recovery that waited on
        // it while a move began is refused (quiesceThread waits for gates).
        yield* requireAdmission(input.operation, input.binding.threadId);
        if (earlySessions.waiting(input.binding.threadId) === undefined) {
          earlySessions.forget(input.binding.threadId);
        }
        const adapter = yield* registry.getByInstance(bindingInstanceId);
        // A cursor nothing used points at a conversation that may not exist.
        // Nor one whose conversation was forgotten: the thread's next start
        // opens a new one and seeds it.
        const hasResumeCursor =
          input.binding.resumeCursor !== null &&
          input.binding.resumeCursor !== undefined &&
          !readPersistedEarlyUnused(input.binding.runtimePayload) &&
          !readPersistedHistoryOwed(input.binding.runtimePayload);
        const hasActiveSession = yield* adapter.hasSession(input.binding.threadId);
        if (hasActiveSession) {
          const activeSessions = yield* adapter.listSessions();
          const existing = activeSessions.find(
            (session) => session.threadId === input.binding.threadId,
          );
          if (existing) {
            yield* upsertSessionBinding(
              { ...existing, providerInstanceId: bindingInstanceId },
              input.binding.threadId,
            );
            yield* analytics.record("provider.session.recovered", {
              ...analyticsAgentProperties({
                provider: existing.provider,
                communityAgentId: yield* communityAgentIdOf(bindingInstanceId),
              }),
              strategy: "adopt-existing",
              hasResumeCursor: existing.resumeCursor !== undefined,
              resumeFailed: false,
            });
            return { adapter, session: existing, historyOwed: false } as const;
          }
        }

        if (!hasResumeCursor) {
          return yield* toValidationError(
            input.operation,
            `Cannot recover thread '${input.binding.threadId}' because no provider resume state is persisted.`,
          );
        }

        // A new runtime, not the early one (that one is gone): nothing early
        // about the key is left.
        earlySessions.forget(input.binding.threadId);
        earlyStartedSessions.delete(input.binding.threadId);
        const persistedCwd = readPersistedCwd(input.binding.runtimePayload);
        const persistedModelSelection = readPersistedModelSelection(input.binding.runtimePayload);

        const startBeganAtMs = yield* Clock.currentTimeMillis;
        const startBeganNanos = yield* Clock.monotonicTimeNanos;
        yield* discardOtherThreadStandby(input.binding.threadId, bindingInstanceId);
        const resumeInput = yield* withProjectInstructions({
          threadId: input.binding.threadId,
          provider: input.binding.provider,
          providerInstanceId: bindingInstanceId,
          ...(persistedCwd ? { cwd: persistedCwd, resumeCursorCwd: persistedCwd } : {}),
          ...(persistedModelSelection ? { modelSelection: persistedModelSelection } : {}),
          ...(hasResumeCursor ? { resumeCursor: input.binding.resumeCursor } : {}),
          ...(readPersistedRoomToolsRequest(input.binding.runtimePayload)
            ? { roomTools: true }
            : {}),
          ...(readPersistedStartToolFlag(input.binding.runtimePayload, "guideTools")
            ? { guideTools: true }
            : {}),
          ...(readPersistedStartToolFlag(input.binding.runtimePayload, "scheduleTools")
            ? { scheduleTools: true }
            : {}),
          ...(readPersistedStartToolFlag(input.binding.runtimePayload, "scheduledRunTools")
            ? { scheduledRunTools: true }
            : {}),
          ...(readPersistedStartToolFlag(input.binding.runtimePayload, "agentPages")
            ? { agentPages: true }
            : {}),
          ...(readPersistedStartToolFlag(input.binding.runtimePayload, "artifacts")
            ? { artifacts: true }
            : {}),
          ...(readPersistedStartToolFlag(input.binding.runtimePayload, "commandRequests")
            ? { commandRequests: true }
            : {}),
          ...(readPersistedStartToolFlag(input.binding.runtimePayload, "deviceTools")
            ? { deviceTools: true }
            : {}),
          ...(readPersistedStartToolFlag(input.binding.runtimePayload, "computerTools")
            ? { computerTools: true }
            : {}),
          // Older versions persisted false on all unattended threads. Only
          // ACP needs that choice before the first turn after recovery.
          ...(negotiatesSuggestionsAtStartup(adapter.provider) &&
          readPersistedStartFlagDisabled(input.binding.runtimePayload, "promptSuggestions")
            ? { promptSuggestions: false }
            : {}),
          runtimeMode: input.binding.runtimeMode ?? "full-access",
        });
        const resumed = yield* holdWorktree(
          persistedCwd,
          Effect.suspend(() => adapter.startSession(resumeInput)),
        );
        if (activeStandbys.get(input.binding.threadId)?.instanceId === bindingInstanceId) {
          activeStandbys.delete(input.binding.threadId);
        }
        if (resumed.provider !== adapter.provider) {
          return yield* toValidationError(
            input.operation,
            `Adapter/provider mismatch while recovering thread '${input.binding.threadId}'. Expected '${adapter.provider}', received '${resumed.provider}'.`,
          );
        }

        const startMs = yield* millisSince(startBeganNanos);
        const standby =
          resumed.standbyAdopted !== undefined ? { standbyAdopted: resumed.standbyAdopted } : {};
        turnLatency.sessionStarted(input.binding.threadId, {
          beganAtMs: startBeganAtMs,
          atMs: yield* Clock.currentTimeMillis,
          instanceId: bindingInstanceId,
          timing: { kind: "resume", startMs, ...standby },
        });
        // As after any start: a conversation it couldn't reopen owes the
        // thread's history, kept in the binding until a send carries it.
        const historyOwed = resumed.resumeFailed === true;
        yield* upsertSessionBinding(
          { ...resumed, providerInstanceId: bindingInstanceId },
          input.binding.threadId,
          historyOwed ? { historyOwed: true } : undefined,
        );
        yield* analytics.record("provider.session.recovered", {
          ...analyticsAgentProperties({
            provider: resumed.provider,
            communityAgentId: yield* communityAgentIdOf(bindingInstanceId),
          }),
          strategy: "resume-thread",
          ...standby,
          hasResumeCursor: resumed.resumeCursor !== undefined,
          resumeFailed: historyOwed,
          startMs,
        });
        return { adapter, session: resumed, historyOwed } as const;
      }),
    ).pipe(
      withMetrics({
        counter: providerSessionsTotal,
        attributes: providerMetricAttributes(input.binding.provider, {
          operation: "recover",
        }),
      }),
    );
  });

  const resolveRoutableSession = Effect.fn("resolveRoutableSession")(function* (input: {
    readonly threadId: ThreadId;
    readonly operation: string;
    readonly allowRecovery: boolean;
    /** Skip recovery when the binding's adapter cannot serve the operation. */
    readonly recoverWhen?: (adapter: ProviderAdapterShape<ProviderAdapterError>) => boolean;
  }) {
    const bindingOption = yield* directory.getBinding(input.threadId);
    const binding = Option.getOrUndefined(bindingOption);
    if (!binding) {
      return yield* toValidationError(
        input.operation,
        `Cannot route thread '${input.threadId}' because no persisted provider binding exists.`,
      );
    }
    const instanceId = yield* requireBindingInstanceId(input.operation, binding);
    const adapter = yield* registry.getByInstance(instanceId);

    const hasRequestedSession = yield* adapter.hasSession(input.threadId);
    if (hasRequestedSession) {
      return {
        adapter,
        instanceId,
        threadId: input.threadId,
        isActive: true,
      } as const;
    }

    // A side answer's runtime is never brought back: its binding does not
    // record the lockdown, so recovering it would start an unrestricted
    // session under a side key.
    if (
      !input.allowRecovery ||
      (input.recoverWhen !== undefined && !input.recoverWhen(adapter)) ||
      parseSessionKey(input.threadId).kind === "side"
    ) {
      return {
        adapter,
        instanceId,
        threadId: input.threadId,
        isActive: false,
      } as const;
    }

    const recovered = yield* recoverSessionForThread({
      binding,
      operation: input.operation,
    });
    return {
      adapter: recovered.adapter,
      instanceId,
      threadId: input.threadId,
      isActive: true,
      // Reopened without its conversation: the thread owes it its history.
      historyOwed: recovered.historyOwed,
    } as const;
  });

  const stopStaleSessionsForThread = Effect.fn("stopStaleSessionsForThread")(function* (input: {
    readonly threadId: ThreadId;
    readonly currentInstanceId: ProviderInstanceId;
  }) {
    const currentAdapters = yield* getAdapterEntries;
    yield* Effect.forEach(
      currentAdapters,
      ([instanceId, adapter]) =>
        instanceId === input.currentInstanceId
          ? Effect.void
          : Effect.gen(function* () {
              const hasSession = yield* adapter.hasSession(input.threadId);
              if (!hasSession) {
                return;
              }

              yield* adapter.stopSession(input.threadId).pipe(
                Effect.tap(() =>
                  communityAgentIdOf(instanceId).pipe(
                    Effect.flatMap((communityAgentId) =>
                      analytics.record(
                        "provider.session.stopped",
                        analyticsAgentProperties({
                          provider: adapter.provider,
                          communityAgentId,
                        }),
                      ),
                    ),
                  ),
                ),
                Effect.catchCause((cause) =>
                  Effect.logWarning("provider.session.stop-stale-failed", {
                    threadId: input.threadId,
                    provider: adapter.provider,
                    cause,
                  }),
                ),
              );
            }),
      { discard: true },
    );
  });

  // An ordinary start replaces whatever an early start left, holding the key
  // while it starts, so the adapter never starts it twice. An early start
  // already holds it.
  const startSessionWith = (threadId: ThreadId, rawInput: unknown, early: boolean) =>
    early
      ? startSessionHoldingKey(threadId, rawInput, true)
      : withEarlyGate(
          threadId,
          Effect.suspend(() => {
            earlySessions.forget(threadId);
            earlyStartedSessions.delete(threadId);
            return startSessionHoldingKey(threadId, rawInput, false);
          }),
        );

  const startSessionHoldingKey = Effect.fn("startSession")(function* (
    threadId: ThreadId,
    rawInput: unknown,
    early: boolean,
  ) {
    const parsed = yield* decodeInputOrValidationError({
      operation: "ProviderService.startSession",
      schema: ProviderSessionStartInput,
      payload: rawInput,
    });
    yield* requireAdmission("ProviderService.startSession", threadId);

    const resolvedInstanceId = yield* requireBindingInstanceId(
      "ProviderService.startSession",
      parsed,
    );
    let metricProvider = parsed.provider ?? String(resolvedInstanceId);
    yield* Effect.annotateCurrentSpan({
      "provider.operation": "start-session",
      "provider.instance_id": resolvedInstanceId,
      "provider.thread_id": threadId,
      "provider.runtime_mode": parsed.runtimeMode,
    });
    return yield* Effect.gen(function* () {
      const instanceInfo = yield* registry.getInstanceInfo(resolvedInstanceId);
      const resolvedProvider = instanceInfo.driverKind;
      metricProvider = resolvedProvider;
      if (parsed.provider !== undefined && parsed.provider !== resolvedProvider) {
        return yield* toValidationError(
          "ProviderService.startSession",
          `Provider instance '${resolvedInstanceId}' belongs to driver '${resolvedProvider}', not '${parsed.provider}'.`,
        );
      }
      const input = {
        ...parsed,
        threadId,
        provider: resolvedProvider,
      };
      if (!instanceInfo.enabled) {
        return yield* toValidationError(
          "ProviderService.startSession",
          `Provider instance '${resolvedInstanceId}' is disabled in Threadlines settings.`,
        );
      }
      const persistedBinding = Option.getOrUndefined(yield* directory.getBinding(threadId));
      const persistedModelSelection = readPersistedModelSelection(persistedBinding?.runtimePayload);
      // A saved resume cursor belongs to the conversation history, not to
      // one instance: another instance that reads the same history (an
      // extra account on the same main folder) resumes it too, even after
      // the thread's session stopped or the server restarted.
      const persistedInstanceId = persistedBinding?.providerInstanceId;
      const persistedSharesHistory =
        persistedInstanceId !== undefined &&
        (persistedInstanceId === resolvedInstanceId ||
          (yield* registry.getInstanceInfo(persistedInstanceId).pipe(
            Effect.map(
              (persistedInfo) =>
                persistedInfo.driverKind === instanceInfo.driverKind &&
                persistedInfo.continuationIdentity.continuationKey ===
                  instanceInfo.continuationIdentity.continuationKey,
            ),
            Effect.orElseSucceed(() => false),
          )));
      const persistedCursorUsable =
        persistedSharesHistory && !readPersistedEarlyUnused(persistedBinding?.runtimePayload);
      // A forgotten conversation is never reopened, whoever passes its cursor.
      const historyOwed =
        persistedSharesHistory && readPersistedHistoryOwed(persistedBinding?.runtimePayload);
      const effectiveResumeCursor = historyOwed
        ? undefined
        : (input.resumeCursor ??
          (persistedCursorUsable ? persistedBinding?.resumeCursor : undefined));
      // Started with no history of its own: the thread seeds its next message
      // (a start handed a seed carries it already).
      const owesHistorySeed =
        historyOwed && input.contextSeed === undefined && input.forkFrom === undefined;
      const persistedCwd = persistedSharesHistory
        ? readPersistedCwd(persistedBinding?.runtimePayload)
        : undefined;
      const effectiveCwd = input.cwd ?? persistedCwd;
      const resumeCursorCwd =
        effectiveResumeCursor !== undefined &&
        effectiveResumeCursor !== null &&
        persistedCwd !== undefined &&
        (input.resumeCursor === undefined ||
          input.resumeCursor === null ||
          (persistedBinding?.resumeCursor !== undefined &&
            (input.resumeCursor === persistedBinding.resumeCursor ||
              (readResumeCursorIdentity(input.resumeCursor) !== undefined &&
                readResumeCursorIdentity(input.resumeCursor) ===
                  readResumeCursorIdentity(persistedBinding.resumeCursor)))))
          ? persistedCwd
          : undefined;
      yield* Effect.annotateCurrentSpan({
        "provider.kind": resolvedProvider,
        "provider.resume_cursor.source":
          input.resumeCursor !== undefined
            ? "request"
            : effectiveResumeCursor !== undefined && persistedSharesHistory
              ? "persisted"
              : "none",
        "provider.resume_cursor.present": effectiveResumeCursor !== undefined,
        "provider.cwd.source":
          input.cwd !== undefined
            ? "request"
            : effectiveCwd !== undefined && persistedSharesHistory
              ? "persisted"
              : "none",
        "provider.cwd.effective": effectiveCwd ?? "",
      });
      const adapter = yield* registry.getByInstance(resolvedInstanceId);
      // Enforce resumePolicy: "required" when a caller explicitly asked for an
      // exact resume (or a resume-only early start) and no usable cursor
      // survived (for example, historyOwed cleared it or none was saved).
      const requiresUsableCursor =
        input.resumePolicy === "required" ||
        (early && adapter.capabilities.earlySessionStart === "resume-only");
      if (requiresUsableCursor && effectiveResumeCursor === undefined) {
        return yield* new ProviderAdapterRequestError({
          provider: resolvedProvider,
          method: "session/start",
          detail: `Cannot resume thread '${threadId}' without a usable resume cursor.`,
        });
      }
      const startBeganAtMs = yield* Clock.currentTimeMillis;
      const startBeganNanos = yield* Clock.monotonicTimeNanos;
      // The cursor the adapter gets is the one decided above, never the
      // caller's as given: a forgotten conversation's must not get through.
      const { resumeCursor: _requestedCursor, ...rawStartInput } = input;
      // Attach the source binding's persisted ACP resume cursor on native forks so
      // ACP adapters can verify turn boundaries even after a server restart. Always
      // strip any caller-supplied cursor and derive it from the persisted binding
      // so stale cursors or `historyOwed` bindings cannot slip through.
      let forkFromWithCursor = rawStartInput.forkFrom;
      let forkSourceCwd: string | undefined;
      if (forkFromWithCursor !== undefined) {
        const { sourceResumeCursor: _ignoredSourceCursor, ...cleanForkFrom } = forkFromWithCursor;
        const sourceSessionId = cleanForkFrom.providerThreadId;
        const bindings = yield* directory.listBindings().pipe(Effect.orElseSucceed(() => []));
        const matchedSource = bindings.find((binding) => {
          if (binding.providerInstanceId !== resolvedInstanceId) return false;
          if (readPersistedHistoryOwed(binding.runtimePayload)) return false;
          // ACP cursors name the conversation `sessionId`; Claude's name it
          // `resume`, and Claude reads whether its source ran in Code Mode.
          const cursor = binding.resumeCursor as {
            readonly sessionId?: unknown;
            readonly resume?: unknown;
          } | null;
          return (
            cursor !== null &&
            typeof cursor === "object" &&
            !Array.isArray(cursor) &&
            (cursor.sessionId === sourceSessionId || cursor.resume === sourceSessionId)
          );
        });
        forkSourceCwd =
          matchedSource !== undefined ? readPersistedCwd(matchedSource.runtimePayload) : undefined;
        forkFromWithCursor =
          matchedSource !== undefined && matchedSource.resumeCursor !== null
            ? {
                ...cleanForkFrom,
                sourceResumeCursor: matchedSource.resumeCursor,
              }
            : cleanForkFrom;
      }
      const startInput =
        forkFromWithCursor !== undefined
          ? { ...rawStartInput, forkFrom: forkFromWithCursor }
          : rawStartInput;
      const inFlightHandoff = {
        fromInstanceId: persistedBinding?.providerInstanceId,
        toInstanceId: resolvedInstanceId,
      } as const;
      const { sessionWithInstance, sessionStart } = yield* Effect.gen(function* () {
        yield* Effect.sync(() => {
          bumpHandoffEpoch(threadId);
          startingInstancesByThread.set(threadId, inFlightHandoff);
        });
        yield* discardOtherThreadStandby(threadId, resolvedInstanceId);
        const adapterInput = yield* withProjectInstructions({
          ...startInput,
          providerInstanceId: resolvedInstanceId,
          ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
          ...(effectiveResumeCursor !== undefined ? { resumeCursor: effectiveResumeCursor } : {}),
          ...(resumeCursorCwd !== undefined ? { resumeCursorCwd } : {}),
          ...(forkSourceCwd !== undefined ? { forkSourceCwd } : {}),
          // An early start reopens the conversation or fails: starting it fresh
          // instead is left to the ordinary start, which tells the thread.
          ...(early &&
          (effectiveResumeCursor !== undefined ||
            adapter.capabilities.earlySessionStart === "resume-only")
            ? { resumePolicy: "required" as const }
            : {}),
          ...(early ? { speculativeEarlyStart: true as const } : {}),
        });
        // Until the session is listed, nothing else shows the folder is in use.
        const session = yield* holdWorktree(
          effectiveCwd ?? startInput.cwd,
          Effect.suspend(() => adapter.startSession(adapterInput)),
        );
        // Release any standby that this start adopted or discarded (never drop
        // a cwd-scoped pool entry that belonged to a different checkout).
        if (activeStandbys.get(threadId)?.instanceId === resolvedInstanceId) {
          activeStandbys.delete(threadId);
        }
        const poolEntry = activeStandbys.get(`pool:${resolvedInstanceId}`);
        if (poolEntry !== undefined && poolStandbyMatchesStart(poolEntry, input.cwd)) {
          activeStandbys.delete(`pool:${resolvedInstanceId}`);
        }

        if (session.provider !== adapter.provider) {
          return yield* toValidationError(
            "ProviderService.startSession",
            `Adapter/provider mismatch: requested '${adapter.provider}', received '${session.provider}'.`,
          );
        }
        const sessionStart = {
          ...(session.standbyAdopted !== undefined
            ? { standbyAdopted: session.standbyAdopted }
            : {}),
          kind: classifyProviderSessionStart({
            hasPreviousBinding: persistedBinding !== undefined,
            previousProvider: persistedBinding?.provider,
            previousInstanceId: persistedBinding?.providerInstanceId,
            nextProvider: resolvedProvider,
            nextInstanceId: resolvedInstanceId,
            hasContextSeed: input.contextSeed !== undefined,
            hasResumeCursor: effectiveResumeCursor !== undefined,
          }),
          startMs: yield* millisSince(startBeganNanos),
        };
        turnLatency.sessionStarted(threadId, {
          beganAtMs: startBeganAtMs,
          atMs: yield* Clock.currentTimeMillis,
          instanceId: resolvedInstanceId,
          timing: sessionStart,
        });
        const sessionWithInstance = {
          ...session,
          providerInstanceId: resolvedInstanceId,
          // It reopened the conversation its cursor named: the adapter took a
          // cursor and didn't report that it couldn't (resumeFailed).
          ...(effectiveResumeCursor !== undefined &&
          effectiveResumeCursor !== null &&
          session.resumeFailed !== true
            ? { resumed: true }
            : {}),
          ...(owesHistorySeed ? { resumeFailed: true } : {}),
        };

        yield* stopStaleSessionsForThread({
          threadId,
          currentInstanceId: resolvedInstanceId,
        });
        // A fresh early start's conversation exists only once something uses
        // it; until then a later start must not try to resume it.
        const fresh =
          effectiveResumeCursor === undefined &&
          input.contextSeed === undefined &&
          input.forkFrom === undefined;
        yield* upsertSessionBinding(sessionWithInstance, threadId, {
          modelSelection: input.modelSelection,
          earlyUnused: early && fresh,
          // Owed until a send carries it: the forgotten conversation's, the
          // seed this start handed over (an adapter may hold it until a send),
          // or the history of a conversation the adapter couldn't reopen.
          ...(historyOwed || input.contextSeed !== undefined || session.resumeFailed === true
            ? { historyOwed: true }
            : {}),
          startedWith: {
            guideTools: input.guideTools === true,
            scheduleTools: input.scheduleTools === true,
            scheduledRunTools: input.scheduledRunTools === true,
            agentPages: input.agentPages === true,
            artifacts: input.artifacts === true,
            commandRequests: input.commandRequests === true,
            deviceTools: input.deviceTools === true,
            computerTools: input.computerTools === true,
            promptSuggestions: input.promptSuggestions !== false,
          },
        });
        return { sessionWithInstance, sessionStart } as const;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (startingInstancesByThread.get(threadId) === inFlightHandoff) {
              startingInstancesByThread.delete(threadId);
              lastHandoffByThread.set(threadId, inFlightHandoff);
              bumpHandoffEpoch(threadId);
            }
          }),
        ),
      );
      yield* analytics.record("provider.session.started", {
        ...analyticsAgentProperties({
          provider: sessionWithInstance.provider,
          communityAgentId: instanceInfo.communityAgentId,
        }),
        sessionStartKind: sessionStart.kind,
        ...(sessionStart.standbyAdopted !== undefined
          ? { standbyAdopted: sessionStart.standbyAdopted }
          : {}),
        startMs: sessionStart.startMs,
        previousProvider: persistedBinding?.provider ?? "none",
        providerChanged:
          persistedBinding !== undefined &&
          (persistedBinding.provider !== resolvedProvider ||
            persistedBinding.providerInstanceId !== resolvedInstanceId),
        modelChanged:
          persistedModelSelection?.model !== undefined &&
          input.modelSelection?.model !== undefined &&
          persistedModelSelection.model !== input.modelSelection.model,
        hasContextSeed: input.contextSeed !== undefined,
        ...analyticsModelProperties({
          model: input.modelSelection?.model,
          provider: resolvedProvider,
        }),
        ...analyticsModelProperties({
          model: persistedModelSelection?.model,
          provider: persistedBinding?.provider,
          prefix: "previous",
        }),
        runtimeMode: input.runtimeMode,
        early,
        hasResumeCursor: sessionWithInstance.resumeCursor !== undefined,
        hasCwd: typeof effectiveCwd === "string" && effectiveCwd.trim().length > 0,
        hasModel:
          typeof input.modelSelection?.model === "string" &&
          input.modelSelection.model.trim().length > 0,
      });

      return sessionWithInstance;
    }).pipe(
      withMetrics({
        counter: providerSessionsTotal,
        attributes: () =>
          providerMetricAttributes(metricProvider, {
            operation: "start",
          }),
      }),
    );
  });

  const startSession: ProviderServiceShape["startSession"] = (threadId, rawInput) =>
    startSessionWith(threadId, rawInput, false);

  const earlyTargetKey = (input: Parameters<ProviderServiceShape["startEarlySession"]>[1]) =>
    [
      input.providerInstanceId,
      input.cwd ?? "",
      input.runtimeMode,
      input.interactionMode ?? "",
      input.modelSelection?.model ?? "",
    ].join("\u0000");

  // Focus and typing must agree about which saved conversation Send
  // can reopen, including accounts with a shared continuation identity.
  const earlyResumeCursor = (
    threadId: ThreadId,
    input: Parameters<ProviderServiceShape["startEarlySession"]>[1],
    instanceInfo: Effect.Success<ReturnType<typeof registry.getInstanceInfo>> | undefined,
  ) =>
    Effect.gen(function* () {
      const persistedBinding = Option.getOrUndefined(
        yield* directory.getBinding(threadId).pipe(Effect.orElseSucceed(() => Option.none())),
      );
      const persistedInstanceId = persistedBinding?.providerInstanceId;
      const persistedSharesHistory =
        instanceInfo !== undefined &&
        persistedInstanceId !== undefined &&
        (persistedInstanceId === input.providerInstanceId ||
          (yield* registry.getInstanceInfo(persistedInstanceId).pipe(
            Effect.map(
              (persistedInfo) =>
                persistedInfo.driverKind === instanceInfo.driverKind &&
                persistedInfo.continuationIdentity.continuationKey ===
                  instanceInfo.continuationIdentity.continuationKey,
            ),
            Effect.orElseSucceed(() => false),
          )));
      const historyOwed =
        persistedSharesHistory && readPersistedHistoryOwed(persistedBinding?.runtimePayload);
      const persistedCursorUsable =
        persistedSharesHistory && !readPersistedEarlyUnused(persistedBinding?.runtimePayload);
      return historyOwed
        ? undefined
        : (input.resumeCursor ??
            (persistedCursorUsable ? persistedBinding?.resumeCursor : undefined));
    });

  const startEarlySession: ProviderServiceShape["startEarlySession"] = Effect.fn(
    "startEarlySession",
  )(function* (threadId, input) {
    const adapterOption = yield* registry
      .getByInstance(input.providerInstanceId)
      .pipe(Effect.option);
    const earlyMode = Option.isSome(adapterOption)
      ? adapterOption.value.capabilities.earlySessionStart
      : undefined;
    if (earlyMode !== "supported" && earlyMode !== "resume-only") {
      return "unsupported" as const;
    }
    // Resume-only early starts only run when the thread has a usable resume
    // cursor (never for brand-new threads or threads whose history is owed).
    if (earlyMode === "resume-only") {
      const instanceInfo = Option.getOrUndefined(
        yield* registry.getInstanceInfo(input.providerInstanceId).pipe(Effect.option),
      );
      const cursor = yield* earlyResumeCursor(threadId, input, instanceInfo);
      if (cursor === undefined) {
        return "unsupported" as const;
      }
    }
    const targetKey = earlyTargetKey(input);
    // If a waiting early session was started for a different mode/model/target
    // (for example, the user toggled Plan mode after typing), retire and stop
    // it cleanly without blocking early starts, then start the replacement.
    const existingWaiting = earlySessions.waiting(threadId);
    if (existingWaiting !== undefined && existingWaiting.targetKey !== targetKey) {
      const stopGate = yield* Deferred.make<void>();
      const plan = yield* Effect.sync(() =>
        giveUpEarlySession(threadId, stopGate, { block: false }),
      );
      if (plan !== undefined) {
        yield* stopGivenUpEarlySession(threadId, plan, "target_changed");
      }
    }
    // Renew an existing matching waiting early session immediately without
    // evicting another thread's standby.
    if (existingWaiting !== undefined && existingWaiting.targetKey === targetKey) {
      const nowMs = yield* Clock.currentTimeMillis;
      const renewal = earlySessions.reserve(threadId, {
        instanceId: input.providerInstanceId,
        cwd: input.cwd,
        targetKey,
        nowMs,
      });
      if (renewal === "renewed") {
        return renewal;
      }
    }
    // One being stopped unused can start again once it's gone.
    if (earlySessions.isEarly(threadId) && earlySessions.waiting(threadId) === undefined) {
      yield* awaitEarlyGate(threadId);
    }
    if (
      earlySessions.waiting(threadId) === undefined &&
      earlySessions.waitingCount() >= EARLY_SESSION_LIMIT
    ) {
      return "limit" as const;
    }
    const nowMs = yield* Clock.currentTimeMillis;
    yield* pruneExpiredStandbys(nowMs);
    // Transfer any standby slot this early start will actually adopt (thread
    // slot, process pool, or matching-cwd pool); a mismatched cwd pool stays
    // counted so budget eviction discards it cleanly instead of leaking a 3rd.
    yield* discardOtherThreadStandby(threadId, input.providerInstanceId);
    if (activeStandbys.get(threadId)?.instanceId === input.providerInstanceId) {
      activeStandbys.delete(threadId);
    }
    const poolSlotKey = `pool:${input.providerInstanceId}`;
    const poolEntry = activeStandbys.get(poolSlotKey);
    if (poolEntry !== undefined && poolStandbyMatchesStart(poolEntry, input.cwd)) {
      activeStandbys.delete(poolSlotKey);
    }
    yield* evictOldestStandbyForBudget();
    // Set when the start returns.
    let started: ProviderSession | undefined;
    let settled = false;
    // Ends the start, once, while the gate still holds: a start that failed,
    // was interrupted, or was given up or stopped meanwhile leaves nothing
    // running behind it. Stopped through the instance it started on, which
    // the saved binding may not name yet.
    const settle = (gate: Deferred.Deferred<void>) =>
      Effect.suspend(() => {
        if (settled) return Effect.void;
        settled = true;
        earlyStartRuns.delete(threadId);
        if (started !== undefined && earlySessions.waiting(threadId) !== undefined) {
          // Let go in the same step as the check: one giving it up from now
          // on finds the key free and stops the runtime itself.
          if (earlyGates.get(threadId) === gate) earlyGates.delete(threadId);
          return Deferred.succeed(gate, undefined).pipe(Effect.asVoid);
        }
        // Kept retired, so the stopping runtime's last events stay withheld.
        earlySessions.retire(threadId);
        earlyStartedSessions.delete(threadId);
        return registry.getByInstance(input.providerInstanceId).pipe(
          Effect.flatMap((adapter) =>
            adapter
              .hasSession(threadId)
              .pipe(
                Effect.flatMap((hasSession) =>
                  hasSession ? adapter.stopSession(threadId) : Effect.void,
                ),
              ),
          ),
          Effect.ignoreCause({ log: false }),
          Effect.ensuring(releaseEarlyGate(threadId, gate)),
        );
      });
    // Reserving, taking the gate and forking happen as one step: an
    // interrupt between them would leave the gate held with no start to
    // release it. The start itself stays interruptible.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        // An ordinary start or a recovery holds the key: the agent is
        // starting anyway.
        if (earlyGates.has(threadId) && earlySessions.waiting(threadId) === undefined) {
          return "busy" as const;
        }
        const reservation = earlySessions.reserve(threadId, {
          instanceId: input.providerInstanceId,
          cwd: input.cwd,
          targetKey,
          nowMs,
        });
        if (reservation === "mismatch") {
          return "busy" as const;
        }
        if (reservation !== "reserved") {
          return reservation;
        }
        // Gate held before this returns: the caller's next step (a turn start
        // right behind it) already finds the start and waits for it.
        earlyGates.set(threadId, gate);
        const fiber = yield* restore(
          startSessionWith(threadId, input, true).pipe(
            Effect.timeoutOrElse({
              // A message can arrive while Codex is still loading project instructions.
              duration:
                Option.isSome(adapterOption) && adapterOption.value.provider === "codex"
                  ? Duration.seconds(320)
                  : EARLY_SESSION_START_TIMEOUT,
              orElse: () =>
                Effect.fail(
                  toValidationError(
                    "ProviderService.startEarlySession",
                    "The early start took too long.",
                  ),
                ),
            }),
            Effect.tap((session) =>
              Effect.sync(() => {
                started = session;
                earlySessions.started(threadId, session.createdAt);
                if (earlySessions.waiting(threadId) !== undefined) {
                  earlyStartedSessions.set(threadId, session);
                }
              }),
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.void
                : Effect.logInfo("provider service early start failed", {
                    threadId,
                    cause: Cause.pretty(cause),
                  }),
            ),
          ),
        ).pipe(Effect.ensuring(settle(gate)), Effect.forkIn(serviceScope));
        // A stop that interrupts the fiber before it ever ran still settles,
        // through the run's own clean-up.
        if (!settled) {
          earlyStartRuns.set(threadId, { fiber, settle: settle(gate) });
        }
        return "started" as const;
      }),
    );
  });

  const warmUpStandby: NonNullable<ProviderServiceShape["warmUpStandby"]> = (threadId, input) =>
    Effect.gen(function* () {
      const instanceInfo = Option.getOrUndefined(
        yield* registry.getInstanceInfo(input.providerInstanceId).pipe(Effect.option),
      );
      if (!instanceInfo?.enabled) {
        return;
      }
      if (
        earlySessions.isBlocked(input.providerInstanceId, input.cwd) ||
        (input.projectCwd !== undefined &&
          earlySessions.isBlocked(input.providerInstanceId, input.projectCwd))
      ) {
        return;
      }
      if (input.poolOnly !== true && earlySessions.waiting(threadId) !== undefined) {
        return;
      }
      const adapterOption = yield* registry
        .getByInstance(input.providerInstanceId)
        .pipe(Effect.option);
      if (Option.isNone(adapterOption) || adapterOption.value.warmUpStandby === undefined) {
        return;
      }
      const adapter = adapterOption.value;
      const warmUpAdapterStandby = adapter.warmUpStandby;
      if (warmUpAdapterStandby === undefined) {
        return;
      }
      const poolScope = adapter.standbyPoolScope ?? "thread";
      if (adapter.discardStandby !== undefined) {
        if (input.poolOnly === true && poolScope === "thread") {
          return;
        }
        if (poolScope !== "process" && !input.cwd?.trim()) {
          return;
        }
      }
      // Claude can claim only fresh chats. Skip resumed chats before
      // taking a slot that could evict another thread's usable standby.
      const cursor =
        input.poolOnly !== true &&
        (adapter.provider === "claudeAgent" || adapter.provider === "codex")
          ? yield* earlyResumeCursor(threadId, input, instanceInfo)
          : undefined;
      if (adapter.provider === "claudeAgent" && cursor !== undefined) return;

      // Prepare project instructions BEFORE reserving a budget slot so another
      // thread cannot evict our reservation before the adapter starts the child.
      const warmInput =
        input.poolOnly === true
          ? {
              ...input,
              threadId,
              providerInstanceId: input.providerInstanceId,
              poolOnly: true as const,
            }
          : yield* withProjectInstructions({
              ...input,
              ...(cursor !== undefined ? { resumeCursor: cursor } : {}),
              threadId,
              providerInstanceId: input.providerInstanceId,
            });
      if (
        earlySessions.isBlocked(input.providerInstanceId, input.cwd) ||
        (input.projectCwd !== undefined &&
          earlySessions.isBlocked(input.providerInstanceId, input.projectCwd))
      ) {
        return;
      }
      if (input.poolOnly !== true && earlySessions.waiting(threadId) !== undefined) {
        return;
      }
      // Process-holding adapters declare `discardStandby` and count against
      // the server-wide `EARLY_SESSION_LIMIT` budget; lightweight metadata /
      // shared-server warmers (Pi, OpenCode) do not hold per-thread
      // child processes and still respect blocked-checkout checks above.
      if (adapter.discardStandby !== undefined) {
        const isPooled = poolScope === "process" || poolScope === "cwd";
        const nowMs = yield* Clock.currentTimeMillis;
        yield* pruneExpiredStandbys(nowMs);
        const slotKey = isPooled ? `pool:${input.providerInstanceId}` : threadId;
        const existingSlot = activeStandbys.get(slotKey);
        if (existingSlot !== undefined) {
          if (existingSlot.instanceId !== input.providerInstanceId) {
            yield* evictStandbyEntry(slotKey, existingSlot);
          } else {
            existingSlot.lastSignalAtMs = nowMs;
            existingSlot.cwd = input.cwd;
            existingSlot.warmedByThreadId = input.poolOnly === true ? undefined : threadId;
            activeStandbys.delete(slotKey);
            activeStandbys.set(slotKey, existingSlot);
          }
        }
        if (!activeStandbys.has(slotKey)) {
          const hasBudget = yield* evictOldestStandbyForBudget(slotKey);
          if (!hasBudget) {
            return;
          }
          activeStandbys.set(slotKey, {
            instanceId: input.providerInstanceId,
            discardKey: isPooled ? "pool" : threadId,
            poolScope,
            cwd: input.cwd,
            warmedByThreadId: input.poolOnly === true ? undefined : threadId,
            lastSignalAtMs: nowMs,
          });
        }
      }
      yield* holdWorktree(
        input.cwd,
        Effect.suspend(() => warmUpAdapterStandby(warmInput)),
      );
    }).pipe(Effect.ignoreCause({ log: false }));

  const discardStandbysForCwd: NonNullable<ProviderServiceShape["discardStandbysForCwd"]> = (
    cwd,
    options,
  ) =>
    Effect.gen(function* () {
      const targetCanonical = yield* canonicalCwd(cwd);
      if (targetCanonical === undefined) {
        return;
      }
      const keepThreadId = options?.keepThreadId;
      const toEvict: Array<readonly [string, ActiveStandbyEntry]> = [];
      const snapshot = Array.from(activeStandbys.entries());
      for (const [slotKey, entry] of snapshot) {
        if (entry.poolScope === "process") {
          continue;
        }
        const entryCanonical = yield* canonicalCwd(entry.cwd);
        if (entryCanonical !== targetCanonical) {
          continue;
        }
        if (keepThreadId !== undefined) {
          if (entry.poolScope === "cwd") {
            continue;
          }
          const matchesClaimant =
            sessionKeyThreadId(slotKey as ThreadId) === keepThreadId ||
            (entry.warmedByThreadId !== undefined &&
              sessionKeyThreadId(entry.warmedByThreadId) === keepThreadId);
          if (matchesClaimant) {
            continue;
          }
        }
        toEvict.push([slotKey, entry] as const);
      }
      yield* Effect.forEach(
        toEvict,
        ([slotKey, entry]) => evictStandbyEntry(slotKey, entry, { awaitInterrupt: true }),
        { concurrency: "unbounded", discard: true },
      );
      // When retiring/deleting a folder (not claiming it), release any
      // per-directory caches and watchers (Cursor SDK prewarm leases, OpenCode
      // directory catalogs) across all registered adapters.
      if (keepThreadId === undefined) {
        const instanceIds = yield* registry
          .listInstances()
          .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ProviderInstanceId>));
        yield* Effect.forEach(
          instanceIds,
          (instanceId) =>
            registry.getByInstance(instanceId).pipe(
              Effect.flatMap((adapter) =>
                adapter.releaseCwdCache !== undefined
                  ? adapter.releaseCwdCache(cwd).pipe(Effect.ignore)
                  : Effect.void,
              ),
              Effect.ignore,
            ),
          { concurrency: "unbounded", discard: true },
        );
      }
    }).pipe(Effect.ignoreCause({ log: false }));

  const adoptEarlySession: ProviderServiceShape["adoptEarlySession"] = (threadId) =>
    Effect.gen(function* () {
      // A stopped turn gives up the launch it was waiting for. A later start
      // can reuse this key, so only interrupt the run we found on entry.
      const run = earlyStartRuns.get(threadId);
      yield* awaitEarlyGate(threadId).pipe(
        Effect.onInterrupt(() =>
          run && earlyStartRuns.get(threadId) === run ? endEarlyStartRun(threadId) : Effect.void,
        ),
      );
      const session = earlyStartedSessions.get(threadId);
      earlyStartedSessions.delete(threadId);
      const held = earlySessions.adopt(threadId);
      if (held === undefined) {
        return undefined;
      }
      const binding = Option.getOrUndefined(
        yield* directory.getBinding(threadId).pipe(Effect.orElseSucceed(() => Option.none())),
      );
      if (binding !== undefined && readPersistedEarlyUnused(binding.runtimePayload)) {
        yield* directory
          .upsert({
            threadId,
            provider: binding.provider,
            ...(binding.providerInstanceId !== undefined
              ? { providerInstanceId: binding.providerInstanceId }
              : {}),
            runtimePayload: { earlyUnused: false },
          })
          .pipe(Effect.ignoreCause({ log: true }));
      }
      // What it said while it waited reaches the thread now it is the thread's.
      yield* Effect.forEach(held, deliverRuntimeEvent, { discard: true });
      return session;
    });

  const isEarlySession: ProviderServiceShape["isEarlySession"] = (threadId) =>
    Effect.sync(() => earlySessions.isEarly(threadId));

  const earlyStartInFlight: ProviderServiceShape["earlyStartInFlight"] = (threadId) =>
    Effect.sync(() => {
      const entry = earlySessions.waiting(threadId);
      return entry?.phase === "starting" ? ProviderInstanceId.make(entry.instanceId) : undefined;
    });

  const recordEarlySessionUnused = (
    entry: { readonly instanceId: string; readonly startedAtMs: number },
    reason: EarlySessionEndReason,
  ) =>
    Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const agent = yield* registry.getInstanceInfo(entry.instanceId as ProviderInstanceId).pipe(
        Effect.map((info) => ({
          provider: info.driverKind,
          communityAgentId: info.communityAgentId,
        })),
        Effect.orElseSucceed(() => ({ provider: "unknown", communityAgentId: undefined })),
      );
      yield* Effect.logInfo("provider service stopped an unused early session", { reason });
      yield* analytics.record("provider.session.early_unused", {
        ...analyticsAgentProperties(agent),
        reason,
        ageMs: Math.max(0, nowMs - entry.startedAtMs),
      });
    });

  // Stops an early session nobody used, while its key's gate is held. Its
  // entry stays retired, so the stopping runtime's last events are ignored.
  const stopUnusedEarlySession = (
    threadId: ThreadId,
    entry: { readonly id: number; readonly instanceId: string; readonly startedAtMs: number },
    reason: EarlySessionEndReason,
  ) =>
    Effect.gen(function* () {
      const live = (yield* listSessions()).find((session) => session.threadId === threadId);
      // Only this start's runtime: the key may have started again since.
      const generation = earlySessions.entryOf(threadId, entry.id)?.generation;
      if (live !== undefined && generation !== undefined && live.createdAt === generation) {
        yield* stopSessionCore({ threadId }).pipe(Effect.ignoreCause({ log: true }));
      }
      yield* recordEarlySessionUnused(entry, reason);
    });

  /**
   * Gives up the key's waiting early session in one step, so no use can
   * adopt it afterwards. When `block` is true (default), also blocks early
   * starts in its checkout: what it did on its own would happen again on the
   * next one. Says how its runtime is to be stopped: by the start still
   * running (which cleans up behind itself once ended), under `gate` (taken
   * now when nothing holds the key), or once whatever holds the key (a
   * recovery, an ordinary start) lets go.
   */
  const giveUpEarlySession = (
    threadId: ThreadId,
    gate: Deferred.Deferred<void>,
    options?: { readonly block?: boolean },
  ) => {
    const retired = earlySessions.retire(threadId);
    if (retired === undefined) return undefined;
    if (options?.block !== false) {
      earlySessions.block(retired.instanceId, retired.cwd);
    }
    earlyStartedSessions.delete(threadId);
    if (earlyStartRuns.has(threadId)) return { retired, stop: "end-start" as const };
    if (earlyGates.has(threadId)) return { retired, stop: "after-holder" as const };
    earlyGates.set(threadId, gate);
    return { retired, stop: "holding" as const, gate };
  };

  /** Stops what a given-up early session left (see `giveUpEarlySession`). */
  const stopGivenUpEarlySession = (
    threadId: ThreadId,
    plan: NonNullable<ReturnType<typeof giveUpEarlySession>>,
    reason: EarlySessionEndReason,
  ) => {
    switch (plan.stop) {
      case "end-start":
        return endEarlyStartRun(threadId).pipe(
          Effect.andThen(recordEarlySessionUnused(plan.retired, reason)),
        );
      case "holding":
        return stopUnusedEarlySession(threadId, plan.retired, reason).pipe(
          Effect.ensuring(releaseEarlyGate(threadId, plan.gate)),
        );
      case "after-holder":
        return withEarlyGate(threadId, stopUnusedEarlySession(threadId, plan.retired, reason));
    }
  };

  const abandonEarlySession: ProviderServiceShape["abandonEarlySession"] = (input) =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const plan = yield* Effect.sync(() => giveUpEarlySession(input.threadId, gate));
      if (plan !== undefined) {
        yield* stopGivenUpEarlySession(input.threadId, plan, input.reason);
      }
    });

  /**
   * An early runtime isn't its thread's until something uses it,
   * so nothing it says reaches any consumer:
   * the thread, its checkpoints, sleep. Its warnings are held for the thread
   * until it is used. One that starts work or asks the user something on its
   * own is stopped, and isn't started early in that checkout again. Returns
   * whether `event` was withheld.
   */
  const withholdEarlyRuntimeEvent = (event: ProviderRuntimeEvent): Effect.Effect<boolean> =>
    Effect.suspend(() => {
      const sessionKey = event.threadId;
      if (!earlySessions.isEarly(sessionKey)) {
        return Effect.succeed(false);
      }
      if (event.type === "runtime.warning") {
        earlySessions.hold(sessionKey, event);
        return Effect.succeed(true);
      }
      if (
        event.type !== "turn.started" &&
        event.type !== "request.opened" &&
        event.type !== "user-input.requested"
      ) {
        return Effect.succeed(true);
      }
      // Given up before this returns: a message sent right now must not
      // adopt a runtime whose question nobody saw.
      return Deferred.make<void>().pipe(
        Effect.flatMap((gate) => {
          const plan = giveUpEarlySession(sessionKey, gate);
          if (plan === undefined) return Effect.void;
          return Effect.logInfo("provider service stopping an early agent working alone", {
            threadId: sessionKey,
            eventType: event.type,
          }).pipe(
            Effect.andThen(
              stopGivenUpEarlySession(
                sessionKey,
                plan,
                event.type === "turn.started" ? "turn_started" : "asked_user",
              ).pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(serviceScope)),
            ),
          );
        }),
        Effect.as(true),
      );
    });

  const expireUnusedEarlySessions = Effect.gen(function* () {
    const expired = earlySessions.expired(yield* Clock.currentTimeMillis);
    for (const candidate of expired) {
      const threadId = ThreadId.make(candidate.sessionKey);
      const gate = yield* Deferred.make<void>();
      const nowMs = yield* Clock.currentTimeMillis;
      // Checked again as it is taken: typing may have renewed it since.
      const entry = yield* Effect.sync(() => {
        if (earlyGates.has(threadId) || !earlySessions.isExpired(threadId, nowMs)) {
          return undefined;
        }
        const retired = earlySessions.retire(threadId);
        if (retired !== undefined) {
          earlyStartedSessions.delete(threadId);
          earlyGates.set(threadId, gate);
        }
        return retired;
      });
      if (entry !== undefined) {
        yield* stopUnusedEarlySession(threadId, entry, "idle").pipe(
          Effect.ensuring(releaseEarlyGate(threadId, gate)),
        );
      }
    }
  });

  const listExternalThreads: ProviderServiceShape["listExternalThreads"] = Effect.fn(
    "listExternalThreads",
  )(function* (rawInput) {
    const input = yield* decodeInputOrValidationError({
      operation: "ProviderService.listExternalThreads",
      schema: ProviderExternalThreadListInput,
      payload: rawInput,
    });
    const instanceInfo = yield* registry.getInstanceInfo(input.providerInstanceId);
    if (!instanceInfo.enabled) {
      return yield* toValidationError(
        "ProviderService.listExternalThreads",
        `Provider instance '${input.providerInstanceId}' is disabled.`,
      );
    }
    const adapter = yield* registry.getByInstance(input.providerInstanceId);
    if (!adapter.listExternalThreads) {
      return yield* toValidationError(
        "ProviderService.listExternalThreads",
        `Provider '${instanceInfo.driverKind}' does not expose external conversations.`,
      );
    }

    const [page, bindings] = yield* Effect.all([
      adapter.listExternalThreads(input),
      directory.listBindings(),
    ]);
    const linkedProviderThreadIds = new Set(
      bindings.flatMap((binding) => {
        if (binding.providerInstanceId !== input.providerInstanceId) {
          return [];
        }
        const providerThreadId = readExternalResumeThreadId(
          instanceInfo.driverKind,
          binding.resumeCursor,
        );
        return providerThreadId ? [providerThreadId] : [];
      }),
    );

    return {
      ...page,
      data: page.data.filter(
        (candidate) => !linkedProviderThreadIds.has(candidate.providerThreadId),
      ),
    };
  });

  const readExternalThread: ProviderServiceShape["readExternalThread"] = Effect.fn(
    "readExternalThread",
  )(function* (input) {
    const providerThreadId = input.providerThreadId.trim();
    const expectedCwd = input.expectedCwd.trim();
    if (!providerThreadId || !expectedCwd) {
      return yield* toValidationError(
        "ProviderService.readExternalThread",
        "Provider thread id and expected working directory are required.",
      );
    }
    const instanceInfo = yield* registry.getInstanceInfo(input.providerInstanceId);
    if (!instanceInfo.enabled) {
      return yield* toValidationError(
        "ProviderService.readExternalThread",
        `Provider instance '${input.providerInstanceId}' is disabled.`,
      );
    }
    const adapter = yield* registry.getByInstance(input.providerInstanceId);
    if (!adapter.readExternalThread) {
      return yield* toValidationError(
        "ProviderService.readExternalThread",
        `Provider '${instanceInfo.driverKind}' does not expose external conversations.`,
      );
    }

    const bindings = yield* directory.listBindings();
    const linkedThread = bindings.find(
      (binding) =>
        binding.providerInstanceId === input.providerInstanceId &&
        readExternalResumeThreadId(instanceInfo.driverKind, binding.resumeCursor) ===
          providerThreadId,
    );
    if (linkedThread) {
      const driverLabel = String(instanceInfo.driverKind) === "opencode" ? "OpenCode" : "Codex";
      return yield* toValidationError(
        "ProviderService.readExternalThread",
        `This ${driverLabel} session is already linked to Threadlines thread '${linkedThread.threadId}'.`,
      );
    }
    return yield* adapter.readExternalThread({ providerThreadId, expectedCwd });
  });

  const sendTurn: ProviderServiceShape["sendTurn"] = Effect.fn("sendTurn")(function* (rawInput) {
    const parsed = yield* decodeInputOrValidationError({
      operation: "ProviderService.sendTurn",
      schema: ProviderSendTurnInput,
      payload: rawInput,
    });

    const input = {
      ...parsed,
      attachments: parsed.attachments ?? [],
    };
    if (!input.input && input.attachments.length === 0) {
      return yield* toValidationError(
        "ProviderService.sendTurn",
        "Either input text or at least one attachment is required",
      );
    }
    yield* Effect.annotateCurrentSpan({
      "provider.operation": "send-turn",
      "provider.thread_id": input.threadId,
      "provider.interaction_mode": input.interactionMode,
      "provider.attachment_count": input.attachments.length,
    });
    let metricProvider = "unknown";
    let metricModel = input.modelSelection?.model;
    return yield* withTurnAdmissionInFlight(
      input.threadId,
      Effect.gen(function* () {
        const routeStartedAt = yield* Clock.currentTimeMillis;
        // Using an early session makes it the thread's.
        yield* adoptEarlySession(input.threadId);
        const sessionStartedEarly = earlySessions.takeFirstTurn(input.threadId);
        const routed = yield* resolveRoutableSession({
          threadId: input.threadId,
          operation: "ProviderService.sendTurn",
          // Ordinary recovery can open an empty conversation after the
          // reactor has checked the previous one. Never do that on a switch.
          allowRecovery: input.requireSharedHistory !== true,
        });
        if (
          input.requireSharedHistory === true &&
          (!routed.isActive || routed.instanceId !== input.modelSelection?.instanceId)
        ) {
          return yield* toValidationError(
            "ProviderService.sendTurn",
            "The prepared account or its conversation changed. No message was sent.",
          );
        }
        metricProvider = routed.adapter.provider;
        metricModel = input.modelSelection?.model;
        yield* Effect.annotateCurrentSpan({
          "provider.kind": routed.adapter.provider,
          ...(input.modelSelection?.model ? { "provider.model": input.modelSelection.model } : {}),
        });
        const communityAgentId = yield* communityAgentIdOf(routed.instanceId);
        const requestedAtMs =
          input.requestedAt !== undefined ? Date.parse(input.requestedAt) : Number.NaN;
        let latencySendId: number | undefined;
        if (Number.isFinite(requestedAtMs)) {
          const nowMs = yield* Clock.currentTimeMillis;
          const { handoffMs, sendId } = turnLatency.sending(input.threadId, {
            requestedAtMs,
            nowMs,
            routeMs: Math.max(0, nowMs - routeStartedAt),
            provider: routed.adapter.provider,
            communityAgentId,
            instanceId: routed.instanceId,
            model: input.modelSelection?.model,
            attachmentCount: input.attachments.length,
            origin: input.origin,
            lane: input.lane,
            roomAgentCount: input.roomAgentCount,
            chatMessageCount: input.chatMessageCount,
            sessionStartedEarly,
            ...(input.handoffSteps !== undefined ? { handoffSteps: input.handoffSteps } : {}),
          });
          latencySendId = sendId;
          yield* Effect.annotateCurrentSpan({
            "provider.turn.handoff_ms": handoffMs,
            ...(input.handoffSteps !== undefined
              ? {
                  "provider.turn.handoff_queue_ms": input.handoffSteps.queueMs,
                  "provider.turn.handoff_prepare_ms": input.handoffSteps.prepareMs,
                  "provider.turn.handoff_checkpoint_ms": input.handoffSteps.checkpointMs,
                  "provider.turn.handoff_checkpoint_failed":
                    input.handoffSteps.checkpointFailed === true,
                  ...(input.handoffSteps.checkpointFailKind !== undefined
                    ? {
                        "provider.turn.handoff_checkpoint_fail_kind":
                          input.handoffSteps.checkpointFailKind,
                      }
                    : {}),
                }
              : {}),
          });
        }
        const managedEntryBeforeSend = managedGoals.get(input.threadId);
        const bindManagedGoalTurn =
          managedEntryBeforeSend !== undefined &&
          managedEntryBeforeSend.providerInstanceId === routed.instanceId &&
          managedEntryBeforeSend.snapshot.status === "active" &&
          managedEntryBeforeSend.pendingPromptKind !== "start";
        const managedRevisionBeforeSend = managedEntryBeforeSend?.revision;
        const previousPendingPromptKind = managedEntryBeforeSend?.pendingPromptKind ?? null;
        const sendRunningEntry = { instanceId: routed.instanceId, turnId: null as TurnId | null };
        managedTurnRunning.set(input.threadId, sendRunningEntry);
        if (bindManagedGoalTurn) {
          managedEntryBeforeSend.pendingPromptKind = null;
          managedEntryBeforeSend.awaitingTurnStart = true;
          managedEntryBeforeSend.boundTurnId = null;
          managedEntryBeforeSend.replyTail = "";
          managedEntryBeforeSend.turnLastTokensSum = 0;
          managedEntryBeforeSend.turnPeakUsedTokens = 0;
        }
        const normalizedTurnInput =
          routed.adapter.defersContextAttachments === true
            ? input
            : withMergedContextAttachments(input);
        const turn = yield* routed.adapter
          .sendTurn({
            ...(routed.adapter.sendsDeviceNote === true
              ? normalizedTurnInput
              : withDeviceNoteInFront(normalizedTurnInput)),
            ...(rawInput.suggestionReady ? { suggestionReady: rawInput.suggestionReady } : {}),
          })
          .pipe(
            Effect.onError(() =>
              Effect.sync(() => {
                if (managedTurnRunning.get(input.threadId) === sendRunningEntry) {
                  managedTurnRunning.delete(input.threadId);
                }
                const currentEntry = managedGoals.get(input.threadId);
                if (
                  bindManagedGoalTurn &&
                  currentEntry !== undefined &&
                  currentEntry.revision === managedRevisionBeforeSend
                ) {
                  currentEntry.awaitingTurnStart = false;
                  currentEntry.pendingPromptKind = previousPendingPromptKind;
                }
                if (latencySendId !== undefined) {
                  turnLatency.notSent(input.threadId, latencySendId);
                }
              }),
            ),
          );
        const acceptedAtMs = yield* Clock.currentTimeMillis;
        if (managedTurnRunning.get(input.threadId) === sendRunningEntry) {
          sendRunningEntry.turnId = turn.turnId;
        }
        if (bindManagedGoalTurn) {
          const currentEntry = managedGoals.get(input.threadId);
          // Only bind when turn.started/turn.completed did not already run ahead of sendTurn's return.
          if (
            currentEntry !== undefined &&
            currentEntry.revision === managedRevisionBeforeSend &&
            currentEntry.awaitingTurnStart
          ) {
            bindManagedGoalToTurn(currentEntry, turn.turnId);
          }
        }
        // The provider has the turn from here: what follows is bookkeeping. A
        // failure in it is logged, never reported as a turn that didn't start
        // (the reactor would then call a message the agent read unsent).
        yield* Effect.gen(function* () {
          if (latencySendId !== undefined) {
            yield* recordTurnLatency(
              turnLatency.sent(input.threadId, latencySendId, turn.turnId, acceptedAtMs),
            );
          }
          yield* directory.upsert({
            threadId: input.threadId,
            provider: routed.adapter.provider,
            providerInstanceId: routed.instanceId,
            status: "running",
            ...(turn.resumeCursor !== undefined ? { resumeCursor: turn.resumeCursor } : {}),
            runtimePayload: {
              ...(input.modelSelection !== undefined
                ? { modelSelection: input.modelSelection }
                : {}),
              activeTurnId: turn.turnId,
              lastRuntimeEvent: "provider.sendTurn",
              lastRuntimeEventAt: yield* nowIso,
            },
          });
          if (input.telemetryContext?.kind === "thread_fork") {
            const sourceModelSelection = input.telemetryContext.sourceModelSelection;
            // Model names and fork telemetry use the driver kind (and public
            // community agent id), never a user-defined instance id slug.
            const sourceInfo = sourceModelSelection
              ? yield* registry.getInstanceInfo(sourceModelSelection.instanceId).pipe(
                  Effect.map((info) => ({
                    provider: info.driverKind,
                    communityAgentId: info.communityAgentId,
                  })),
                  Effect.orElseSucceed(() => undefined),
                )
              : undefined;
            const sourceDriver = sourceInfo?.provider;
            yield* analytics.record("thread.fork.created", {
              ...analyticsAgentProperties({
                provider: sourceDriver ?? "unknown",
                communityAgentId: sourceInfo?.communityAgentId,
                prefix: "source",
              }),
              ...analyticsAgentProperties({
                provider: routed.adapter.provider,
                communityAgentId,
                prefix: "target",
              }),
              providerChanged:
                sourceModelSelection !== undefined &&
                sourceModelSelection.instanceId !==
                  (input.modelSelection?.instanceId ?? routed.instanceId),
              modelChanged:
                sourceModelSelection !== undefined &&
                input.modelSelection !== undefined &&
                sourceModelSelection.model !== input.modelSelection.model,
              hasForkContext: true,
              seedMode: input.telemetryContext.seedMode ?? "context-seed",
              includedMessageCount: input.telemetryContext.includedMessageCount,
              includedToolSummaryCount: input.telemetryContext.includedToolSummaryCount,
              includedAttachmentCount: input.telemetryContext.includedAttachmentCount,
              omittedAttachmentCount: input.telemetryContext.omittedAttachmentCount,
              ...analyticsModelProperties({
                model: sourceModelSelection?.model,
                provider: sourceDriver,
                prefix: "source",
              }),
              ...analyticsModelProperties({
                model: input.modelSelection?.model,
                provider: routed.adapter.provider,
                prefix: "target",
              }),
            });
          }
          yield* analytics.record("provider.turn.sent", {
            ...analyticsAgentProperties({ provider: routed.adapter.provider, communityAgentId }),
            ...analyticsModelProperties({
              model: input.modelSelection?.model,
              provider: routed.adapter.provider,
            }),
            interactionMode: input.interactionMode,
            attachmentCount: input.attachments.length,
            hasInput: typeof input.input === "string" && input.input.trim().length > 0,
            ...(input.origin !== undefined ? { origin: input.origin } : {}),
            ...(input.lane !== undefined ? { lane: input.lane } : {}),
            ...(input.roomAgentCount !== undefined ? { roomAgentCount: input.roomAgentCount } : {}),
            ...providerTurnClientAnalyticsProperties(input.clientDevice),
          });
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("provider turn bookkeeping failed after the provider took the turn", {
              threadId: input.threadId,
              turnId: turn.turnId,
              cause: Cause.pretty(cause),
            }),
          ),
        );
        // The message went to a conversation recovery opened without the
        // thread's history: the caller owes it to the next message. This one
        // stays sent; it was prepared for the runtime that had the history.
        return "historyOwed" in routed && routed.historyOwed
          ? { ...turn, historyOwed: true as const }
          : turn;
      }),
    ).pipe(
      withMetrics({
        counter: providerTurnsTotal,
        timer: providerTurnDuration,
        attributes: () =>
          providerTurnMetricAttributes({
            provider: metricProvider,
            model: metricModel,
            extra: {
              operation: "send",
            },
          }),
      }),
    );
  });

  const steerTurn: ProviderServiceShape["steerTurn"] = Effect.fn("steerTurn")(function* (rawInput) {
    const parsed = yield* decodeInputOrValidationError({
      operation: "ProviderService.steerTurn",
      schema: ProviderSteerTurnInput,
      payload: rawInput,
    });

    const input = {
      ...parsed,
      attachments: parsed.attachments ?? [],
    };
    if (!input.input && input.attachments.length === 0) {
      return yield* toValidationError(
        "ProviderService.steerTurn",
        "Either input text or at least one attachment is required",
      );
    }
    yield* Effect.annotateCurrentSpan({
      "provider.operation": "steer-turn",
      "provider.thread_id": input.threadId,
      "provider.expected_turn_id": input.expectedTurnId,
      "provider.attachment_count": input.attachments.length,
    });
    let metricProvider = "unknown";
    return yield* withTurnAdmissionInFlight(
      input.threadId,
      Effect.gen(function* () {
        // Using an early session makes it the thread's.
        yield* adoptEarlySession(input.threadId);
        const routed = yield* resolveRoutableSession({
          threadId: input.threadId,
          operation: "ProviderService.steerTurn",
          allowRecovery: true,
        });
        metricProvider = routed.adapter.provider;
        yield* Effect.annotateCurrentSpan({
          "provider.kind": routed.adapter.provider,
        });
        if (
          routed.adapter.capabilities.activeTurnSteering !== "supported" ||
          routed.adapter.steerTurn === undefined
        ) {
          return yield* toValidationError(
            "ProviderService.steerTurn",
            `Provider '${routed.adapter.provider}' does not support active turn steering.`,
          );
        }

        const turn = yield* routed.adapter.steerTurn({
          ...(routed.adapter.sendsDeviceNote === true ? input : withDeviceNoteInFront(input)),
          ...(rawInput.suggestionReady ? { suggestionReady: rawInput.suggestionReady } : {}),
        });
        yield* directory.upsert({
          threadId: input.threadId,
          provider: routed.adapter.provider,
          providerInstanceId: routed.instanceId,
          status: "running",
          ...(turn.resumeCursor !== undefined ? { resumeCursor: turn.resumeCursor } : {}),
          runtimePayload: {
            activeTurnId: turn.turnId,
            lastRuntimeEvent: "provider.steerTurn",
            lastRuntimeEventAt: yield* nowIso,
          },
        });
        yield* analytics.record("provider.turn.steered", {
          ...analyticsAgentProperties({
            provider: routed.adapter.provider,
            communityAgentId: yield* communityAgentIdOf(routed.instanceId),
          }),
          attachmentCount: input.attachments.length,
          hasInput: typeof input.input === "string" && input.input.trim().length > 0,
          ...providerTurnClientAnalyticsProperties(input.clientDevice),
        });
        return turn;
      }),
    ).pipe(
      withMetrics({
        counter: providerTurnsTotal,
        timer: providerTurnDuration,
        attributes: () =>
          providerTurnMetricAttributes({
            provider: metricProvider,
            model: undefined,
            extra: {
              operation: "steer",
            },
          }),
      }),
    );
  });

  const startReview: ProviderServiceShape["startReview"] = Effect.fn("startReview")(
    function* (rawInput) {
      const parsed = yield* decodeInputOrValidationError({
        operation: "ProviderService.startReview",
        schema: ProviderStartReviewInput,
        payload: rawInput,
      });
      const input = {
        ...parsed,
        delivery: parsed.delivery ?? "inline",
      };
      if (input.delivery !== "inline") {
        return yield* toValidationError(
          "ProviderService.startReview",
          "Detached provider reviews are not supported yet.",
        );
      }
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "start-review",
        "provider.thread_id": input.threadId,
        "provider.review_target": input.target.type,
        "provider.review_delivery": input.delivery,
      });
      let metricProvider = "unknown";
      const requireReviewStart = Effect.fn("requireReviewStart")(function* (
        adapter: ProviderAdapterShape<ProviderAdapterError>,
      ) {
        const startAdapterReview = adapter.startReview;
        if (adapter.capabilities.reviewStart !== "supported" || startAdapterReview === undefined) {
          return yield* toValidationError(
            "ProviderService.startReview",
            `Provider '${adapter.provider}' does not support native code reviews.`,
          );
        }
        return startAdapterReview;
      });
      const startReviewInRoutedSession = withTurnAdmissionInFlight(
        input.threadId,
        Effect.gen(function* () {
          // Using an early session makes it the thread's.
          yield* adoptEarlySession(input.threadId);
          const routed = yield* resolveRoutableSession({
            threadId: input.threadId,
            operation: "ProviderService.startReview",
            allowRecovery: true,
          });
          metricProvider = routed.adapter.provider;
          yield* Effect.annotateCurrentSpan({
            "provider.kind": routed.adapter.provider,
          });
          const startAdapterReview = yield* requireReviewStart(routed.adapter);
          const activeSession = (yield* routed.adapter.listSessions()).find(
            (session) => session.threadId === input.threadId,
          );
          if (
            activeSession?.status === "connecting" ||
            activeSession?.status === "running" ||
            activeSession?.activeTurnId !== undefined
          ) {
            return yield* toValidationError(
              "ProviderService.startReview",
              `Cannot start a code review for thread '${input.threadId}' while another provider turn is starting or running.`,
            );
          }

          const turn = yield* startAdapterReview({
            ...input,
            ...(rawInput.suggestionReady ? { suggestionReady: rawInput.suggestionReady } : {}),
          });
          yield* directory.upsert({
            threadId: input.threadId,
            provider: routed.adapter.provider,
            providerInstanceId: routed.instanceId,
            status: "running",
            ...(turn.resumeCursor !== undefined ? { resumeCursor: turn.resumeCursor } : {}),
            runtimePayload: {
              activeTurnId: turn.turnId,
              lastRuntimeEvent: "provider.startReview",
              lastRuntimeEventAt: yield* nowIso,
            },
          });
          yield* analytics.record("provider.review.started", {
            ...analyticsAgentProperties({
              provider: routed.adapter.provider,
              communityAgentId: yield* communityAgentIdOf(routed.instanceId),
            }),
            targetType: input.target.type,
            delivery: input.delivery,
          });
          return turn;
        }),
      );

      return yield* startReviewInRoutedSession.pipe(
        Effect.catchIf(isMissingProviderBindingForReview, () =>
          Effect.gen(function* () {
            if (
              input.cwd === undefined ||
              input.modelSelection === undefined ||
              input.runtimeMode === undefined
            ) {
              return yield* toValidationError(
                "ProviderService.startReview",
                `Cannot start provider review for thread '${input.threadId}' because no provider session exists yet.`,
              );
            }

            yield* Effect.annotateCurrentSpan({
              "provider.review_bootstrap": true,
              "provider.instance_id": input.modelSelection.instanceId,
              "provider.runtime_mode": input.runtimeMode,
            });
            const bootstrapAdapter = yield* registry.getByInstance(input.modelSelection.instanceId);
            yield* requireReviewStart(bootstrapAdapter);
            yield* startSession(input.threadId, {
              threadId: input.threadId,
              providerInstanceId: input.modelSelection.instanceId,
              cwd: input.cwd,
              modelSelection: input.modelSelection,
              runtimeMode: input.runtimeMode,
            });
            return yield* startReviewInRoutedSession;
          }),
        ),
        withMetrics({
          counter: providerTurnsTotal,
          timer: providerTurnDuration,
          attributes: () =>
            providerTurnMetricAttributes({
              provider: metricProvider,
              model: undefined,
              extra: {
                operation: "review",
              },
            }),
        }),
      );
    },
  );

  const interruptTurn: ProviderServiceShape["interruptTurn"] = Effect.fn("interruptTurn")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.interruptTurn",
        schema: ProviderInterruptTurnInput,
        payload: rawInput,
      });
      let metricProvider = "unknown";
      return yield* Effect.gen(function* () {
        const routed = yield* resolveRoutableSession({
          threadId: input.threadId,
          operation: "ProviderService.interruptTurn",
          allowRecovery: true,
        });
        metricProvider = routed.adapter.provider;
        yield* Effect.annotateCurrentSpan({
          "provider.operation": "interrupt-turn",
          "provider.kind": routed.adapter.provider,
          "provider.thread_id": input.threadId,
          "provider.turn_id": input.turnId,
        });
        yield* routed.adapter.interruptTurn(routed.threadId, input.turnId);
        yield* analytics.record(
          "provider.turn.interrupted",
          analyticsAgentProperties({
            provider: routed.adapter.provider,
            communityAgentId: yield* communityAgentIdOf(routed.instanceId),
          }),
        );
      }).pipe(
        withMetrics({
          counter: providerTurnsTotal,
          outcomeAttributes: () =>
            providerMetricAttributes(metricProvider, {
              operation: "interrupt",
            }),
        }),
      );
    },
  );

  const resolveRealtimeAdapter = Effect.fn("resolveRealtimeAdapter")(function* (input: {
    readonly threadId: ThreadId;
    readonly operation: string;
  }) {
    const routed = yield* resolveRoutableSession({
      threadId: input.threadId,
      operation: input.operation,
      allowRecovery: false,
    });
    if (!routed.isActive) {
      return yield* toValidationError(
        input.operation,
        `Cannot use realtime for thread '${input.threadId}' because no active provider session exists.`,
      );
    }
    if (routed.adapter.capabilities.realtimeVoice !== "supported") {
      return yield* toValidationError(
        input.operation,
        `Provider '${routed.adapter.provider}' does not support realtime voice.`,
      );
    }
    return routed;
  });

  const realtimeStart: NonNullable<ProviderServiceShape["realtimeStart"]> = Effect.fn(
    "realtimeStart",
  )(function* (rawInput) {
    const input = yield* decodeInputOrValidationError({
      operation: "ProviderService.realtimeStart",
      schema: ProviderRealtimeStartInput,
      payload: rawInput,
    });
    // Using an early session makes it the thread's.
    yield* adoptEarlySession(input.threadId);
    const routed = yield* resolveRealtimeAdapter({
      threadId: input.threadId,
      operation: "ProviderService.realtimeStart",
    });
    if (!routed.adapter.realtimeStart) {
      return yield* toValidationError(
        "ProviderService.realtimeStart",
        "Realtime start capability is missing from the provider adapter.",
      );
    }
    yield* routed.adapter.realtimeStart(
      routed.threadId,
      input.outputModality !== undefined ? { outputModality: input.outputModality } : undefined,
    );
  });

  const realtimeStop: NonNullable<ProviderServiceShape["realtimeStop"]> = Effect.fn("realtimeStop")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.realtimeStop",
        schema: ProviderRealtimeStopInput,
        payload: rawInput,
      });
      const routed = yield* resolveRealtimeAdapter({
        threadId: input.threadId,
        operation: "ProviderService.realtimeStop",
      });
      if (!routed.adapter.realtimeStop) {
        return yield* toValidationError(
          "ProviderService.realtimeStop",
          "Realtime stop capability is missing from the provider adapter.",
        );
      }
      yield* routed.adapter.realtimeStop(routed.threadId);
    },
  );

  const realtimeAppendAudio: NonNullable<ProviderServiceShape["realtimeAppendAudio"]> = Effect.fn(
    "realtimeAppendAudio",
  )(function* (rawInput) {
    const input = yield* decodeInputOrValidationError({
      operation: "ProviderService.realtimeAppendAudio",
      schema: ProviderRealtimeAppendAudioInput,
      payload: rawInput,
    });
    const routed = yield* resolveRealtimeAdapter({
      threadId: input.threadId,
      operation: "ProviderService.realtimeAppendAudio",
    });
    if (!routed.adapter.realtimeAppendAudio) {
      return yield* toValidationError(
        "ProviderService.realtimeAppendAudio",
        "Realtime audio capability is missing from the provider adapter.",
      );
    }
    yield* routed.adapter.realtimeAppendAudio(input);
  });

  const realtimeListVoices: NonNullable<ProviderServiceShape["realtimeListVoices"]> = Effect.fn(
    "realtimeListVoices",
  )(function* (rawInput) {
    const input = yield* decodeInputOrValidationError({
      operation: "ProviderService.realtimeListVoices",
      schema: ProviderRealtimeListVoicesInput,
      payload: rawInput,
    });
    const routed = yield* resolveRealtimeAdapter({
      threadId: input.threadId,
      operation: "ProviderService.realtimeListVoices",
    });
    if (!routed.adapter.realtimeListVoices) {
      return yield* toValidationError(
        "ProviderService.realtimeListVoices",
        "Realtime voice-list capability is missing from the provider adapter.",
      );
    }
    return yield* routed.adapter.realtimeListVoices(routed.threadId);
  });

  const readConversation: ProviderServiceShape["readConversation"] = Effect.fn("readConversation")(
    function* (input) {
      const live = (yield* listSessions()).find((session) => session.threadId === input.threadId);
      if (live?.providerThreadId !== undefined && live.providerInstanceId !== undefined) {
        return {
          providerInstanceId: live.providerInstanceId,
          providerThreadId: live.providerThreadId,
        };
      }
      const binding = Option.getOrUndefined(
        yield* directory.getBinding(input.threadId).pipe(Effect.orElseSucceed(() => Option.none())),
      );
      if (binding === undefined || binding.providerInstanceId === undefined) {
        return null;
      }
      const cursor = (binding.resumeCursor ?? null) as {
        readonly threadId?: unknown;
        readonly resume?: unknown;
      } | null;
      // Resume cursors are the drivers' own: Codex names its thread, Claude its session.
      const providerThreadId =
        binding.provider === "codex"
          ? cursor?.threadId
          : binding.provider === "claudeAgent"
            ? cursor?.resume
            : undefined;
      return typeof providerThreadId === "string" && providerThreadId.length > 0
        ? { providerInstanceId: binding.providerInstanceId, providerThreadId }
        : null;
    },
  );

  const releaseBackgroundCommands: ProviderServiceShape["releaseBackgroundCommands"] = Effect.fn(
    "releaseBackgroundCommands",
  )(function* (input) {
    // Never starts a runtime: one that is not running has nothing to release.
    const routed = yield* resolveRoutableSession({
      threadId: input.threadId,
      operation: "ProviderService.releaseBackgroundCommands",
      allowRecovery: false,
    });
    if (!routed.isActive || routed.adapter.releaseBackgroundCommands === undefined) {
      return;
    }
    yield* routed.adapter.releaseBackgroundCommands(routed.threadId);
  });

  const stopBackgroundTask: ProviderServiceShape["stopBackgroundTask"] = Effect.fn(
    "stopBackgroundTask",
  )(function* (input) {
    // Never starts a runtime: a task lives only as long as its session does.
    const routed = yield* resolveRoutableSession({
      threadId: input.threadId,
      operation: "ProviderService.stopBackgroundTask",
      allowRecovery: false,
    });
    if (!routed.isActive || routed.adapter.stopBackgroundTask === undefined) {
      return false;
    }
    return yield* routed.adapter.stopBackgroundTask(routed.threadId, input.taskId);
  });

  // A run's files are read through the instance that ran it, whether or not
  // any of its sessions is running: the files outlive the runtime.
  const workflowRunsOf = Effect.fn("workflowRunsOf")(function* (
    operation: string,
    providerInstanceId: ProviderInstanceId,
  ) {
    const adapter = yield* registry.getByInstance(providerInstanceId);
    if (adapter.workflowRuns === undefined) {
      return yield* toValidationError(
        operation,
        `Provider '${adapter.provider}' does not run workflows.`,
      );
    }
    return adapter.workflowRuns;
  });

  const readWorkflowRunFile: ProviderServiceShape["readWorkflowRunFile"] = Effect.fn(
    "readWorkflowRunFile",
  )(function* (input) {
    const files = yield* workflowRunsOf(
      "ProviderService.readWorkflowRunFile",
      input.providerInstanceId,
    );
    return yield* files.readRunFile({ run: input.run, file: input.file });
  });

  const readWorkflowAgentTranscript: ProviderServiceShape["readWorkflowAgentTranscript"] =
    Effect.fn("readWorkflowAgentTranscript")(function* (input) {
      const files = yield* workflowRunsOf(
        "ProviderService.readWorkflowAgentTranscript",
        input.providerInstanceId,
      );
      return yield* files.readAgentTranscript({
        run: input.run,
        agentId: input.agentId,
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.offset !== undefined ? { offset: input.offset } : {}),
        ...(input.fromEnd !== undefined ? { fromEnd: input.fromEnd } : {}),
      });
    });

  const saveWorkflowCommand: ProviderServiceShape["saveWorkflowCommand"] = Effect.fn(
    "saveWorkflowCommand",
  )(function* (input) {
    const files = yield* workflowRunsOf(
      "ProviderService.saveWorkflowCommand",
      input.providerInstanceId,
    );
    return yield* files.saveCommand({
      run: input.run,
      location: input.location,
      cwd: input.cwd,
      overwrite: input.overwrite,
      dryRun: input.dryRun,
    });
  });

  const noteExtensionsChanged: ProviderServiceShape["noteExtensionsChanged"] = Effect.fn(
    "noteExtensionsChanged",
  )(function* (input) {
    // Retire any unused pre-warmed sessions for this instance so new threads
    // start fresh with the updated MCP servers, plugins, and skills.
    const waitingEarlyKeys = earlySessions.waitingForInstance(input.providerInstanceId);
    for (const rawKey of waitingEarlyKeys) {
      const threadId = ThreadId.make(rawKey);
      const gate = yield* Deferred.make<void>();
      const plan = yield* Effect.sync(() => giveUpEarlySession(threadId, gate, { block: false }));
      if (plan !== undefined) {
        yield* stopGivenUpEarlySession(threadId, plan, "extensions_changed").pipe(
          Effect.ignoreCause({ log: true }),
        );
      }
    }
    // An instance that is not running has no sessions to tell.
    const adapter = yield* registry
      .getByInstance(input.providerInstanceId)
      .pipe(Effect.option, Effect.map(Option.getOrUndefined));
    if (adapter?.noteExtensionsChanged === undefined) return;
    yield* adapter.noteExtensionsChanged();
  });

  const compactContext: ProviderServiceShape["compactContext"] = Effect.fn("compactContext")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.compactContext",
        schema: ProviderCompactContextInput,
        payload: rawInput,
      });
      let metricProvider = "unknown";
      return yield* withTurnAdmissionInFlight(
        input.threadId,
        Effect.gen(function* () {
          // Using an early session makes it the thread's.
          yield* adoptEarlySession(input.threadId);
          const routed = yield* resolveRoutableSession({
            threadId: input.threadId,
            operation: "ProviderService.compactContext",
            allowRecovery: true,
          });
          metricProvider = routed.adapter.provider;
          yield* Effect.annotateCurrentSpan({
            "provider.operation": "compact-context",
            "provider.kind": routed.adapter.provider,
            "provider.thread_id": input.threadId,
          });
          if (
            routed.adapter.capabilities.manualContextCompaction !== "supported" ||
            routed.adapter.compactContext === undefined
          ) {
            return yield* toValidationError(
              "ProviderService.compactContext",
              `Provider '${routed.adapter.provider}' does not support manual context compaction.`,
            );
          }

          const createdAt = yield* nowIso;
          yield* processRuntimeEvent(
            {
              instanceId: routed.instanceId,
              provider: routed.adapter.provider,
            },
            {
              eventId: EventId.make(crypto.randomUUID()),
              provider: routed.adapter.provider,
              providerInstanceId: routed.instanceId,
              threadId: input.threadId,
              createdAt,
              type: "session.state.changed",
              payload: {
                state: "waiting",
                reason: "status:compacting",
                detail: {
                  trigger: "manual",
                },
              },
            },
          );
          yield* routed.adapter.compactContext(routed.threadId).pipe(
            Effect.catchCause((cause) =>
              Effect.gen(function* () {
                const failureDetail = Cause.pretty(cause);
                const failedAt = yield* nowIso;
                yield* processRuntimeEvent(
                  {
                    instanceId: routed.instanceId,
                    provider: routed.adapter.provider,
                  },
                  {
                    eventId: EventId.make(crypto.randomUUID()),
                    provider: routed.adapter.provider,
                    providerInstanceId: routed.instanceId,
                    threadId: input.threadId,
                    itemId: RuntimeItemId.make(`manual-compact-failed:${crypto.randomUUID()}`),
                    createdAt: failedAt,
                    type: "item.completed",
                    payload: {
                      itemType: "context_compaction",
                      status: "failed",
                      title: "Context compaction failed",
                      detail: failureDetail,
                      data: {
                        trigger: "manual",
                        error: failureDetail,
                      },
                    },
                  },
                );
                const liveAfterFailure = yield* getSession(input.threadId);
                if (
                  liveAfterFailure?.activeTurnId === undefined &&
                  liveAfterFailure?.status !== "closed"
                ) {
                  yield* processRuntimeEvent(
                    {
                      instanceId: routed.instanceId,
                      provider: routed.adapter.provider,
                    },
                    {
                      eventId: EventId.make(crypto.randomUUID()),
                      provider: routed.adapter.provider,
                      providerInstanceId: routed.instanceId,
                      threadId: input.threadId,
                      createdAt: failedAt,
                      type: "session.state.changed",
                      payload: {
                        state: "ready",
                        reason: "status:compact_failed",
                        detail: {
                          trigger: "manual",
                        },
                      },
                    },
                  );
                }
                return yield* Effect.failCause(cause);
              }),
            ),
          );
          yield* analytics.record(
            "provider.context.compact_requested",
            analyticsAgentProperties({
              provider: routed.adapter.provider,
              communityAgentId: yield* communityAgentIdOf(routed.instanceId),
            }),
          );
        }),
      ).pipe(
        withMetrics({
          counter: providerTurnsTotal,
          outcomeAttributes: () =>
            providerMetricAttributes(metricProvider, {
              operation: "compact-context",
            }),
        }),
      );
    },
  );

  const setThreadGoal: ProviderServiceShape["setThreadGoal"] = Effect.fn("setThreadGoal")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.setThreadGoal",
        schema: ProviderSetThreadGoalServiceInput,
        payload: rawInput,
      });
      // Using an early session makes it the thread's.
      yield* adoptEarlySession(input.threadId);
      const routed = yield* resolveRoutableSession({
        threadId: input.threadId,
        operation: "ProviderService.setThreadGoal",
        allowRecovery: true,
      });
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "set-thread-goal",
        "provider.kind": routed.adapter.provider,
        "provider.thread_id": input.threadId,
      });
      let goal: RuntimeThreadGoalSnapshot | undefined;
      if (
        !usesManagedGoals(routed.adapter, routed.threadId) &&
        !(input.restore && routed.adapter.needsManagedGoal) &&
        !routed.adapter.needsManagedGoal?.(routed.threadId, input.context, input.tokenBudget)
      ) {
        if (routed.adapter.setThreadGoal === undefined) {
          return yield* toValidationError(
            "ProviderService.setThreadGoal",
            `Provider '${routed.adapter.provider}' does not support thread goals.`,
          );
        }
        goal = yield* routed.adapter
          .setThreadGoal({
            threadId: routed.threadId,
            origin: input.origin ?? "user",
            ...(input.objective !== undefined ? { objective: input.objective } : {}),
            ...(input.status !== undefined ? { status: input.status } : {}),
            ...(input.tokenBudget !== undefined ? { tokenBudget: input.tokenBudget } : {}),
            ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
            ...(input.context !== undefined ? { context: input.context } : {}),
          })
          .pipe(
            Effect.catchIf(
              (error) =>
                error._tag === "ProviderAdapterRequestError" &&
                error.code === "nativeGoalUnavailable" &&
                routed.adapter.needsManagedGoal?.(routed.threadId) === true,
              () => Effect.succeed(undefined),
            ),
          );
      }
      if (goal === undefined) {
        const nowMs = yield* Clock.currentTimeMillis;
        const createdAt = yield* nowIso;
        const supportsTokenBudget = managedGoalSupportsBudget(routed.adapter);
        const existing = managedGoals.get(routed.threadId);
        const sameInstanceExisting =
          existing !== undefined && existing.providerInstanceId === routed.instanceId
            ? existing
            : undefined;
        const isStatusOnly = input.objective === undefined && input.tokenBudget === undefined;

        if (isStatusOnly && input.status === "paused") {
          if (sameInstanceExisting === undefined) {
            return yield* toValidationError(
              "ProviderService.setThreadGoal",
              "No active goal to pause.",
            );
          }
          flushManagedGoalTurnTokens(sameInstanceExisting);
          const timeUsedSeconds = accumulateManagedGoalElapsedSeconds(sameInstanceExisting, nowMs);
          sameInstanceExisting.snapshot = {
            ...sameInstanceExisting.snapshot,
            status: "paused",
            timeUsedSeconds,
            lastCheck:
              input.origin === "automatic"
                ? sameInstanceExisting.snapshot.lastCheck
                : "Paused by user",
            updatedAt: createdAt,
          };
          sameInstanceExisting.activeSinceMs = null;
          sameInstanceExisting.pendingPromptKind = null;
          sameInstanceExisting.boundTurnId = null;
          sameInstanceExisting.awaitingTurnStart = false;
          sameInstanceExisting.revision = allocateManagedGoalRevision();
          goal = sameInstanceExisting.snapshot;
        } else if (isStatusOnly && input.status === "active") {
          if (sameInstanceExisting === undefined) {
            return yield* toValidationError("ProviderService.setThreadGoal", "No goal to resume.");
          }
          flushManagedGoalTurnTokens(sameInstanceExisting);
          const timeUsedSeconds = accumulateManagedGoalElapsedSeconds(sameInstanceExisting, nowMs);
          // Subagents can spend the rest of the budget while the goal waits. The
          // user may resume it past that, but it does not do so by itself.
          const { tokenBudget, tokensUsed } = sameInstanceExisting.snapshot;
          const overBudget =
            input.origin === "automatic" && tokenBudget != null && tokensUsed >= tokenBudget;
          sameInstanceExisting.snapshot = {
            ...sameInstanceExisting.snapshot,
            timeUsedSeconds,
            updatedAt: createdAt,
            ...(overBudget
              ? { status: "budgetLimited" as const, lastCheck: "Token budget reached" }
              : { status: "active" as const }),
          };
          sameInstanceExisting.activeSinceMs = overBudget ? null : nowMs;
          sameInstanceExisting.roundsSinceResume = 0;
          sameInstanceExisting.pendingPromptKind = overBudget
            ? null
            : (sameInstanceExisting.snapshot.checks ?? 0) === 0
              ? "start"
              : "continue";
          sameInstanceExisting.boundTurnId = null;
          sameInstanceExisting.awaitingTurnStart = false;
          sameInstanceExisting.revision = allocateManagedGoalRevision();
          goal = sameInstanceExisting.snapshot;
        } else {
          const objective = (
            input.objective ??
            sameInstanceExisting?.snapshot.objective ??
            ""
          ).trim();
          if (objective.length === 0) {
            return yield* toValidationError(
              "ProviderService.setThreadGoal",
              "Goal objective cannot be empty.",
            );
          }
          if (sameInstanceExisting !== undefined) {
            flushManagedGoalTurnTokens(sameInstanceExisting);
          }
          const nextTokenBudget = supportsTokenBudget
            ? input.tokenBudget !== undefined
              ? input.tokenBudget
              : (sameInstanceExisting?.snapshot.tokenBudget ?? null)
            : null;
          const isEditingExisting = sameInstanceExisting !== undefined;
          const restored = !isEditingExisting ? input.restore : undefined;
          const baseTimeUsedSeconds = isEditingExisting
            ? accumulateManagedGoalElapsedSeconds(sameInstanceExisting, nowMs)
            : (restored?.timeUsedSeconds ?? 0);
          const tokensUsed = isEditingExisting
            ? sameInstanceExisting.snapshot.tokensUsed
            : (restored?.tokensUsed ?? 0);
          const checks = isEditingExisting
            ? (sameInstanceExisting.snapshot.checks ?? 0)
            : (restored?.checks ?? 0);
          const requestedStatus =
            input.status ??
            (isEditingExisting
              ? sameInstanceExisting.snapshot.status === "budgetLimited" &&
                (nextTokenBudget === null || nextTokenBudget > tokensUsed)
                ? "active"
                : sameInstanceExisting.snapshot.status
              : "active");
          const nextRevision = allocateManagedGoalRevision();
          const nextSnapshot: RuntimeThreadGoalSnapshot = {
            objective,
            status: requestedStatus,
            tokenBudget: nextTokenBudget,
            tokensUsed,
            timeUsedSeconds: baseTimeUsedSeconds,
            checks,
            ...(isEditingExisting && sameInstanceExisting.snapshot.lastCheck !== undefined
              ? { lastCheck: sameInstanceExisting.snapshot.lastCheck }
              : {}),
            createdAt: isEditingExisting
              ? sameInstanceExisting.snapshot.createdAt
              : (restored?.createdAt ?? createdAt),
            updatedAt: createdAt,
          };
          const nextState: ManagedGoalState = {
            revision: nextRevision,
            providerInstanceId: routed.instanceId,
            supportsTokenBudget,
            ...(restored !== undefined || sameInstanceExisting?.wasRestored === true
              ? { wasRestored: true }
              : {}),
            snapshot: nextSnapshot,
            roundsSinceResume: 0,
            activeSinceMs: requestedStatus === "active" ? nowMs : null,
            boundTurnId: null,
            awaitingTurnStart: false,
            pendingPromptKind:
              requestedStatus === "active"
                ? restored !== undefined && checks > 0
                  ? "continue"
                  : "start"
                : null,
            turnIds: sameInstanceExisting?.turnIds ?? new Set(),
            replyTail: "",
            turnLastTokensSum: 0,
            turnPeakUsedTokens: 0,
            baselineContextTokens:
              sameInstanceExisting?.baselineContextTokens ??
              managedLatestContextTokens.get(routed.threadId) ??
              null,
          };
          managedGoals.set(routed.threadId, nextState);
          goal = nextSnapshot;
        }
      }
      // Project the authoritative response directly: goal notifications keep
      // later autonomous updates flowing, but the requester's own change must
      // not depend on the app-server echoing a notification back.
      yield* processRuntimeEvent(
        {
          instanceId: routed.instanceId,
          provider: routed.adapter.provider,
        },
        {
          eventId: EventId.make(crypto.randomUUID()),
          provider: routed.adapter.provider,
          providerInstanceId: routed.instanceId,
          threadId: input.threadId,
          createdAt: yield* nowIso,
          type: "goal.updated",
          payload: {
            goal,
          },
        },
      );
      yield* analytics.record("provider.goal.set", {
        ...analyticsAgentProperties({
          provider: routed.adapter.provider,
          communityAgentId: yield* communityAgentIdOf(routed.instanceId),
        }),
        status: goal.status,
      });
      return goal;
    },
  );

  const clearThreadGoal: ProviderServiceShape["clearThreadGoal"] = Effect.fn("clearThreadGoal")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.clearThreadGoal",
        schema: ProviderClearThreadGoalServiceInput,
        payload: rawInput,
      });
      // Using an early session makes it the thread's.
      yield* adoptEarlySession(input.threadId);
      const routed = yield* resolveRoutableSession({
        threadId: input.threadId,
        operation: "ProviderService.clearThreadGoal",
        allowRecovery: true,
      });
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "clear-thread-goal",
        "provider.kind": routed.adapter.provider,
        "provider.thread_id": input.threadId,
      });
      if (usesManagedGoals(routed.adapter, routed.threadId)) {
        const existing = managedGoals.get(routed.threadId);
        if (existing !== undefined) {
          existing.revision = allocateManagedGoalRevision();
          managedGoals.delete(routed.threadId);
        }
      } else {
        if (routed.adapter.clearThreadGoal === undefined) {
          return yield* toValidationError(
            "ProviderService.clearThreadGoal",
            `Provider '${routed.adapter.provider}' does not support thread goals.`,
          );
        }
        yield* routed.adapter.clearThreadGoal(routed.threadId);
      }
      yield* processRuntimeEvent(
        {
          instanceId: routed.instanceId,
          provider: routed.adapter.provider,
        },
        {
          eventId: EventId.make(crypto.randomUUID()),
          provider: routed.adapter.provider,
          providerInstanceId: routed.instanceId,
          threadId: input.threadId,
          createdAt: yield* nowIso,
          type: "goal.cleared",
          payload: {},
        },
      );
      yield* analytics.record(
        "provider.goal.cleared",
        analyticsAgentProperties({
          provider: routed.adapter.provider,
          communityAgentId: yield* communityAgentIdOf(routed.instanceId),
        }),
      );
    },
  );

  const getThreadGoal: ProviderServiceShape["getThreadGoal"] = Effect.fn("getThreadGoal")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.getThreadGoal",
        schema: ProviderClearThreadGoalServiceInput,
        payload: rawInput,
      });
      const routed = yield* resolveRoutableSession({
        threadId: input.threadId,
        operation: "ProviderService.getThreadGoal",
        allowRecovery: false,
      });
      if (!routed.isActive) {
        return null;
      }
      if (usesManagedGoals(routed.adapter, routed.threadId)) {
        const entry = managedGoals.get(routed.threadId);
        return entry !== undefined && entry.providerInstanceId === routed.instanceId
          ? entry.snapshot
          : null;
      }
      if (routed.adapter.getThreadGoal === undefined) {
        return null;
      }
      return yield* routed.adapter.getThreadGoal(routed.threadId);
    },
  );

  const pauseThreadGoalForStop: ProviderServiceShape["pauseThreadGoalForStop"] = Effect.fn(
    "pauseThreadGoalForStop",
  )(function* (rawInput) {
    const input = yield* decodeInputOrValidationError({
      operation: "ProviderService.pauseThreadGoalForStop",
      schema: ProviderClearThreadGoalServiceInput,
      payload: rawInput,
    });
    const routed = yield* resolveRoutableSession({
      threadId: input.threadId,
      operation: "ProviderService.pauseThreadGoalForStop",
      allowRecovery: false,
    });
    yield* Effect.annotateCurrentSpan({
      "provider.operation": "pause-thread-goal-for-stop",
      "provider.kind": routed.adapter.provider,
      "provider.thread_id": input.threadId,
    });
    if (!routed.isActive) {
      return null;
    }
    if (usesManagedGoals(routed.adapter, routed.threadId)) {
      const entry = managedGoals.get(routed.threadId);
      if (entry === undefined || entry.providerInstanceId !== routed.instanceId) {
        return null;
      }
      if (entry.snapshot.status !== "active") {
        return entry.snapshot;
      }
      flushManagedGoalTurnTokens(entry);
      const nowMs = yield* Clock.currentTimeMillis;
      const createdAt = yield* nowIso;
      entry.snapshot = {
        ...entry.snapshot,
        status: "paused",
        timeUsedSeconds: accumulateManagedGoalElapsedSeconds(entry, nowMs),
        lastCheck: "Paused when stopped",
        updatedAt: createdAt,
      };
      entry.activeSinceMs = null;
      entry.pendingPromptKind = null;
      entry.boundTurnId = null;
      entry.awaitingTurnStart = false;
      entry.revision = allocateManagedGoalRevision();
      yield* emitManagedGoalEvent(
        { instanceId: routed.instanceId, provider: routed.adapter.provider },
        input.threadId,
        entry.snapshot,
      );
      yield* analytics.record(
        "provider.goal.paused_for_stop",
        analyticsAgentProperties({
          provider: routed.adapter.provider,
          communityAgentId: yield* communityAgentIdOf(routed.instanceId),
        }),
      );
      return entry.snapshot;
    }
    if (routed.adapter.getThreadGoal === undefined || routed.adapter.setThreadGoal === undefined) {
      return null;
    }

    const currentGoal = yield* routed.adapter.getThreadGoal(routed.threadId);
    if (
      currentGoal === null ||
      currentGoal.status !== "active" ||
      routed.adapter.capabilities.threadGoalPause === "unsupported"
    ) {
      return currentGoal;
    }

    const pausedGoal = yield* routed.adapter.setThreadGoal({
      threadId: routed.threadId,
      status: "paused",
      origin: "automatic",
    });
    yield* analytics.record(
      "provider.goal.paused_for_stop",
      analyticsAgentProperties({
        provider: routed.adapter.provider,
        communityAgentId: yield* communityAgentIdOf(routed.instanceId),
      }),
    );
    return pausedGoal;
  });

  const dispatchManagedGoalTurn: NonNullable<ProviderServiceShape["dispatchManagedGoalTurn"]> =
    Effect.fn("dispatchManagedGoalTurn")(function* (input) {
      return yield* withTurnAdmissionInFlight(
        input.threadId,
        Effect.gen(function* () {
          yield* awaitEarlyGate(input.threadId);
          const entry = managedGoals.get(input.threadId);
          if (
            entry === undefined ||
            entry.snapshot.status !== "active" ||
            entry.pendingPromptKind === null ||
            entry.awaitingTurnStart ||
            managedTurnRunning.has(input.threadId)
          ) {
            return { dispatched: false };
          }
          const routed = yield* resolveRoutableSession({
            threadId: input.threadId,
            operation: "ProviderService.dispatchManagedGoalTurn",
            allowRecovery: false,
          });
          if (
            !routed.isActive ||
            !usesManagedGoals(routed.adapter, routed.threadId) ||
            entry.providerInstanceId !== routed.instanceId
          ) {
            return { dispatched: false };
          }
          // Re-verify after async lookup so a concurrent clear, pause, or user send wins.
          const current = managedGoals.get(routed.threadId);
          if (
            current !== entry ||
            current.snapshot.status !== "active" ||
            current.pendingPromptKind === null ||
            current.awaitingTurnStart ||
            managedTurnRunning.has(routed.threadId)
          ) {
            return { dispatched: false };
          }
          const expectedRevision = current.revision;
          const promptKind = current.pendingPromptKind;
          const wasFreshStart =
            promptKind === "start" &&
            current.wasRestored !== true &&
            (current.snapshot.checks ?? 0) === 0;
          const promptText =
            promptKind === "start"
              ? formatManagedGoalStartPrompt({
                  objective: current.snapshot.objective,
                  tokenBudget: current.supportsTokenBudget
                    ? (current.snapshot.tokenBudget ?? null)
                    : null,
                  context: input.context,
                })
              : formatManagedGoalContinuePrompt({
                  objective: current.snapshot.objective,
                  round: current.roundsSinceResume + 1,
                  maxRounds: MANAGED_GOAL_MAX_ROUNDS,
                  tokensUsed: current.snapshot.tokensUsed,
                  tokenBudget: current.supportsTokenBudget
                    ? (current.snapshot.tokenBudget ?? null)
                    : null,
                  timeUsedSeconds: accumulateManagedGoalElapsedSeconds(
                    current,
                    yield* Clock.currentTimeMillis,
                  ),
                  context: input.context,
                });
          current.pendingPromptKind = null;
          current.awaitingTurnStart = true;
          current.boundTurnId = null;
          current.replyTail = "";
          current.turnLastTokensSum = 0;
          current.turnPeakUsedTokens = 0;
          const runningEntry = { instanceId: routed.instanceId, turnId: null as TurnId | null };
          managedTurnRunning.set(routed.threadId, runningEntry);

          const goalTurnInput: ProviderSendTurnInput = {
            threadId: routed.threadId,
            input: promptText,
            attachments: [],
            ...(input.contextAttachments !== undefined && input.contextAttachments.length > 0
              ? { contextAttachments: input.contextAttachments }
              : {}),
            ...(input.interactionMode !== undefined
              ? { interactionMode: input.interactionMode }
              : {}),
            ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
          };
          const turn = yield* routed.adapter
            .sendTurn(
              routed.adapter.defersContextAttachments === true
                ? goalTurnInput
                : withMergedContextAttachments(goalTurnInput),
            )
            .pipe(
              Effect.tapError((error) =>
                Effect.gen(function* () {
                  if (managedTurnRunning.get(routed.threadId) === runningEntry) {
                    managedTurnRunning.delete(routed.threadId);
                  }
                  const latest = managedGoals.get(routed.threadId);
                  // Only revert/pause if the same goal revision is still active;
                  // never resurrect a goal the user cleared or replaced while sendTurn failed.
                  if (latest === undefined || latest.revision !== expectedRevision) {
                    return;
                  }
                  latest.awaitingTurnStart = false;
                  const source = {
                    instanceId: routed.instanceId,
                    provider: routed.adapter.provider,
                  };
                  if (wasFreshStart) {
                    latest.revision = allocateManagedGoalRevision();
                    managedGoals.delete(routed.threadId);
                    yield* emitManagedGoalEvent(source, input.threadId, null);
                  } else {
                    const nowMs = yield* Clock.currentTimeMillis;
                    const createdAt = yield* nowIso;
                    latest.snapshot = {
                      ...latest.snapshot,
                      status: "paused",
                      timeUsedSeconds: accumulateManagedGoalElapsedSeconds(latest, nowMs),
                      lastCheck: error.message || "Paused after goal turn failed to start",
                      updatedAt: createdAt,
                    };
                    latest.activeSinceMs = null;
                    latest.pendingPromptKind = null;
                    latest.revision = allocateManagedGoalRevision();
                    yield* emitManagedGoalEvent(source, input.threadId, latest.snapshot);
                  }
                }),
              ),
            );

          if (managedTurnRunning.get(routed.threadId) === runningEntry) {
            runningEntry.turnId = turn.turnId;
          }
          const acceptedEntry = managedGoals.get(routed.threadId);
          // Only bind if turn.started / turn.completed did not already fire before sendTurn returned.
          if (
            acceptedEntry !== undefined &&
            acceptedEntry.revision === expectedRevision &&
            acceptedEntry.awaitingTurnStart
          ) {
            bindManagedGoalToTurn(acceptedEntry, turn.turnId);
          }
          // Best-effort bookkeeping after adapter acceptance (same invariant as sendTurn).
          yield* directory
            .upsert({
              threadId: input.threadId,
              provider: routed.adapter.provider,
              providerInstanceId: routed.instanceId,
              status: "running",
              ...(turn.resumeCursor !== undefined ? { resumeCursor: turn.resumeCursor } : {}),
              runtimePayload: {
                ...(input.modelSelection !== undefined
                  ? { modelSelection: input.modelSelection }
                  : {}),
                activeTurnId: turn.turnId,
                lastRuntimeEvent: "provider.managedGoalTurn",
                lastRuntimeEventAt: yield* nowIso,
              },
            })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  "managed goal turn bookkeeping failed after provider accepted turn",
                  {
                    threadId: input.threadId,
                    turnId: turn.turnId,
                    cause: Cause.pretty(cause),
                  },
                ),
              ),
            );
          return {
            dispatched: true,
            turnId: turn.turnId,
            ...(turn.undelivered === true ? { undelivered: true as const } : {}),
          };
        }),
      );
    });

  const respondToRequest: ProviderServiceShape["respondToRequest"] = Effect.fn("respondToRequest")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.respondToRequest",
        schema: ProviderRespondToRequestInput,
        payload: rawInput,
      });
      let metricProvider = "unknown";
      return yield* Effect.gen(function* () {
        const routed = yield* resolveRoutableSession({
          threadId: input.threadId,
          operation: "ProviderService.respondToRequest",
          allowRecovery: true,
        });
        metricProvider = routed.adapter.provider;
        yield* Effect.annotateCurrentSpan({
          "provider.operation": "respond-to-request",
          "provider.kind": routed.adapter.provider,
          "provider.thread_id": input.threadId,
          "provider.request_id": input.requestId,
        });
        yield* routed.adapter.respondToRequest(
          routed.threadId,
          input.requestId,
          secretScrubber.restoreAnswer(routed.threadId, input.requestId, input.decision),
        );
        yield* analytics.record("provider.request.responded", {
          ...analyticsAgentProperties({
            provider: routed.adapter.provider,
            communityAgentId: yield* communityAgentIdOf(routed.instanceId),
          }),
          decision: input.decision,
        });
      }).pipe(
        withMetrics({
          counter: providerTurnsTotal,
          outcomeAttributes: () =>
            providerMetricAttributes(metricProvider, {
              operation: "approval-response",
            }),
        }),
      );
    },
  );

  const respondToUserInput: ProviderServiceShape["respondToUserInput"] = Effect.fn(
    "respondToUserInput",
  )(function* (rawInput) {
    const input = yield* decodeInputOrValidationError({
      operation: "ProviderService.respondToUserInput",
      schema: ProviderRespondToUserInputInput,
      payload: rawInput,
    });
    let metricProvider = "unknown";
    return yield* Effect.gen(function* () {
      const routed = yield* resolveRoutableSession({
        threadId: input.threadId,
        operation: "ProviderService.respondToUserInput",
        allowRecovery: true,
      });
      metricProvider = routed.adapter.provider;
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "respond-to-user-input",
        "provider.kind": routed.adapter.provider,
        "provider.thread_id": input.threadId,
        "provider.request_id": input.requestId,
      });
      // A question shown with a key hidden is answered under its original text.
      const restored = <Value>(value: Value) =>
        secretScrubber.restoreAnswer(routed.threadId, input.requestId, value);
      const answers = restored(input.answers);
      const plain = input.unanswered === undefined && input.answeredBy === undefined;
      const { answeredBy } = input;
      if (answeredBy !== undefined) outsideAnswerers.set(input.requestId, answeredBy);
      yield* (
        plain
          ? routed.adapter.respondToUserInput(routed.threadId, input.requestId, answers)
          : routed.adapter.respondToUserInput(
              routed.threadId,
              input.requestId,
              answers,
              restored(input.unanswered),
              restored(input.pastes),
              answeredBy,
            )
      ).pipe(
        // Not taken: whoever answers next is not that agent.
        Effect.onError(() =>
          Effect.sync(() => {
            if (answeredBy !== undefined) outsideAnswerers.delete(input.requestId);
          }),
        ),
      );
    }).pipe(
      withMetrics({
        counter: providerTurnsTotal,
        outcomeAttributes: () =>
          providerMetricAttributes(metricProvider, {
            operation: "user-input-response",
          }),
      }),
    );
  });

  const stopSession: ProviderServiceShape["stopSession"] = Effect.fn("stopSession")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.stopSession",
        schema: ProviderStopSessionInput,
        payload: rawInput,
      });
      turnLatency.sessionStopped(input.threadId);
      // An early start still running for this key stops with it, and stops
      // what it left before giving up the key.
      yield* endEarlyStartRun(input.threadId);
      yield* awaitEarlyGate(input.threadId);
      earlySessions.forget(input.threadId, { keepRetired: true });
      earlyStartedSessions.delete(input.threadId);
      // Discard any unadopted standby owned by this thread directly through the
      // adapter too: a standby-only thread has no live session in `stopSessionCore`.
      const standbysToDiscard: Array<readonly [string, ActiveStandbyEntry]> = [];
      for (const [slotKey, entry] of activeStandbys) {
        if (slotKey === input.threadId || entry.warmedByThreadId === input.threadId) {
          standbysToDiscard.push([slotKey, entry] as const);
        }
      }
      for (const [slotKey, entry] of standbysToDiscard) {
        yield* evictStandbyEntry(slotKey, entry);
      }
      return yield* stopSessionCore(input);
    },
  );

  const stopIdleSession: NonNullable<ProviderServiceShape["stopIdleSession"]> = Effect.fn(
    "stopIdleSession",
  )(function* (input) {
    return yield* withEarlyGate(
      input.threadId,
      Effect.gen(function* () {
        if (
          (turnAdmissionsInFlight.get(input.threadId) ?? 0) > 0 ||
          startingInstancesByThread.has(input.threadId) ||
          earlySessions.waiting(input.threadId) !== undefined ||
          earlyStartedSessions.has(input.threadId)
        ) {
          return false;
        }
        const live = yield* getSession(input.threadId);
        if (live !== undefined) {
          if (input.expectNoLiveSession === true) {
            return false;
          }
          if (
            live.status === "connecting" ||
            live.status === "running" ||
            live.activeTurnId !== undefined
          ) {
            return false;
          }
          if (
            input.allowPendingBackgroundTasks !== true &&
            (live.pendingBackgroundTaskCount ?? 0) > 0
          ) {
            return false;
          }
          if (
            input.requireResumable === true &&
            (live.sessionPersistenceDisabled === true || live.resumeFailed === true)
          ) {
            return false;
          }
          if (input.expectedCreatedAt !== undefined && live.createdAt !== input.expectedCreatedAt) {
            return false;
          }
          if (input.expectedUpdatedAt !== undefined && live.updatedAt !== input.expectedUpdatedAt) {
            return false;
          }
          if (input.maxUpdatedAt !== undefined) {
            const maxUpdatedMs = Date.parse(input.maxUpdatedAt);
            const liveUpdatedMs = Date.parse(live.updatedAt);
            const liveCreatedMs = Date.parse(live.createdAt);
            if (
              Number.isNaN(maxUpdatedMs) ||
              Number.isNaN(liveUpdatedMs) ||
              liveUpdatedMs > maxUpdatedMs ||
              (!Number.isNaN(liveCreatedMs) && liveCreatedMs > maxUpdatedMs)
            ) {
              return false;
            }
          }
        } else if (input.requireLiveSession === true) {
          return false;
        }
        const isLiveSessionStillReapable = (candidate: ProviderSession | undefined): boolean => {
          if (
            (turnAdmissionsInFlight.get(input.threadId) ?? 0) > 0 ||
            startingInstancesByThread.has(input.threadId) ||
            earlySessions.waiting(input.threadId) !== undefined ||
            earlyStartedSessions.has(input.threadId)
          ) {
            return false;
          }
          if (candidate === undefined) {
            return input.requireLiveSession !== true;
          }
          if (input.expectNoLiveSession === true) {
            return false;
          }
          if (
            candidate.status === "connecting" ||
            candidate.status === "running" ||
            candidate.activeTurnId !== undefined
          ) {
            return false;
          }
          if (
            input.allowPendingBackgroundTasks !== true &&
            (candidate.pendingBackgroundTaskCount ?? 0) > 0
          ) {
            return false;
          }
          if (
            input.requireResumable === true &&
            (candidate.sessionPersistenceDisabled === true || candidate.resumeFailed === true)
          ) {
            return false;
          }
          if (
            input.expectedCreatedAt !== undefined &&
            candidate.createdAt !== input.expectedCreatedAt
          ) {
            return false;
          }
          if (
            input.expectedUpdatedAt !== undefined &&
            candidate.updatedAt !== input.expectedUpdatedAt
          ) {
            return false;
          }
          return true;
        };
        if (input.requireResumable === true) {
          const latestBinding = Option.getOrUndefined(
            yield* directory
              .getBinding(input.threadId)
              .pipe(Effect.orElseSucceed(() => Option.none<ProviderRuntimeBinding>())),
          );
          const cursor = latestBinding?.resumeCursor;
          const hasCursor =
            cursor !== undefined &&
            cursor !== null &&
            (typeof cursor === "string"
              ? cursor.trim().length > 0
              : typeof cursor === "object" &&
                !Array.isArray(cursor) &&
                Object.keys(cursor).length > 0);
          if (
            latestBinding === undefined ||
            !hasCursor ||
            readPersistedHistoryOwed(latestBinding.runtimePayload) ||
            readPersistedEarlyUnused(latestBinding.runtimePayload)
          ) {
            return false;
          }
          // Re-check live status after binding lookup so a compaction or turn
          // that started during the lookup aborts before running `beforeStop`.
          if (!isLiveSessionStillReapable(yield* getSession(input.threadId))) {
            return false;
          }
        }
        if (input.beforeStop !== undefined) {
          yield* input.beforeStop();
        }
        // Re-check live session right before stopping so automatic compaction
        // or a new turn started during `beforeStop` is never killed mid-flight.
        if (!isLiveSessionStillReapable(yield* getSession(input.threadId))) {
          return false;
        }
        const standbysToDiscard: Array<readonly [string, ActiveStandbyEntry]> = [];
        for (const [slotKey, entry] of activeStandbys) {
          if (slotKey === input.threadId || entry.warmedByThreadId === input.threadId) {
            standbysToDiscard.push([slotKey, entry] as const);
          }
        }
        for (const [slotKey, entry] of standbysToDiscard) {
          yield* evictStandbyEntry(slotKey, entry);
        }
        if (!isLiveSessionStillReapable(yield* getSession(input.threadId))) {
          return false;
        }
        const stopped = yield* stopSessionCore({
          threadId: input.threadId,
          shouldAbort: (live) => !isLiveSessionStillReapable(live),
        });
        if (!stopped) {
          return false;
        }
        turnLatency.sessionStopped(input.threadId);
        if (input.afterStop !== undefined) {
          yield* input.afterStop();
        }
        return true;
      }),
    );
  });

  /** Stops the key's runtime and marks its binding stopped; nothing else. */
  const stopSessionCore = Effect.fn("stopSessionCore")(function* (input: {
    readonly threadId: ThreadId;
    readonly shouldAbort?: (live: ProviderSession | undefined) => boolean;
  }) {
    let metricProvider = "unknown";
    return yield* Effect.gen(function* () {
      const routed = yield* resolveRoutableSession({
        threadId: input.threadId,
        operation: "ProviderService.stopSession",
        allowRecovery: false,
      });
      metricProvider = routed.adapter.provider;
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "stop-session",
        "provider.kind": routed.adapter.provider,
        "provider.thread_id": input.threadId,
      });
      // The cursor as the runtime last had it: an ACP agent records where
      // each prompt landed after its turn ends, past the turn's own save.
      let lastResumeCursor: unknown;
      if (routed.isActive) {
        let liveSession = (yield* routed.adapter.listSessions()).find(
          (session) => session.threadId === routed.threadId,
        );
        if (input.shouldAbort !== undefined && input.shouldAbort(liveSession)) {
          return false;
        }
        lastResumeCursor = liveSession?.resumeCursor;
        // A thread the session fence holds is stopping for a move: what its
        // agent started is noted first, so the move can prove it gone
        // (quiesceThread). Every other stop skips the process table.
        if (
          routed.adapter.noteBeforeStop !== undefined &&
          (yield* admission.refusal(parseSessionKey(routed.threadId).threadId)) !== null
        ) {
          yield* routed.adapter.noteBeforeStop(routed.threadId);
          if (input.shouldAbort !== undefined) {
            liveSession = (yield* routed.adapter.listSessions()).find(
              (session) => session.threadId === routed.threadId,
            );
            if (input.shouldAbort(liveSession)) {
              return false;
            }
            lastResumeCursor = liveSession?.resumeCursor;
          }
        }
        // Two stops of one session can race (a move's quiesce and the
        // reactor's session stop): the one that finds it already gone, or
        // closed, has nothing left to stop.
        yield* routed.adapter.stopSession(routed.threadId).pipe(
          Effect.catchTags({
            ProviderAdapterSessionNotFoundError: () => Effect.void,
            ProviderAdapterSessionClosedError: () => Effect.void,
          }),
        );
      } else if (input.shouldAbort !== undefined && input.shouldAbort(undefined)) {
        return false;
      }
      const stoppedRunning = managedTurnRunning.get(input.threadId);
      if (stoppedRunning !== undefined && stoppedRunning.instanceId === routed.instanceId) {
        managedTurnRunning.delete(input.threadId);
      }
      const stoppedGoal = managedGoals.get(input.threadId);
      if (stoppedGoal !== undefined && stoppedGoal.providerInstanceId === routed.instanceId) {
        flushManagedGoalTurnTokens(stoppedGoal);
        stoppedGoal.boundTurnId = null;
        stoppedGoal.awaitingTurnStart = false;
        stoppedGoal.pendingPromptKind = null;
        if (stoppedGoal.snapshot.status === "active") {
          const nowMs = yield* Clock.currentTimeMillis;
          stoppedGoal.snapshot = {
            ...stoppedGoal.snapshot,
            status: "paused",
            timeUsedSeconds: accumulateManagedGoalElapsedSeconds(stoppedGoal, nowMs),
            updatedAt: yield* nowIso,
          };
          stoppedGoal.activeSinceMs = null;
          stoppedGoal.revision = allocateManagedGoalRevision();
        }
      }
      // A side answer's runtime is disposable: nothing ever resumes it, so
      // its binding goes with it rather than piling up as "stopped".
      if (parseSessionKey(input.threadId).kind === "side") {
        yield* directory.deleteBinding(input.threadId);
      } else {
        yield* directory.upsert({
          threadId: input.threadId,
          provider: routed.adapter.provider,
          providerInstanceId: routed.instanceId,
          status: "stopped",
          ...(lastResumeCursor !== undefined ? { resumeCursor: lastResumeCursor } : {}),
          runtimePayload: {
            activeTurnId: null,
          },
        });
      }
      yield* analytics.record(
        "provider.session.stopped",
        analyticsAgentProperties({
          provider: routed.adapter.provider,
          communityAgentId: yield* communityAgentIdOf(routed.instanceId),
        }),
      );
      return true;
    }).pipe(
      withMetrics({
        counter: providerSessionsTotal,
        outcomeAttributes: () =>
          providerMetricAttributes(metricProvider, {
            operation: "stop",
          }),
      }),
    );
  });

  const reconcileActiveSession = (
    operation: string,
    session: ProviderSession,
    binding: ProviderRuntimeBinding | undefined,
    handoffEpochBefore: number | undefined,
  ): Effect.Effect<ProviderSession | undefined> =>
    Effect.gen(function* () {
      if (!binding) {
        return session;
      }

      const overrides: {
        resumeCursor?: ProviderSession["resumeCursor"];
        runtimeMode?: ProviderSession["runtimeMode"];
        providerInstanceId?: ProviderSession["providerInstanceId"];
      } = {};
      overrides.providerInstanceId = dieOnMissingBindingInstanceId(operation, binding);
      if (
        binding.provider !== session.provider ||
        overrides.providerInstanceId !== session.providerInstanceId
      ) {
        // A replacement start registers the new runtime before stopping the
        // outgoing session and updating the persisted binding. Omit only the
        // mismatched half belonging to that transition (in flight, or
        // completed between our adapter snapshot and binding read) so real
        // out-of-band binding corruption still dies loudly.
        const inFlight = startingInstancesByThread.get(session.threadId);
        const matchesInFlightHandoff =
          inFlight !== undefined &&
          ((session.providerInstanceId === inFlight.toInstanceId &&
            overrides.providerInstanceId === inFlight.fromInstanceId) ||
            (session.providerInstanceId === inFlight.fromInstanceId &&
              overrides.providerInstanceId === inFlight.toInstanceId));
        const completedDuringSnapshot =
          handoffEpochByThread.get(session.threadId) !== handoffEpochBefore;
        const lastHandoff = completedDuringSnapshot
          ? lastHandoffByThread.get(session.threadId)
          : undefined;
        const matchesCompletedHandoff =
          lastHandoff !== undefined &&
          session.providerInstanceId === lastHandoff.fromInstanceId &&
          overrides.providerInstanceId === lastHandoff.toInstanceId;
        if (matchesInFlightHandoff || matchesCompletedHandoff) {
          return undefined;
        }
        if (binding.provider !== session.provider) {
          return yield* Effect.die(
            new Error(
              `${operation}: thread '${session.threadId}' is active on provider '${session.provider}' but persisted binding names provider '${binding.provider}'.`,
            ),
          );
        }
        return yield* Effect.die(
          new Error(
            `${operation}: thread '${session.threadId}' is active on provider instance '${session.providerInstanceId}' but persisted binding names '${overrides.providerInstanceId}'.`,
          ),
        );
      }
      if (session.resumeCursor === undefined && binding.resumeCursor !== undefined) {
        overrides.resumeCursor = binding.resumeCursor;
      }
      if (binding.runtimeMode !== undefined) {
        overrides.runtimeMode = binding.runtimeMode;
      }
      return Object.assign({}, session, overrides);
    });

  const listSessions: ProviderServiceShape["listSessions"] = Effect.fn("listSessions")(
    function* () {
      const handoffEpochBefore = new Map(handoffEpochByThread);
      const currentAdapters = yield* getAdapterEntries;
      const sessionsByProvider = yield* Effect.forEach(
        currentAdapters,
        ([instanceId, adapter]) =>
          adapter.listSessions().pipe(
            Effect.map((sessions) =>
              sessions.map((session) => ({
                ...session,
                providerInstanceId: instanceId,
              })),
            ),
          ),
        { concurrency: "unbounded" },
      );
      const activeSessions = sessionsByProvider.flatMap((sessions) => sessions);
      if (activeSessions.length === 0) {
        return [];
      }
      const activeThreadIds = Array.from(
        new Set(activeSessions.map((session) => session.threadId)),
      );
      const bindingsByThreadId = new Map<ThreadId, ProviderRuntimeBinding>();
      let loadedBatched = false;
      if (activeThreadIds.length > 1 && directory.getBindingsByThreadIds) {
        const batched = yield* directory
          .getBindingsByThreadIds(activeThreadIds)
          .pipe(Effect.option);
        if (Option.isSome(batched)) {
          for (const binding of batched.value) {
            bindingsByThreadId.set(binding.threadId, binding);
          }
          loadedBatched = true;
        }
      }
      if (!loadedBatched) {
        const persistedBindings = yield* Effect.forEach(
          activeThreadIds,
          (threadId) =>
            directory
              .getBinding(threadId)
              .pipe(Effect.orElseSucceed(() => Option.none<ProviderRuntimeBinding>())),
          { concurrency: "unbounded" },
        );
        for (const bindingOption of persistedBindings) {
          const binding = Option.getOrUndefined(bindingOption);
          if (binding) {
            bindingsByThreadId.set(binding.threadId, binding);
          }
        }
      }

      const sessions: ProviderSession[] = [];
      for (const session of activeSessions) {
        const reconciled = yield* reconcileActiveSession(
          "ProviderService.listSessions",
          session,
          bindingsByThreadId.get(session.threadId),
          handoffEpochBefore.get(session.threadId),
        );
        if (reconciled !== undefined) {
          sessions.push(reconciled);
        }
      }
      return sessions;
    },
  );

  const getSession: NonNullable<ProviderServiceShape["getSession"]> = Effect.fn("getSession")(
    function* (threadId: ThreadId) {
      const handoffEpochBefore = handoffEpochByThread.get(threadId);
      const bindingOption = yield* directory
        .getBinding(threadId)
        .pipe(Effect.orElseSucceed(() => Option.none<ProviderRuntimeBinding>()));
      const binding = Option.getOrUndefined(bindingOption);
      const inFlight = startingInstancesByThread.get(threadId);

      // Fast path: when a binding names a single provider instance and no
      // handoff/restart occurred around the lookup, inspect only that adapter.
      // On a miss or concurrent restart, fall through to cross-adapter
      // reconciliation so binding/runtime conflicts are still detected.
      if (binding?.providerInstanceId !== undefined && inFlight === undefined) {
        const instanceId = binding.providerInstanceId;
        const adapterOption = yield* registry.getByInstance(instanceId).pipe(Effect.option);
        if (Option.isSome(adapterOption)) {
          const adapterSessions = yield* adapterOption.value.listSessions();
          const matched = adapterSessions.find((session) => session.threadId === threadId);
          if (
            matched !== undefined &&
            startingInstancesByThread.get(threadId) === undefined &&
            handoffEpochByThread.get(threadId) === handoffEpochBefore
          ) {
            return yield* reconcileActiveSession(
              "ProviderService.getSession",
              { ...matched, providerInstanceId: instanceId },
              binding,
              handoffEpochBefore,
            );
          }
        }
      }

      const fallbackEpochBefore = handoffEpochByThread.get(threadId);
      const currentAdapters = yield* getAdapterEntries;
      const sessionsByProvider = yield* Effect.forEach(
        currentAdapters,
        ([instanceId, adapter]) =>
          adapter.listSessions().pipe(
            Effect.map((sessions) => {
              const matched = sessions.find((session) => session.threadId === threadId);
              return matched ? { ...matched, providerInstanceId: instanceId } : undefined;
            }),
          ),
        { concurrency: "unbounded" },
      );
      const latestBinding = Option.getOrUndefined(
        yield* directory
          .getBinding(threadId)
          .pipe(Effect.orElseSucceed(() => Option.none<ProviderRuntimeBinding>())),
      );
      for (const candidate of sessionsByProvider) {
        if (candidate === undefined) continue;
        const reconciled = yield* reconcileActiveSession(
          "ProviderService.getSession",
          candidate,
          latestBinding,
          fallbackEpochBefore,
        );
        if (reconciled !== undefined) {
          return reconciled;
        }
      }
      return undefined;
    },
  );

  const getCapabilities: ProviderServiceShape["getCapabilities"] = (instanceId, goal) =>
    registry.getByInstance(instanceId).pipe(
      Effect.map((adapter) =>
        // The managed loop always saves a check count. Muse's native goals omit it.
        usesManagedGoals(adapter) ||
        (adapter.needsManagedGoal !== undefined && goal?.checks !== undefined)
          ? {
              ...adapter.capabilities,
              threadGoals: "supported" as const,
              threadGoalPause: "supported" as const,
              threadGoalBudget: managedGoalSupportsBudget(adapter)
                ? ("supported" as const)
                : ("unsupported" as const),
              managedThreadGoals: true,
            }
          : adapter.capabilities,
      ),
    );

  const getInstanceInfo: ProviderServiceShape["getInstanceInfo"] = (instanceId) =>
    registry.getInstanceInfo(instanceId);

  const rollbackConversation: ProviderServiceShape["rollbackConversation"] = Effect.fn(
    "rollbackConversation",
  )(function* (rawInput) {
    const input = yield* decodeInputOrValidationError({
      operation: "ProviderService.rollbackConversation",
      schema: ProviderRollbackConversationInput,
      payload: rawInput,
    });
    if (input.numTurns === 0) {
      return { conversationRolledBack: true };
    }
    let metricProvider = "unknown";
    return yield* withTurnAdmissionInFlight(
      input.threadId,
      Effect.gen(function* () {
        // Using an early session makes it the thread's.
        yield* adoptEarlySession(input.threadId);
        const forgotten = yield* forgetByStartingOver(input.threadId, input.numTurns);
        if (forgotten !== undefined) return { conversationRolledBack: forgotten };
        const routed = yield* resolveRoutableSession({
          threadId: input.threadId,
          operation: "ProviderService.rollbackConversation",
          allowRecovery: true,
        });
        metricProvider = routed.adapter.provider;
        yield* Effect.annotateCurrentSpan({
          "provider.operation": "rollback-conversation",
          "provider.kind": routed.adapter.provider,
          "provider.thread_id": input.threadId,
          "provider.rollback_turns": input.numTurns,
          "provider.rollback_target_user_message_id": input.targetUserMessageId ?? "",
        });
        const rolledBack = yield* routed.adapter.rollbackThread(
          routed.threadId,
          input.numTurns,
          input.targetUserMessageId !== undefined
            ? { targetUserMessageId: input.targetUserMessageId }
            : undefined,
        );
        // Rollbacks may adopt a new provider thread (Codex rolls back by
        // forking); re-persist the binding so a restart before the next turn
        // resumes the rolled-back thread instead of the superseded one.
        const rolledBackSession = (yield* routed.adapter.listSessions()).find(
          (session) => session.threadId === routed.threadId,
        );
        if (rolledBackSession !== undefined) {
          yield* upsertSessionBinding(rolledBackSession, routed.threadId);
        }
        yield* analytics.record("provider.conversation.rolled_back", {
          ...analyticsAgentProperties({
            provider: routed.adapter.provider,
            communityAgentId: yield* communityAgentIdOf(routed.instanceId),
          }),
          turns: input.numTurns,
        });
        return {
          conversationRolledBack:
            rolledBack.conversationRolledBack ??
            routed.adapter.capabilities.conversationRollback !== "none",
        };
      }),
    ).pipe(
      withMetrics({
        counter: providerTurnsTotal,
        outcomeAttributes: () =>
          providerMetricAttributes(metricProvider, {
            operation: "rollback",
          }),
      }),
    );
  });

  /**
   * Forgets a saved conversation in the thread's binding (see
   * readPersistedHistoryOwed): its cursor goes, the history is owed, and no
   * runtime is named any more, so no older session's acknowledgement clears
   * the debt. With `onlySession`, only while the binding still holds that
   * session (a lost session's late exit leaves its replacement alone).
   * False when the binding couldn't be read or written; the agent then
   * remembers.
   */
  const forgetConversation = (threadId: ThreadId, options?: { readonly onlySession?: string }) =>
    Effect.gen(function* () {
      // A forget that names its runtime checks and writes in one step: a
      // replacement started meanwhile keeps its conversation.
      if (options?.onlySession !== undefined) {
        yield* directory.patchIfSession({
          threadId,
          sessionCreatedAt: options.onlySession,
          runtimePayload: { historyOwed: true, sessionCreatedAt: null },
          clearResumeCursor: true,
        });
        return true;
      }
      const binding = Option.getOrUndefined(yield* directory.getBinding(threadId));
      if (binding === undefined) return true;
      yield* directory.upsert({
        threadId,
        provider: binding.provider,
        ...(binding.providerInstanceId !== undefined
          ? { providerInstanceId: binding.providerInstanceId }
          : {}),
        resumeCursor: null,
        runtimePayload: { historyOwed: true, sessionCreatedAt: null },
      });
      return true;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("provider service could not forget a conversation", {
          threadId,
          cause: Cause.pretty(cause),
        }).pipe(Effect.as(false)),
      ),
    );

  /**
   * A revert for an agent that forgets by starting over (`new-session`): a
   * live runtime stops what it runs and ends (its `rollbackThread`), then the
   * binding forgets the conversation. Nothing is started for it. Undefined
   * for every other agent, which `rollbackConversation` handles as before.
   */
  /**
   * Removes on-disk conversation state for a deleted or retired thread session
   * without spawning a stopped agent process. Collects every resume cursor still
   * bound to other threads on the same provider instance so shared records are
   * never touched.
   */
  const deleteStoredSessionFiles = (input: {
    readonly adapter: ProviderAdapterShape<ProviderAdapterError>;
    readonly instanceId: ProviderInstanceId | undefined;
    readonly excludeThreadId: ThreadId;
    readonly resumeCursor: unknown;
  }) =>
    Effect.gen(function* () {
      const del = input.adapter.deleteStoredSession;
      if (del === undefined || input.resumeCursor === undefined || input.resumeCursor === null) {
        return;
      }
      // Do not swallow directory lookup failures: an incomplete protection set
      // could delete a conversation still shared by another thread.
      const otherThreadIds = yield* directory.listThreadIds();
      const protectedCursors: Array<unknown> = [];
      for (const otherId of otherThreadIds) {
        if (otherId === input.excludeThreadId) continue;
        const otherBinding = Option.getOrUndefined(yield* directory.getBinding(otherId));
        if (
          otherBinding !== undefined &&
          otherBinding.providerInstanceId === input.instanceId &&
          otherBinding.resumeCursor !== undefined &&
          otherBinding.resumeCursor !== null
        ) {
          protectedCursors.push(otherBinding.resumeCursor);
        }
      }
      yield* del({ resumeCursor: input.resumeCursor, protectedCursors });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("provider service skipped stored session cleanup", {
          threadId: input.excludeThreadId,
          cause: Cause.pretty(cause),
        }),
      ),
    );

  const forgetByStartingOver = (threadId: ThreadId, numTurns: number) =>
    Effect.gen(function* () {
      // A binding that can't be read fails the revert: whether something of
      // the agent still runs can't be known.
      const binding = Option.getOrUndefined(yield* directory.getBinding(threadId));
      // No saved conversation: nothing can bring the reverted turns back.
      if (binding === undefined) return true;
      if (binding.providerInstanceId === undefined) return undefined;
      const adapter = yield* registry
        .getByInstance(binding.providerInstanceId)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (adapter?.capabilities.conversationRollback !== "new-session") return undefined;
      if (yield* adapter.hasSession(threadId)) {
        // A rollback that can't stop the work ends the runtime instead; one
        // that can't be ended either fails the revert.
        yield* adapter.rollbackThread(threadId, numTurns).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("provider service ends a runtime its rollback couldn't stop", {
              threadId,
              cause: Cause.pretty(cause),
            }).pipe(Effect.andThen(adapter.stopSession(threadId))),
          ),
        );
      }
      // A runtime that is stopping (hasSession no longer reports it) can
      // still write through a command it started: the files wait until its
      // process is gone (whenStopped). A wait past the limit ends the runtime;
      // one that still won't go fails the revert.
      const whenStopped = adapter.whenStopped;
      if (whenStopped !== undefined) {
        const gone = yield* whenStopped(threadId).pipe(Effect.timeoutOption(REVERT_STOP_WAIT));
        if (Option.isNone(gone)) {
          yield* Effect.logWarning("provider service ends a runtime still stopping at a revert", {
            threadId,
          });
          // Bounded too: a stop already stalled may hold the lock this one waits for.
          yield* adapter
            .stopSession(threadId)
            .pipe(Effect.ignore, Effect.timeoutOption(REVERT_STOP_WAIT));
          const ended = yield* whenStopped(threadId).pipe(Effect.timeoutOption(REVERT_STOP_WAIT));
          if (Option.isNone(ended)) {
            return yield* new ProviderAdapterRequestError({
              provider: adapter.provider,
              method: "rollbackThread",
              detail: "The agent's process did not stop.",
            });
          }
        }
      }
      const forgotten = yield* forgetConversation(threadId);
      if (forgotten) {
        yield* deleteStoredSessionFiles({
          adapter,
          instanceId: binding.providerInstanceId,
          excludeThreadId: threadId,
          resumeCursor: binding.resumeCursor,
        });
      }
      yield* analytics.record("provider.conversation.rolled_back", {
        ...analyticsAgentProperties({
          provider: adapter.provider,
          communityAgentId: yield* communityAgentIdOf(binding.providerInstanceId),
        }),
        turns: numTurns,
      });
      return forgotten;
    });

  const noteHistoryDelivered: ProviderServiceShape["noteHistoryDelivered"] = ({
    threadId,
    sessionCreatedAt,
  }) =>
    // Checked and written in one step: another runtime than the one that
    // sent it (a replacement started meanwhile) still owes it.
    directory
      .patchIfSession({ threadId, sessionCreatedAt, runtimePayload: { historyOwed: false } })
      .pipe(Effect.asVoid, Effect.ignoreCause({ log: true }));

  /**
   * Every provider session key of a thread: its own agent first, then any
   * room agents. A subagent lives inside exactly one of those runtimes, and
   * callers only know the thread, so subagent operations try each in turn.
   */
  const threadSessionKeys = (threadId: ThreadId) =>
    (directory.listThreadIdsForThread
      ? directory.listThreadIdsForThread(threadId)
      : directory.listThreadIds()
    ).pipe(
      Effect.map((keys) => [
        threadId,
        ...keys.filter((key) => key !== threadId && sessionKeyThreadId(key) === threadId),
      ]),
      Effect.catch(() => Effect.succeed([threadId])),
    );

  /** Run `attempt` against each of a thread's session keys until one succeeds. */
  const firstSucceedingSessionKey = <A, E, R>(
    threadId: ThreadId,
    attempt: (sessionKey: ThreadId) => Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const keys = yield* threadSessionKeys(threadId);
      let result = attempt(keys[0] ?? threadId);
      for (const key of keys.slice(1)) {
        result = result.pipe(Effect.catch(() => attempt(key)));
      }
      return yield* result;
    });

  const readSubagentTranscript: ProviderServiceShape["readSubagentTranscript"] = Effect.fn(
    "readSubagentTranscript",
  )(function* (rawInput) {
    const input = yield* decodeInputOrValidationError({
      operation: "ProviderService.readSubagentTranscript",
      schema: ProviderSubagentTranscriptInput,
      payload: rawInput,
    });
    return yield* firstSucceedingSessionKey(input.threadId, (sessionKey) =>
      Effect.gen(function* () {
        const routed = yield* resolveRoutableSession({
          threadId: sessionKey,
          operation: "ProviderService.readSubagentTranscript",
          allowRecovery: true,
          recoverWhen: (adapter) => adapter.readSubagentTranscript !== undefined,
        });
        yield* Effect.annotateCurrentSpan({
          "provider.operation": "read-subagent-transcript",
          "provider.kind": routed.adapter.provider,
          "provider.thread_id": sessionKey,
        });
        const readTranscript = routed.adapter.readSubagentTranscript;
        if (readTranscript === undefined) {
          return yield* toValidationError(
            "ProviderService.readSubagentTranscript",
            `Provider '${routed.adapter.provider}' does not expose subagent transcripts.`,
          );
        }
        return yield* readTranscript(routed.threadId, input);
      }),
    );
  });

  const resolveSwarmTargets = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const keys = yield* threadSessionKeys(threadId);
      const targets: Array<{
        readonly sessionKey: ThreadId;
        readonly adapter: ProviderAdapterShape<ProviderAdapterError>;
        readonly resumeCursor: unknown;
      }> = [];
      const seenKeys = new Set<string>();
      for (const sessionKey of keys) {
        if (seenKeys.has(sessionKey)) continue;
        seenKeys.add(sessionKey);
        const binding = Option.getOrUndefined(
          yield* directory.getBinding(sessionKey).pipe(Effect.orElseSucceed(() => Option.none())),
        );
        if (binding !== undefined) {
          const adapter = yield* Effect.gen(function* () {
            const instanceId = yield* requireBindingInstanceId(
              "ProviderService.resolveSwarmTargets",
              binding,
            );
            return yield* registry.getByInstance(instanceId);
          }).pipe(Effect.orElseSucceed(() => undefined));
          if (adapter?.swarm !== undefined) {
            targets.push({ sessionKey, adapter, resumeCursor: binding.resumeCursor });
          }
          continue;
        }
        // In-flight session whose persisted binding has not flushed yet.
        const entries = yield* getAdapterEntries.pipe(Effect.orElseSucceed(() => []));
        for (const [, adapter] of entries) {
          if (adapter.swarm === undefined) continue;
          const live = yield* adapter
            .hasSession(sessionKey)
            .pipe(Effect.orElseSucceed(() => false));
          if (live) {
            targets.push({ sessionKey, adapter, resumeCursor: undefined });
            break;
          }
        }
      }
      return targets;
    });

  const readSwarmState: ProviderServiceShape["readSwarmState"] = Effect.fn("readSwarmState")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.readSwarmState",
        schema: SwarmReadStateInput,
        payload: rawInput,
      });
      const targets = yield* resolveSwarmTargets(input.threadId);
      const swarms: Array<SwarmSnapshot> = [];
      const seenSwarmIds = new Set<string>();
      const scrubText = (value: string) => secretScrubber.scrubText(value).text;
      for (const target of targets) {
        const readState = target.adapter.swarm?.readState;
        if (readState === undefined) continue;
        const snapshot = yield* readState({
          threadId: target.sessionKey,
          resumeCursor: target.resumeCursor,
          ...(input.swarmId !== undefined ? { swarmId: input.swarmId } : {}),
          ...(input.postLimit !== undefined ? { postLimit: input.postLimit } : {}),
          ...(input.aroundSeq !== undefined ? { aroundSeq: input.aroundSeq } : {}),
          scrubText,
        }).pipe(Effect.orElseSucceed(() => undefined));
        if (snapshot !== undefined && !seenSwarmIds.has(snapshot.swarmId)) {
          seenSwarmIds.add(snapshot.swarmId);
          swarms.push(snapshot);
        }
      }
      return { swarms };
    },
  );

  const readSwarmMemberTranscript: ProviderServiceShape["readSwarmMemberTranscript"] = Effect.fn(
    "readSwarmMemberTranscript",
  )(function* (rawInput) {
    const input = yield* decodeInputOrValidationError({
      operation: "ProviderService.readSwarmMemberTranscript",
      schema: SwarmReadMemberTranscriptInput,
      payload: rawInput,
    });
    const targets = yield* resolveSwarmTargets(input.threadId);
    for (const target of targets) {
      const swarmApi = target.adapter.swarm;
      if (swarmApi === undefined) continue;
      // Only route to the exact session key whose swarm matches `swarmId`
      // (`<sessionKey>::<acpSessionId>`, where `<acpSessionId>` has no `::`).
      const prefix = `${target.sessionKey}::`;
      if (!input.swarmId.startsWith(prefix) || input.swarmId.slice(prefix.length).includes("::")) {
        continue;
      }
      return yield* swarmApi.readMemberTranscript({
        threadId: target.sessionKey,
        resumeCursor: target.resumeCursor,
        swarmId: input.swarmId,
        memberId: input.memberId,
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.offset !== undefined ? { offset: input.offset } : {}),
        ...(input.fromEnd !== undefined ? { fromEnd: input.fromEnd } : {}),
      });
    }
    return yield* toValidationError(
      "ProviderService.readSwarmMemberTranscript",
      "That swarm is not on this thread.",
    );
  });

  const readCommandOutput: ProviderServiceShape["readCommandOutput"] = Effect.fn(
    "readCommandOutput",
  )(function* (rawInput) {
    const input = yield* decodeInputOrValidationError({
      operation: "ProviderService.readCommandOutput",
      schema: ProviderCommandOutputInput,
      payload: rawInput,
    });
    // The command may be a room agent's, and only one session knows it, so
    // each live session is asked in turn; none is started to answer.
    let pending = false;
    for (const sessionKey of yield* threadSessionKeys(input.threadId)) {
      const answer = yield* Effect.gen(function* () {
        const routed = yield* resolveRoutableSession({
          threadId: sessionKey,
          operation: "ProviderService.readCommandOutput",
          allowRecovery: false,
        });
        const read = routed.adapter.readCommandOutput;
        if (!routed.isActive || read === undefined) return undefined;
        return yield* read(routed.threadId, input.toolCallId);
      }).pipe(Effect.orElseSucceed(() => undefined));
      if (answer?.status === "running") {
        // Hidden whole, then cut: a cut first could leave part of a key.
        return {
          status: "running",
          tail: secretScrubber
            .scrubText(answer.output, { cutTail: true })
            .text.slice(-COMMAND_OUTPUT_TAIL_CHARS),
          totalBytes: answer.totalBytes,
        } as const;
      }
      if (answer?.status === "pending") pending = true;
    }
    return { status: pending ? "pending" : "unavailable" } as const;
  });

  const agentSession: ProviderServiceShape["agentSession"] = Effect.fn("agentSession")(
    function* (input) {
      const routed = yield* resolveRoutableSession({
        threadId: input.sessionKey,
        operation: "ProviderService.agentSession",
        allowRecovery: input.recover,
      }).pipe(Effect.orElseSucceed(() => null));
      if (routed === null || !routed.isActive) return null;
      if (input.providerInstanceId !== null && routed.instanceId !== input.providerInstanceId) {
        return null;
      }
      const sessions = yield* routed.adapter.listSessions();
      const session = sessions.find((candidate) => candidate.threadId === routed.threadId);
      return {
        adapter: routed.adapter,
        sessionKey: routed.threadId,
        providerThreadId: session?.providerThreadId ?? null,
      };
    },
  );

  const sendSubagentInput: ProviderServiceShape["sendSubagentInput"] = Effect.fn(
    "sendSubagentInput",
  )(function* (rawInput) {
    const input = yield* decodeInputOrValidationError({
      operation: "ProviderService.sendSubagentInput",
      schema: ProviderSubagentInputRequest,
      payload: rawInput,
    });
    return yield* firstSucceedingSessionKey(input.threadId, (sessionKey) =>
      Effect.gen(function* () {
        // Using an early session makes it the thread's.
        yield* adoptEarlySession(sessionKey);
        const routed = yield* resolveRoutableSession({
          threadId: sessionKey,
          operation: "ProviderService.sendSubagentInput",
          allowRecovery: false,
        });
        yield* Effect.annotateCurrentSpan({
          "provider.operation": "send-subagent-input",
          "provider.kind": routed.adapter.provider,
          "provider.thread_id": sessionKey,
        });
        const send = routed.adapter.sendSubagentInput;
        if (send === undefined) {
          return yield* new ProviderValidationError({
            operation: "ProviderService.sendSubagentInput",
            issue: `Provider '${routed.adapter.provider}' does not accept direct input to subagents.`,
            code: "subagent_input_unsupported_provider",
          });
        }
        return yield* send(routed.threadId, input);
      }),
    );
  });

  const deleteThread: ProviderServiceShape["deleteThread"] = Effect.fn("deleteThread")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.deleteThread",
        schema: ProviderDeleteThreadInput,
        payload: rawInput,
      });
      // A room's added agents run under their own session keys; they go with
      // the thread. Best-effort, like the rest of deletion cleanup. A side
      // answer's runtime is only stopped: it is a disposable copy, and a
      // native delete could reach the conversation it copied.
      const keys = yield* directory.listThreadIds();
      for (const key of keys) {
        const target = parseSessionKey(key);
        if (target.kind !== "side" || target.threadId !== input.threadId) continue;
        yield* stopSession({ threadId: key }).pipe(
          Effect.catchCause((cause) =>
            Effect.logDebug("provider thread delete skipped a side answer runtime", {
              threadId: input.threadId,
              sessionKey: key,
              cause: Cause.pretty(cause),
            }),
          ),
        );
      }
      const agentKeys = keys.filter(
        (key) => key !== input.threadId && sessionKeyThreadId(key) === input.threadId,
      );
      for (const key of agentKeys) {
        managedGoals.delete(key);
        managedTurnRunning.delete(key);
        managedLatestContextTokens.delete(key);
        yield* deleteProviderThreadByKey(key).pipe(
          Effect.catchCause((cause) =>
            Effect.logDebug("provider thread delete skipped a room agent session", {
              threadId: input.threadId,
              sessionKey: key,
              cause: Cause.pretty(cause),
            }),
          ),
        );
      }
      managedGoals.delete(input.threadId);
      managedTurnRunning.delete(input.threadId);
      managedLatestContextTokens.delete(input.threadId);
      yield* deleteProviderThreadByKey(input.threadId);
    },
  );

  const inspectThreadStoredSessions: NonNullable<
    ProviderServiceShape["inspectThreadStoredSessions"]
  > = Effect.fn("inspectThreadStoredSessions")(function* (threadIds) {
    const targetSet = new Set<ThreadId>(threadIds);
    if (targetSet.size === 0) {
      return { targets: [], unmeasuredThreadIds: [] };
    }
    const allBindings = yield* directory
      .listBindings()
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<Awaited<never>>));
    const protectedCursorsByInstance = new Map<ProviderInstanceId, Array<unknown>>();

    for (const binding of allBindings) {
      const parsedKey = parseSessionKey(binding.threadId);
      const belongsToBatch =
        parsedKey.kind !== "side" && targetSet.has(sessionKeyThreadId(binding.threadId));
      if (!belongsToBatch && binding.resumeCursor !== undefined && binding.resumeCursor !== null) {
        const instanceId =
          binding.providerInstanceId ?? defaultInstanceIdForDriver(binding.provider);
        const list = protectedCursorsByInstance.get(instanceId) ?? [];
        list.push(binding.resumeCursor);
        protectedCursorsByInstance.set(instanceId, list);
      }
    }

    const targetsByPath = new Map<
      string,
      { readonly path: string; bytes: number; readonly threadIds: Set<ThreadId> }
    >();
    const unmeasuredThreadIds = new Set<ThreadId>();
    const admissionCache = new Map<ThreadId, boolean>();

    for (const binding of allBindings) {
      const parsedKey = parseSessionKey(binding.threadId);
      if (parsedKey.kind === "side") continue;
      const baseThreadId = sessionKeyThreadId(binding.threadId);
      if (!targetSet.has(baseThreadId)) continue;

      let admitted = admissionCache.get(baseThreadId);
      if (admitted === undefined) {
        admitted = (yield* admission.refusal(baseThreadId)) === null;
        admissionCache.set(baseThreadId, admitted);
      }
      if (!admitted) continue;

      const instanceId = binding.providerInstanceId ?? defaultInstanceIdForDriver(binding.provider);
      const adapterOption = yield* registry.getByInstance(instanceId).pipe(Effect.option);
      if (Option.isNone(adapterOption)) continue;
      const adapter = adapterOption.value;

      if (
        adapter.measureStoredSession !== undefined &&
        binding.resumeCursor !== undefined &&
        binding.resumeCursor !== null
      ) {
        const protectedCursors = protectedCursorsByInstance.get(instanceId) ?? [];
        const measured = yield* adapter
          .measureStoredSession({
            resumeCursor: binding.resumeCursor,
            protectedCursors,
          })
          .pipe(Effect.catchCause(() => Effect.succeed([])));
        for (const item of measured) {
          const canonical = NodePath.resolve(item.path);
          const existing = targetsByPath.get(canonical);
          if (existing) {
            existing.bytes = Math.max(existing.bytes, item.bytes);
            existing.threadIds.add(baseThreadId);
          } else {
            targetsByPath.set(canonical, {
              path: canonical,
              bytes: item.bytes,
              threadIds: new Set([baseThreadId]),
            });
          }
        }
      } else if (adapter.deleteThread !== undefined) {
        unmeasuredThreadIds.add(baseThreadId);
      }
    }

    return {
      targets: [...targetsByPath.values()].map((entry) => ({
        path: entry.path,
        bytes: entry.bytes,
        threadIds: [...entry.threadIds],
      })),
      unmeasuredThreadIds: [...unmeasuredThreadIds],
    };
  });

  const deleteProviderThreadByKey = Effect.fn("deleteProviderThreadByKey")(function* (
    threadId: ThreadId,
  ) {
    const input = { threadId };
    let metricProvider = "unknown";
    return yield* Effect.gen(function* () {
      // A fenced thread's runtime isn't brought back just to delete its
      // transcript: only its binding goes (and a live runtime, if any).
      const admitted =
        (yield* admission.refusal(parseSessionKey(input.threadId).threadId)) === null;
      const routed = yield* resolveRoutableSession({
        threadId: input.threadId,
        operation: "ProviderService.deleteThread",
        allowRecovery: admitted,
        recoverWhen: (adapter) => adapter.deleteThread !== undefined,
      });
      turnLatency.sessionStopped(input.threadId);
      earlySessions.forget(input.threadId);
      metricProvider = routed.adapter.provider;
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "delete-thread",
        "provider.kind": routed.adapter.provider,
        "provider.thread_id": input.threadId,
        "provider.native_delete_supported": routed.adapter.deleteThread !== undefined,
      });
      const bindingBeforeDelete = Option.getOrUndefined(
        yield* directory.getBinding(input.threadId).pipe(Effect.orElseSucceed(() => Option.none())),
      );
      let stoppedConfirmed = true;
      if (routed.adapter.deleteThread && (admitted || routed.isActive)) {
        yield* routed.adapter.deleteThread(routed.threadId);
      } else {
        if (routed.isActive) {
          yield* routed.adapter.stopSession(routed.threadId);
        }
        // Wait for an already-stopping runtime too: ACP marks `hasSession` false
        // as soon as shutdown begins, before the child process has exited.
        if (routed.adapter.whenStopped !== undefined) {
          const settled = yield* routed.adapter.whenStopped(routed.threadId).pipe(
            Effect.timeoutOption(REVERT_STOP_WAIT),
            Effect.orElseSucceed(() => Option.none<void>()),
          );
          stoppedConfirmed = Option.isSome(settled);
        }
      }
      yield* directory.deleteBinding(input.threadId);
      if (admitted && stoppedConfirmed && bindingBeforeDelete?.resumeCursor !== undefined) {
        yield* deleteStoredSessionFiles({
          adapter: routed.adapter,
          instanceId: routed.instanceId ?? bindingBeforeDelete.providerInstanceId,
          excludeThreadId: input.threadId,
          resumeCursor: bindingBeforeDelete.resumeCursor,
        });
      }
      yield* analytics.record("provider.thread.deleted", {
        ...analyticsAgentProperties({
          provider: routed.adapter.provider,
          communityAgentId: yield* communityAgentIdOf(routed.instanceId),
        }),
        nativeDelete:
          routed.adapter.deleteThread !== undefined ||
          routed.adapter.deleteStoredSession !== undefined,
      });
    }).pipe(
      withMetrics({
        counter: providerSessionsTotal,
        outcomeAttributes: () =>
          providerMetricAttributes(metricProvider, {
            operation: "delete-thread",
          }),
      }),
    );
  });

  const exportNativeSession: ProviderServiceShape["exportNativeSession"] = Effect.fn(
    "exportNativeSession",
  )(function* (threadId) {
    const binding = Option.getOrUndefined(
      yield* directory.getBinding(threadId).pipe(Effect.orElseSucceed(() => Option.none())),
    );
    const instanceId = binding?.providerInstanceId;
    const cursor = binding?.resumeCursor;
    if (instanceId === undefined || cursor === undefined || cursor === null) return null;
    // An early start nobody used never began a conversation to carry.
    if (readPersistedEarlyUnused(binding?.runtimePayload)) return null;
    const adapter = yield* registry.getByInstance(instanceId).pipe(Effect.option);
    if (Option.isNone(adapter) || adapter.value.exportNativeSession === undefined) return null;
    return yield* adapter.value.exportNativeSession({ resumeCursor: cursor });
  });

  const importNativeSession: ProviderServiceShape["importNativeSession"] = Effect.fn(
    "importNativeSession",
  )(function* ({ instanceId, ...input }) {
    const adapter = yield* registry.getByInstance(instanceId).pipe(Effect.option);
    if (Option.isNone(adapter) || adapter.value.importNativeSession === undefined) {
      return { refused: "this agent can't take a carried session" };
    }
    return yield* adapter.value.importNativeSession(input);
  });

  const adoptNativeSession: ProviderServiceShape["adoptNativeSession"] = Effect.fn(
    "adoptNativeSession",
  )(function* (input) {
    const info = yield* registry.getInstanceInfo(input.instanceId);
    yield* directory.upsert({
      threadId: input.threadId,
      provider: info.driverKind,
      providerInstanceId: input.instanceId,
      status: "stopped",
      resumeCursor: input.cursor,
      runtimeMode: input.runtimeMode,
      runtimePayload: { activeTurnId: null },
    });
  });

  const forgetNativeSession: ProviderServiceShape["forgetNativeSession"] = (threadId) =>
    directory.deleteBinding(threadId);

  const dropResumeCursor: ProviderServiceShape["dropResumeCursor"] = Effect.fn("dropResumeCursor")(
    function* (threadId) {
      const binding = Option.getOrUndefined(yield* directory.getBinding(threadId));
      if (binding === undefined) return;
      const live = (yield* listSessions()).some((session) => session.threadId === threadId);
      if (live) yield* stopSession({ threadId });
      yield* directory.upsert({ ...binding, status: "stopped", resumeCursor: null });
    },
  );

  const quiesceThread: ProviderServiceShape["quiesceThread"] = Effect.fn("quiesceThread")(
    function* (threadId) {
      const ofThread = (key: string) => parseSessionKey(ThreadId.make(key)).threadId === threadId;
      const liveOfThread = Effect.forEach(yield* getAdapterEntries, ([instanceId, adapter]) =>
        adapter
          .listSessions()
          .pipe(
            Effect.map((sessions) =>
              sessions
                .filter((session) => session.status !== "closed" && ofThread(session.threadId))
                .map((session) => ({ instanceId, adapter, key: session.threadId })),
            ),
          ),
      ).pipe(Effect.map((perAdapter) => perAdapter.flat()));
      const ran = new Set<ProviderInstanceId>();
      const problems: string[] = [];
      /** Stops every listed session of the thread, and its early starts. */
      const stopWhatRuns = Effect.gen(function* () {
        const live = yield* liveOfThread;
        for (const entry of live) ran.add(entry.instanceId);
        // Early starts still starting have no session to list yet. One whose
        // agent already runs has what it started noted before it is ended; a
        // listed session's stop notes its own (stopSessionCore).
        const keys = new Set<ThreadId>(live.map((entry) => entry.key));
        for (const rawKey of earlyStartRuns.keys()) {
          if (!ofThread(rawKey)) continue;
          const key = ThreadId.make(rawKey);
          keys.add(key);
          if (live.some((entry) => entry.key === key)) continue;
          for (const [, adapter] of yield* getAdapterEntries) {
            if (adapter.noteBeforeStop !== undefined) yield* adapter.noteBeforeStop(key);
          }
        }
        for (const key of keys) {
          yield* stopSession({ threadId: key }).pipe(
            Effect.catchCause((cause) =>
              Effect.sync(() => {
                const error = Cause.squash(cause);
                problems.push(
                  `stopping it failed (${error instanceof Error ? error.message : String(error)})`,
                );
              }),
            ),
          );
        }
      });
      yield* stopWhatRuns;
      // A start or recovery that passed the fence before it went up holds
      // its key's gate until its session is listed: wait for each, then stop
      // what they opened. Any start from here is refused (it reads the fence
      // holding the gate).
      const inFlight = [...earlyGates.entries()]
        .filter(([key]) => ofThread(key))
        .map(([, gate]) => gate);
      if (inFlight.length > 0) {
        const settled = yield* Effect.forEach(inFlight, (gate) => Deferred.await(gate), {
          concurrency: "unbounded",
          discard: true,
        }).pipe(Effect.timeoutOption(QUIESCE_START_WAIT));
        if (Option.isNone(settled)) problems.push("a session of it is still starting");
        yield* stopWhatRuns;
      }
      for (const entry of yield* liveOfThread) {
        problems.push(`${entry.adapter.provider} still lists its session`);
      }
      // Each driver proves its processes, and what they started, are gone,
      // with what the directory keeps of the sessions it ran for the thread.
      const bindings = yield* (
        directory.listThreadIdsForThread && directory.getBindingsByThreadIds
          ? directory.listThreadIdsForThread(threadId).pipe(
              Effect.flatMap((keys) => directory.getBindingsByThreadIds!(keys)),
              Effect.map((rows) => rows.filter((binding) => ofThread(binding.threadId))),
            )
          : directory
              .listBindings()
              .pipe(Effect.map((rows) => rows.filter((binding) => ofThread(binding.threadId))))
      ).pipe(
        Effect.catch(() =>
          Effect.sync(() => {
            problems.push("its sessions' records couldn't be read");
            return [];
          }),
        ),
      );
      for (const [instanceId, adapter] of yield* getAdapterEntries) {
        if (adapter.confirmThreadStopped === undefined) {
          if (ran.has(instanceId)) problems.push(`${adapter.provider} can't confirm it stopped`);
          continue;
        }
        const confirmation = yield* adapter.confirmThreadStopped(
          threadId,
          bindings
            .filter((binding) => binding.providerInstanceId === instanceId)
            .map((binding) => ({
              sessionKey: binding.threadId,
              resumeCursor: binding.resumeCursor,
              cwd: readPersistedCwd(binding.runtimePayload),
            })),
        );
        if (!confirmation.confirmed) problems.push(confirmation.reason);
      }
      return problems.length === 0
        ? ({ confirmed: true } as const)
        : ({ confirmed: false, reason: problems.join("; ") } as const);
    },
  );

  const runStopAll = Effect.fn("runStopAll")(function* () {
    // When stopping began, not when each write lands: what ends from here on
    // was ended by the shutdown (`workStoppedByShutdown`).
    const stoppingSince = yield* nowIso;
    const currentAdapters = yield* getAdapterEntries;
    let hadFailure = false;
    const recordFailure = (label: string, cause: Cause.Cause<unknown>) =>
      Effect.gen(function* () {
        hadFailure = true;
        yield* Effect.logWarning(label, { cause: Cause.pretty(cause) });
      });

    const sessionLists = yield* Effect.forEach(
      currentAdapters,
      ([instanceId, adapter]) =>
        adapter.listSessions().pipe(
          Effect.map((sessions) =>
            sessions.map((session) => ({
              ...session,
              providerInstanceId: instanceId,
            })),
          ),
          Effect.catchCause((cause) =>
            recordFailure("provider service stopAll failed to list sessions", cause).pipe(
              Effect.as([]),
            ),
          ),
        ),
      { concurrency: "unbounded" },
    );
    const activeSessions = sessionLists.flatMap((sessions) => sessions);

    yield* Effect.forEach(
      activeSessions,
      (session) =>
        upsertSessionBinding(session, session.threadId, {
          lastRuntimeEvent: "provider.stopAll",
          lastRuntimeEventAt: stoppingSince,
        }).pipe(
          Effect.catchCause((cause) =>
            recordFailure("provider service stopAll failed to persist session binding", cause),
          ),
        ),
      { discard: true },
    );

    const failedInstances = new Set<ProviderInstanceId>();
    yield* Effect.forEach(
      currentAdapters,
      ([instanceId, adapter]) =>
        adapter.stopAll().pipe(
          Effect.catchCause((cause) => {
            failedInstances.add(instanceId);
            return recordFailure("provider service stopAll failed to stop adapter", cause);
          }),
        ),
      { concurrency: "unbounded", discard: true },
    );

    const persistStopped = Effect.gen(function* () {
      if (failedInstances.size === 0 && directory.markAllStopped) {
        yield* directory.markAllStopped({
          lastRuntimeEvent: "provider.stopAll",
          lastRuntimeEventAt: stoppingSince,
        });
      } else {
        const bindings = yield* directory.listActiveBindings
          ? directory.listActiveBindings()
          : directory.listBindings();
        yield* Effect.forEach(
          bindings.filter(
            (binding) =>
              binding.status !== "stopped" &&
              (binding.providerInstanceId === undefined ||
                !failedInstances.has(binding.providerInstanceId)),
          ),
          (binding) =>
            Effect.gen(function* () {
              const providerInstanceId = dieOnMissingBindingInstanceId(
                "ProviderService.stopAll",
                binding,
              );
              return yield* directory.upsert({
                threadId: binding.threadId,
                provider: binding.provider,
                providerInstanceId,
                status: "stopped",
                runtimePayload: {
                  activeTurnId: null,
                  lastRuntimeEvent: "provider.stopAll",
                  lastRuntimeEventAt: stoppingSince,
                },
              });
            }),
          { discard: true },
        );
      }
    });
    yield* persistStopped.pipe(
      Effect.catchCause((cause) =>
        recordFailure("provider service stopAll failed to mark bindings stopped", cause),
      ),
    );

    if (!hadFailure) {
      yield* analytics.record("provider.sessions.stopped_all", {
        sessionCount: activeSessions.length,
      });
      yield* analytics.flush;
    }
  });

  yield* Effect.addFinalizer(() =>
    runStopAll().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("failed to stop provider service", { cause: Cause.pretty(cause) }),
      ),
    ),
  );

  yield* expireUnusedEarlySessions.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("provider service could not stop unused early sessions", {
        cause: Cause.pretty(cause),
      }),
    ),
    Effect.repeat(Schedule.spaced(EARLY_SESSION_SWEEP_INTERVAL)),
    Effect.forkScoped,
  );

  return {
    startSession: restartAdmission.guard(startSession),
    startEarlySession,
    warmUpStandby,
    discardStandbysForCwd,
    adoptEarlySession,
    isEarlySession,
    earlyStartInFlight,
    abandonEarlySession,
    listExternalThreads,
    readExternalThread,
    sendTurn: restartAdmission.guard(sendTurn),
    steerTurn,
    startReview: restartAdmission.guard(startReview),
    interruptTurn,
    realtimeStart: restartAdmission.guard(realtimeStart),
    realtimeStop,
    realtimeAppendAudio,
    realtimeListVoices,
    releaseBackgroundCommands,
    stopBackgroundTask,
    readWorkflowRunFile,
    readWorkflowAgentTranscript,
    saveWorkflowCommand,
    noteExtensionsChanged,
    readConversation,
    compactContext: restartAdmission.guard(compactContext),
    setThreadGoal,
    pauseThreadGoalForStop,
    getThreadGoal,
    clearThreadGoal,
    dispatchManagedGoalTurn: restartAdmission.guard(dispatchManagedGoalTurn),
    respondToRequest,
    respondToUserInput,
    stopSession,
    stopIdleSession,
    listSessions,
    getSession,
    quiesceThread,
    exportNativeSession,
    importNativeSession,
    adoptNativeSession,
    forgetNativeSession,
    dropResumeCursor,
    noteHistoryDelivered,
    getCapabilities,
    getInstanceInfo,
    rollbackConversation,
    readSubagentTranscript,
    readSwarmState,
    readSwarmMemberTranscript,
    readCommandOutput,
    agentSession,
    sendSubagentInput,
    deleteThread,
    inspectThreadStoredSessions,
    listAgentProcesses: getAdapterEntries.pipe(
      Effect.flatMap((entries) =>
        Effect.forEach(entries, ([, adapter]) =>
          // One driver that can't answer leaves only its own processes out.
          Effect.suspend(() => adapter.listProcesses?.() ?? Effect.succeed([])).pipe(
            Effect.catchCause(() => Effect.succeed([])),
            Effect.map((owners) =>
              owners.map((owner) => ({ ...owner, provider: adapter.provider })),
            ),
          ),
        ),
      ),
      Effect.map((lists) => lists.flat()),
    ),
    listAgentProcessesStrict: getAdapterEntries.pipe(
      Effect.flatMap((entries) =>
        Effect.forEach(entries, ([, adapter]) =>
          Effect.suspend(() => adapter.listProcesses?.() ?? Effect.succeed([])).pipe(
            Effect.map((owners) => ({
              complete: true,
              processes: owners.map((owner) => ({ ...owner, provider: adapter.provider })),
            })),
            Effect.catchCause(() =>
              Effect.succeed({
                complete: false,
                processes: [] as ReadonlyArray<ProviderListedProcess>,
              }),
            ),
          ),
        ),
      ),
      Effect.map((results) => ({
        complete: results.every((entry) => entry.complete),
        processes: results.flatMap((entry) => entry.processes),
      })),
    ),
    // Each access creates a fresh PubSub subscription so that multiple
    // consumers (ProviderRuntimeIngestion, CheckpointReactor, etc.) each
    // independently receive all runtime events.
    get streamEvents(): ProviderServiceShape["streamEvents"] {
      return Stream.fromPubSub(runtimeEventPubSub);
    },
  } satisfies ProviderServiceShape;
});

export const ProviderServiceLive = Layer.effect(ProviderService, makeProviderService());

export function makeProviderServiceLive(options?: ProviderServiceLiveOptions) {
  return Layer.effect(ProviderService, makeProviderService(options));
}
