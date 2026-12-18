import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Context from "effect/Context";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as EffectAcpClient from "effect-acp/client";
import * as EffectAcpErrors from "effect-acp/errors";
import * as EffectAcpSchema from "effect-acp/schema";
import type * as EffectAcpProtocol from "effect-acp/protocol";
import { hideWindowsConsole, makeCommandWithShell } from "@threadlines/shared/childProcess";

import { isAcpRequestCancelledError } from "./AcpAdapterSupport.ts";
import { planCliSpawn } from "../../cliSpawn.ts";
import { processExit, type TrackedAgentProcess } from "../agentProcessLedger.ts";
import { httpMcpServerToStdioBridge } from "./acpMcpStdioBridge.ts";
import {
  collectSessionConfigOptionValues,
  extractModelConfigId,
  findModelConfigOption,
  findSessionConfigOption,
  isModeConfigOption,
  LEGACY_MODE_OPTION_ID,
  legacyControlConfigOptions,
  mergeCompactionState,
  mergeToolCallState,
  toolCallSubstance,
  parseSessionModeState,
  parseSessionUpdateEvent,
  type AcpCompactionState,
  type AcpParsedSessionEvent,
  type AcpSessionModeState,
  type AcpToolCallReport,
  type AcpToolCallState,
} from "./AcpRuntimeModel.ts";

function formatConfigOptionValue(value: string | boolean): string {
  return JSON.stringify(value);
}

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);
const FORCE_KILL_AFTER = Duration.seconds(3);
/** How long teardown waits on `session/close` before the process is ended anyway. */
const SESSION_CLOSE_TIMEOUT = Duration.seconds(3);

/** Short option lists (effort, mode) are worth spelling out in a rejection. */
const MAX_LISTED_CONFIG_OPTION_VALUES = 8;

/**
 * Resolves MCP servers for an ACP agent's advertised capabilities. HTTP servers
 * pass through when the agent advertises `mcpCapabilities.http` or declares
 * `assumeHttpMcp` (Antigravity 1.5); otherwise each HTTP server falls back to
 * the stdio-to-HTTP bridge, since stdio is ACP's baseline MCP transport. SSE
 * servers still require `mcpCapabilities.sse`.
 */
export function supportedMcpServers(
  servers: ReadonlyArray<EffectAcpSchema.McpServer>,
  capabilities: EffectAcpSchema.McpCapabilities | null | undefined,
  assumeHttpMcp = false,
): Array<EffectAcpSchema.McpServer> {
  const useHttp = assumeHttpMcp || capabilities?.http === true;
  const resolved: Array<EffectAcpSchema.McpServer> = [];
  for (const server of servers) {
    if (!("type" in server)) {
      resolved.push(server);
    } else if (server.type === "http") {
      resolved.push(useHttp ? server : httpMcpServerToStdioBridge(server));
    } else if (capabilities?.sse === true) {
      resolved.push(server);
    }
  }
  return resolved;
}

export interface AcpSpawnInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string;
  /** Added to the server's environment, or the whole of it when `inheritEnv` is false. */
  readonly env?: NodeJS.ProcessEnv;
  /**
   * `false` hands the child exactly `env`: for agents whose environment must
   * not carry the server's ambient credentials (Antigravity).
   */
  readonly inheritEnv?: boolean;
  /**
   * Starts the command through a shell or not, instead of the plan
   * planCliSpawn makes (which finds `.cmd` shims on Windows by itself).
   */
  readonly shell?: boolean;
  /** Told the agent's pid once it is running. */
  readonly onSpawned?: (pid: number) => Effect.Effect<void>;
}

/**
 * A launch that chose a shell keeps its choice: cmd.exe re-splits quoted
 * argv (`bash -lc "fx acp"` → `bash -lc fx acp`), so wrappers like wsl.exe
 * opt out. The rest start like every agent CLI (planCliSpawn).
 */
export function resolveAcpSpawnPlan(
  spawn: Pick<AcpSpawnInput, "command" | "args" | "shell">,
  env: NodeJS.ProcessEnv,
) {
  return spawn.shell === undefined
    ? planCliSpawn(spawn.command, spawn.args, env)
    : {
        command: spawn.command,
        args: spawn.args,
        options: spawn.shell ? { shell: true as const } : {},
      };
}

export interface AcpSessionSetup {
  readonly meta?: Readonly<Record<string, Schema.Json>>;
  readonly additionalDirectories?: ReadonlyArray<string>;
  readonly systemPromptApplied?: boolean;
}

export interface AcpSessionRuntimeOptions {
  readonly spawn: AcpSpawnInput;
  readonly cwd: string;
  readonly resumeSessionId?: string;
  /** When `"required"`, fail if `resumeSessionId` cannot be reopened instead of calling `session/new`. */
  readonly resumePolicy?: "fallback" | "required";
  /**
   * Open the session on a copy of another stored session's conversation:
   * this makes the copy before any session is open and names it. A copy
   * that can't be opened fails the start rather than opening a new session.
   */
  readonly forkSession?: (
    request: (method: string, payload: unknown) => Effect.Effect<unknown, EffectAcpErrors.AcpError>,
  ) => Effect.Effect<string, EffectAcpErrors.AcpError>;
  /**
   * Open the session via standard ACP `session/fork` (`sessionCapabilities.fork`).
   * Creates and activates the forked session in one step (like `session/new`),
   * without calling `session/resume` or `session/load`. Fails the start rather
   * than falling back to `session/new` when unsupported or rejected.
   */
  readonly standardForkSession?: {
    readonly sessionId: string;
    readonly cursorId?: string | null;
  };
  /** Called right after `initialize` and `verifyInitialize` succeed, before session setup. */
  readonly onInitialized?: (initializeResult: EffectAcpSchema.InitializeResponse) => void;
  readonly clientCapabilities?: EffectAcpSchema.InitializeRequest["clientCapabilities"];
  /** `_meta` sent with `initialize`. */
  readonly initializeMeta?: Readonly<Record<string, Schema.Json>>;
  /** `_meta` sent with `session/cancel`. */
  readonly cancelMeta?: Readonly<Record<string, Schema.Json>>;
  readonly clientInfo: {
    readonly name: string;
    readonly title?: string;
    readonly version: string;
  };
  /**
   * Checks the agent's `initialize` answer before anything else is sent.
   * A failure ends the start with its message (an agent too old to run).
   */
  readonly verifyInitialize?: (
    response: EffectAcpSchema.InitializeResponse,
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  /**
   * ACP auth method to invoke after `initialize`. Omit for agents that
   * authenticate outside the protocol (e.g. fx, which advertises no auth
   * methods). When the agent advertises an `authMethods` list that does not
   * contain this id the call is skipped rather than failed.
   */
  readonly authMethodId?: string;
  /**
   * Skip upfront `authenticate` after `initialize` and call it once on demand
   * if a session request returns `auth_required` (`-32000`), then retry.
   */
  readonly lazyAuthenticate?: boolean;
  /** Limit for that `authenticate`; past it the start fails as `auth_required`. */
  readonly authenticateTimeoutMs?: number;
  /**
   * MCP servers Threadlines offers the session (the browser panel, room, pages,
   * commands, and device tools). HTTP entries pass directly when the agent
   * advertises `mcpCapabilities.http` (or `assumeHttpMcp` is set), and fall
   * back to the stdio-to-HTTP bridge otherwise.
   */
  readonly mcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  /** Pass `type: "http"` MCP servers even when `initialize` omits `mcpCapabilities.http`. */
  readonly assumeHttpMcp?: boolean;
  /** Skip `session/close` during scope teardown (see `AcpProviderDescriptor.skipCloseSessionOnTeardown`). */
  readonly skipCloseSessionOnTeardown?: boolean;
  /**
   * Builds per-session `_meta` (e.g. `systemPrompt.append`, `eagerMcpServers`) and
   * `additionalDirectories` once `initialize` capabilities and attached MCP servers
   * are known, right before `session/new`, `session/fork`, `session/load`, or `session/resume`.
   */
  readonly resolveSessionSetup?: (context: {
    readonly initializeResult: EffectAcpSchema.InitializeResponse;
    readonly attachedMcpServerNames: ReadonlySet<string>;
    readonly supportsAdditionalDirectories: boolean;
  }) => Effect.Effect<AcpSessionSetup | undefined>;
  /** Each line the agent writes to stderr (see `AcpClientOptions.onStderrLine`). */
  readonly onStderrLine?: (line: string) => Effect.Effect<void, never>;
  /**
   * A stderr line that means this process can't go on (a sign-in prompt
   * outside a sign-in flow). Returns the reason: the process is stopped and
   * every request fails with it (code -32000).
   */
  readonly stderrFailure?: (line: string) => string | undefined;
  readonly requestLogger?: (event: AcpSessionRequestLogEvent) => Effect.Effect<void, never>;
  readonly protocolLogging?: {
    readonly logIncoming?: boolean;
    readonly logOutgoing?: boolean;
    readonly logger?: (event: EffectAcpProtocol.AcpProtocolLogEvent) => Effect.Effect<void, never>;
  };
  /**
   * `"native"` for agents Threadlines drives through their own controls
   * (see `AcpProviderDescriptor.sessionControls`): the older `modes` and
   * `models` session fields show up as config options and are set with
   * `session/set_mode` / `session/set_model`, and the agent's own
   * `config_option_update`s replace the option list.
   */
  readonly sessionControls?: "mapped" | "native";
  /**
   * Output outside a prompt is live once the session has opened (an agent
   * that starts turns of its own), not replayed history to drop.
   */
  readonly liveOutsidePrompt?: boolean;
  /** Rewrites each session update before anything reads it (see `AcpProviderDescriptor.normalizeSessionUpdate`). */
  readonly normalizeSessionUpdate?: (
    notification: EffectAcpSchema.SessionNotification,
  ) => EffectAcpSchema.SessionNotification;
  /** Rewrites each merged tool call (see `AcpProviderDescriptor.normalizeToolCall`). */
  readonly normalizeToolCall?: (
    toolCall: AcpToolCallState,
    report: AcpToolCallReport,
  ) => AcpToolCallState;
  /**
   * Also hand the reader tool call updates that show nothing new (a status
   * change with no new detail) as `ToolCallTracked`, for a client that keeps
   * count of running work (`AcpProviderDescriptor.turnMachine`).
   */
  readonly trackSilentToolCalls?: boolean;
  /**
   * Also hand the reader a tool call update that shows nothing new but
   * changes what the call would do (`toolCallSubstance`) as
   * `ToolCallRevised`, for a client with approvals open. Passing a predicate
   * skips serializing tool call substance when no approval is open for that call.
   */
  readonly reportRevisedToolCalls?: boolean | ((toolCallId: string) => boolean);
  /**
   * Text the agent appends when a prompt is cancelled. A reply chunk that is
   * just this text comes as `CancellationNotice`, before it starts a
   * message: the client decides whether it is the notice a cancel owed.
   */
  readonly cancellationNotice?: string;
  /** Context fill carried on the agent's own updates (see `AcpProviderDescriptor.contextUsage`). */
  readonly contextUsage?: {
    readonly usedTokens: (notification: EffectAcpSchema.SessionNotification) => number | undefined;
    readonly windowTokens?: (
      setup:
        | EffectAcpSchema.NewSessionResponse
        | EffectAcpSchema.LoadSessionResponse
        | EffectAcpSchema.ResumeSessionResponse
        | EffectAcpSchema.ForkSessionResponse,
    ) => number | undefined;
  };
}

export interface AcpSessionRequestLogEvent {
  readonly method: string;
  readonly payload: unknown;
  readonly status: "started" | "succeeded" | "failed";
  readonly result?: unknown;
  readonly cause?: Cause.Cause<EffectAcpErrors.AcpError>;
}

export interface AcpSessionRuntimeStartResult {
  readonly sessionId: string;
  readonly initializeResult: EffectAcpSchema.InitializeResponse;
  readonly sessionSetupResult:
    | EffectAcpSchema.LoadSessionResponse
    | EffectAcpSchema.NewSessionResponse
    | EffectAcpSchema.ResumeSessionResponse
    | EffectAcpSchema.ForkSessionResponse;
  readonly modelConfigId: string | undefined;
  /** Names of MCP servers actually passed in `session/new`, `session/fork`, `session/resume`, or `session/load`. */
  readonly attachedMcpServerNames: ReadonlyArray<string>;
  /** True when standing system instructions were sent via session setup `_meta`. */
  readonly systemPromptApplied?: boolean;
  /** Extra workspace directories actually passed in `session/new`, `session/resume`, or `session/load`. */
  readonly additionalDirectoriesApplied?: ReadonlyArray<string>;
  /**
   * Set when a `resumeSessionId` was asked for but the agent could not reopen
   * it, so this is a fresh session without the earlier conversation.
   */
  readonly resumeFailure?: string;
}

export interface AcpSessionRuntimeStartOverrides {
  readonly cwd?: string;
  readonly mcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly resolveSessionSetup?: AcpSessionRuntimeOptions["resolveSessionSetup"];
  readonly resumeSessionId?: string;
  readonly resumePolicy?: "fallback" | "required";
  readonly forkSession?: AcpSessionRuntimeOptions["forkSession"];
  readonly standardForkSession?: AcpSessionRuntimeOptions["standardForkSession"];
  readonly onInitialized?: AcpSessionRuntimeOptions["onInitialized"];
  readonly requestLogger?: AcpSessionRuntimeOptions["requestLogger"];
  readonly protocolLogging?: AcpSessionRuntimeOptions["protocolLogging"];
  readonly reportRevisedToolCalls?: AcpSessionRuntimeOptions["reportRevisedToolCalls"];
}

export interface AcpSessionRuntimeShape {
  /**
   * The agent's process, for proof it is gone after a stop
   * (agentProcessLedger). Absent only for test doubles that run none.
   */
  readonly process?: TrackedAgentProcess;
  readonly handleRequestPermission: EffectAcpClient.AcpClientShape["handleRequestPermission"];
  readonly handleElicitation: EffectAcpClient.AcpClientShape["handleElicitation"];
  readonly handleReadTextFile: EffectAcpClient.AcpClientShape["handleReadTextFile"];
  readonly handleWriteTextFile: EffectAcpClient.AcpClientShape["handleWriteTextFile"];
  readonly handleCreateTerminal: EffectAcpClient.AcpClientShape["handleCreateTerminal"];
  readonly handleTerminalOutput: EffectAcpClient.AcpClientShape["handleTerminalOutput"];
  readonly handleTerminalWaitForExit: EffectAcpClient.AcpClientShape["handleTerminalWaitForExit"];
  readonly handleTerminalKill: EffectAcpClient.AcpClientShape["handleTerminalKill"];
  readonly handleTerminalRelease: EffectAcpClient.AcpClientShape["handleTerminalRelease"];
  readonly handleSessionUpdate: EffectAcpClient.AcpClientShape["handleSessionUpdate"];
  readonly handleElicitationComplete: EffectAcpClient.AcpClientShape["handleElicitationComplete"];
  readonly handleUnknownExtRequest: EffectAcpClient.AcpClientShape["handleUnknownExtRequest"];
  readonly handleUnknownExtNotification: EffectAcpClient.AcpClientShape["handleUnknownExtNotification"];
  readonly handleExtRequest: EffectAcpClient.AcpClientShape["handleExtRequest"];
  readonly handleExtNotification: EffectAcpClient.AcpClientShape["handleExtNotification"];
  /**
   * Updates for another session on this connection (a subagent's), which
   * never reach this session's events.
   */
  readonly handleForeignSessionUpdate: (
    handler: (notification: EffectAcpSchema.SessionNotification) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
  /**
   * What the session knows of a tool call still open (its updates merged),
   * so a permission request that restates only part of the call is read
   * with the rest.
   */
  readonly getToolCall: (toolCallId: string) => Effect.Effect<AcpToolCallState | undefined>;
  /** Spawns + runs `initialize` (and `authenticate` if configured) without calling `session/new`. */
  readonly initializeOnly: () => Effect.Effect<
    EffectAcpSchema.InitializeResponse,
    EffectAcpErrors.AcpError
  >;
  readonly start: (
    overrides?: AcpSessionRuntimeStartOverrides,
  ) => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
  readonly getEvents: () => Stream.Stream<AcpSessionRuntimeEvent, never>;
  /**
   * Resolves once every event queued so far has been consumed by the
   * `getEvents` reader (which must acknowledge the barrier). Lets a prompt's
   * completion be reported strictly after the deltas it produced. With
   * `holdUntil`, the reader then waits for it before going on.
   */
  readonly flushEvents: (holdUntil?: Deferred.Deferred<void>) => Effect.Effect<void>;
  /**
   * Hands `run` to the `getEvents` reader behind every event queued so far,
   * so work a notification handler starts stays in order with the updates
   * around it. Returns once queued.
   */
  readonly inOrder: (run: Effect.Effect<void>) => Effect.Effect<void>;
  /**
   * Marks where a turn the agent started or ended itself falls among its
   * updates: the reply streamed so far ends here, and a prompt answered
   * after this point leaves the reply that follows alone. Call it from the
   * notification handler that saw the boundary (handlers run in arrival
   * order).
   */
  readonly markAgentTurnBoundary: Effect.Effect<void>;
  /**
   * Ends the reply being streamed outside a prompt (an agent's own turn):
   * text after it starts a new message. Prompts end theirs themselves.
   */
  readonly closeAssistantSegment: Effect.Effect<void>;
  /**
   * Ends the reply being streamed at once, for a reader that closes a turn
   * in place: the item id it closed, for the reader to complete itself.
   */
  readonly closeAssistantSegmentNow: Effect.Effect<string | undefined>;
  /**
   * The reply being streamed, opened at once if none is, for a reader that
   * shows text it held back: its item id, and whether the reader must start it.
   */
  readonly openAssistantSegmentNow: Effect.Effect<{
    readonly itemId: string;
    readonly opened: boolean;
  }>;
  /**
   * What the agent answered to `initialize`, as soon as it has: still there
   * when the session is then refused (an agent that wants a sign-in first
   * lists its sign-in methods here).
   */
  readonly getInitializeResult: Effect.Effect<EffectAcpSchema.InitializeResponse | undefined>;
  readonly getModeState: Effect.Effect<AcpSessionModeState | undefined>;
  readonly getConfigOptions: Effect.Effect<ReadonlyArray<EffectAcpSchema.SessionConfigOption>>;
  readonly prompt: (
    payload: Omit<EffectAcpSchema.PromptRequest, "sessionId">,
  ) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
  /**
   * Sends a prompt whose answer the reader sees in its place among the
   * agent's updates: `PromptAnswered` with `key` is queued as the response
   * is read, ahead of every update the agent sent after it, with the reply
   * it closed already queued before it. `PromptSent` with `key` comes first,
   * once the prompt is written to the agent; a prompt that fails before
   * that gets neither. Returns once the prompt is on its way, so prompts
   * sent one after another reach the agent in that order.
   * A session sends its prompts this way or with `prompt`, not both.
   * `beforeQueued` runs on the wire reader just before the answer is
   * queued (tests hold the reader there).
   */
  readonly promptInOrder: (
    key: number,
    payload: Omit<EffectAcpSchema.PromptRequest, "sessionId">,
    beforeQueued?: Effect.Effect<void>,
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly setTitle: (
    title: string,
  ) => Effect.Effect<EffectAcpSchema.SetSessionTitleResponse, EffectAcpErrors.AcpError>;
  readonly rewind: (
    cursor: EffectAcpSchema.CursorUpdate,
  ) => Effect.Effect<EffectAcpSchema.RewindSessionResponse, EffectAcpErrors.AcpError>;
  readonly quotaStatus: Effect.Effect<
    EffectAcpSchema.QuotaStatusResponse | undefined,
    EffectAcpErrors.AcpError
  >;
  readonly cancel: Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly setMode: (
    modeId: string,
  ) => Effect.Effect<EffectAcpSchema.SetSessionModeResponse, EffectAcpErrors.AcpError>;
  readonly setConfigOption: (
    configId: string,
    value: string | boolean,
  ) => Effect.Effect<EffectAcpSchema.SetSessionConfigOptionResponse, EffectAcpErrors.AcpError>;
  readonly setModel: (model: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly request: (
    method: string,
    payload: unknown,
  ) => Effect.Effect<unknown, EffectAcpErrors.AcpError>;
  readonly notify: (
    method: string,
    payload: unknown,
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  /** Whether the underlying ACP child process has already exited. */
  readonly hasExited?: Effect.Effect<boolean>;
}

/** Ordering marker: the reader acknowledges it once everything before it was handled. */
export interface AcpSessionEventStreamBarrier {
  readonly _tag: "EventStreamBarrier";
  readonly acknowledge: Deferred.Deferred<void>;
  /** What the reader waits for after acknowledging, before the next event. */
  readonly holdUntil?: Deferred.Deferred<void>;
}

/** A tool call's state that changed nothing shown (see `trackSilentToolCalls`). */
export interface AcpSessionToolCallTracked {
  readonly _tag: "ToolCallTracked";
  readonly toolCall: AcpToolCallState;
}

/**
 * A tool call whose update changed what it would do (`toolCallSubstance`)
 * but nothing its row shows. Not shown; read by the approval logic, which
 * must not keep an approval answerable for a call that changed under it.
 */
export interface AcpSessionToolCallRevised {
  readonly _tag: "ToolCallRevised";
  readonly toolCall: AcpToolCallState;
}

/** The agent's cancellation notice, not yet shown (see `cancellationNotice`). */
export interface AcpSessionCancellationNotice {
  readonly _tag: "CancellationNotice";
  readonly text: string;
  readonly rawPayload: unknown;
}

/** A prompt sent with `promptInOrder` was written to the agent. Always before its `PromptAnswered`. */
export interface AcpSessionPromptSent {
  readonly _tag: "PromptSent";
  readonly key: number;
}

/** A prompt sent with `promptInOrder` answered (or failed), placed where the answer was read. */
export interface AcpSessionPromptAnswered {
  readonly _tag: "PromptAnswered";
  readonly key: number;
  readonly answer: Exit.Exit<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
}

/** Work for the reader to run where it was queued (see `inOrder`). */
export interface AcpSessionInOrderWork {
  readonly _tag: "InOrder";
  readonly run: Effect.Effect<void>;
}

export type AcpSessionRuntimeEvent =
  | AcpParsedSessionEvent
  | { readonly _tag: "QuotaStatus"; readonly snapshot: EffectAcpSchema.QuotaStatusResponse }
  | { readonly _tag: "CursorEntity"; readonly key: string }
  | AcpSessionEventStreamBarrier
  | AcpSessionInOrderWork
  | AcpSessionToolCallTracked
  | AcpSessionToolCallRevised
  | AcpSessionCancellationNotice
  | AcpSessionPromptSent
  | AcpSessionPromptAnswered;

/** Upper bound on waiting for the reader; a dead consumer must not wedge a turn. */
const EVENT_FLUSH_TIMEOUT = "5 seconds";

interface AcpStartedState extends AcpSessionRuntimeStartResult {}

type AcpStartState =
  | { readonly _tag: "NotStarted" }
  | {
      readonly _tag: "Starting";
      readonly deferred: Deferred.Deferred<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
    }
  | { readonly _tag: "Started"; readonly result: AcpStartedState };

interface AcpAssistantSegmentState {
  readonly nextSegmentIndex: number;
  readonly activeItemId?: string;
}

interface EnsureActiveAssistantSegmentResult {
  readonly itemId: string;
  readonly startedEvent?: Extract<AcpParsedSessionEvent, { readonly _tag: "AssistantItemStarted" }>;
}

export class AcpSessionRuntime extends Context.Service<AcpSessionRuntime, AcpSessionRuntimeShape>()(
  "threadlines/provider/acp/AcpSessionRuntime",
) {
  static layer(
    options: AcpSessionRuntimeOptions,
  ): Layer.Layer<
    AcpSessionRuntime,
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner
  > {
    return Layer.effect(AcpSessionRuntime, makeAcpSessionRuntime(options));
  }
}

const makeAcpSessionRuntime = (
  options: AcpSessionRuntimeOptions,
): Effect.Effect<
  AcpSessionRuntimeShape,
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const runtimeScope = yield* Scope.Scope;
    const eventQueue = yield* Queue.unbounded<AcpSessionRuntimeEvent>();
    const modeStateRef = yield* Ref.make<AcpSessionModeState | undefined>(undefined);
    const toolCallsRef = yield* Ref.make(new Map<string, AcpToolCallState>());
    const compactionsRef = yield* Ref.make(new Map<string, AcpCompactionState>());
    const assistantSegmentRef = yield* Ref.make<AcpAssistantSegmentState>({ nextSegmentIndex: 0 });
    // The options the agent lists itself. Readers go through
    // `readConfigOptions`, which adds the legacy stand-ins for native controls.
    const configOptionsRef = yield* Ref.make(sessionConfigOptionsFromSetup(undefined));
    const legacyModelStateRef = yield* Ref.make<EffectAcpSchema.SessionModelState | undefined>(
      undefined,
    );
    const initializeResultRef = yield* Ref.make<EffectAcpSchema.InitializeResponse | undefined>(
      undefined,
    );
    const startStateRef = yield* Ref.make<AcpStartState>({ _tag: "NotStarted" });
    const nativeControls = options.sessionControls === "native";
    const readLegacyConfigOptions = nativeControls
      ? Effect.gen(function* () {
          return legacyControlConfigOptions({
            configOptions: yield* Ref.get(configOptionsRef),
            modeState: yield* Ref.get(modeStateRef),
            modelState: yield* Ref.get(legacyModelStateRef),
          });
        })
      : Effect.succeed<ReadonlyArray<EffectAcpSchema.SessionConfigOption>>([]);
    const readConfigOptions = Effect.gen(function* () {
      const listed = yield* Ref.get(configOptionsRef);
      const legacy = yield* readLegacyConfigOptions;
      return legacy.length === 0 ? listed : [...listed, ...legacy];
    });

    let currentRequestLogger = options.requestLogger;
    let currentProtocolLogger = options.protocolLogging?.logger;
    let currentReportRevisedToolCalls = options.reportRevisedToolCalls;
    const logRequest = (event: AcpSessionRequestLogEvent) => {
      const requestLogger = currentRequestLogger;
      if (!requestLogger) return Effect.void;
      return Effect.suspend(() => requestLogger(event)).pipe(
        Effect.catchDefect((defect) =>
          Effect.logWarning("acp request logger failed", {
            method: event.method,
            status: event.status,
            errorName: defect instanceof Error ? defect.name : typeof defect,
          }),
        ),
      );
    };
    // Set once a stderr line ended the process; requests then fail with it
    // rather than with the bare "process exited" the transport reports.
    const fatalRef = yield* Ref.make<string | undefined>(undefined);
    const withFatalReason = <A>(
      effect: Effect.Effect<A, EffectAcpErrors.AcpError>,
    ): Effect.Effect<A, EffectAcpErrors.AcpError> =>
      effect.pipe(
        Effect.catch((error) =>
          Ref.get(fatalRef).pipe(
            Effect.flatMap((reason) =>
              reason === undefined
                ? Effect.fail(error)
                : Effect.fail(
                    new EffectAcpErrors.AcpRequestError({
                      code: -32000,
                      errorMessage: reason,
                      data: { reason: "stderr" },
                    }),
                  ),
            ),
          ),
        ),
      );

    const runLoggedRequest = <A>(
      method: string,
      payload: unknown,
      effect: Effect.Effect<A, EffectAcpErrors.AcpError>,
    ): Effect.Effect<A, EffectAcpErrors.AcpError> =>
      logRequest({ method, payload, status: "started" }).pipe(
        Effect.flatMap(() =>
          withFatalReason(effect).pipe(
            Effect.tap((result) =>
              logRequest({
                method,
                payload,
                status: "succeeded",
                result,
              }),
            ),
            Effect.onError((cause) =>
              logRequest({
                method,
                payload,
                status: "failed",
                cause,
              }),
            ),
          ),
        ),
      );

    type AuthenticateState =
      | { readonly _tag: "NotAuthenticated" }
      | {
          readonly _tag: "Authenticating";
          readonly deferred: Deferred.Deferred<boolean, EffectAcpErrors.AcpError>;
        }
      | { readonly _tag: "Authenticated" }
      | { readonly _tag: "Failed" };
    const authenticateStateRef = yield* Ref.make<AuthenticateState>({
      _tag: "NotAuthenticated",
    });

    const spawnEnv = options.spawn.env
      ? options.spawn.inheritEnv === false
        ? options.spawn.env
        : { ...process.env, ...options.spawn.env }
      : undefined;
    const plan = resolveAcpSpawnPlan(options.spawn, spawnEnv ?? process.env);
    const child = yield* spawner
      .spawn(
        makeCommandWithShell(
          plan.command,
          plan.args,
          hideWindowsConsole({
            ...plan.options,
            ...(options.spawn.cwd ? { cwd: options.spawn.cwd } : {}),
            ...(spawnEnv ? { env: spawnEnv } : {}),
            // Closing the session scope must end the agent even when it
            // ignores SIGTERM, or a stuck agent blocks every teardown.
            forceKillAfter: FORCE_KILL_AFTER,
          }),
        ),
      )
      .pipe(
        Effect.provideService(Scope.Scope, runtimeScope),
        Effect.mapError(
          (cause) =>
            new EffectAcpErrors.AcpSpawnError({
              command: options.spawn.command,
              cause,
            }),
        ),
      );

    let childExited = false;
    yield* child.exitCode.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          childExited = true;
        }),
      ),
      Effect.ignore,
      Effect.forkIn(runtimeScope),
    );

    if (options.spawn.onSpawned) {
      yield* options.spawn
        .onSpawned(Number(child.pid))
        .pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(runtimeScope));
    }

    const acpContext = yield* Layer.build(
      EffectAcpClient.layerChildProcess(child, {
        bufferNotifications: false,
        ...(options.protocolLogging?.logIncoming !== undefined
          ? { logIncoming: options.protocolLogging.logIncoming }
          : {}),
        ...(options.protocolLogging?.logOutgoing !== undefined
          ? { logOutgoing: options.protocolLogging.logOutgoing }
          : {}),
        ...(options.protocolLogging
          ? {
              logger: (event: EffectAcpProtocol.AcpProtocolLogEvent) => {
                const protocolLogger = currentProtocolLogger;
                if (!protocolLogger) return Effect.void;
                return Effect.suspend(() => protocolLogger(event)).pipe(
                  Effect.catchDefect((defect) =>
                    Effect.logWarning("acp protocol logger failed", {
                      direction: event.direction,
                      stage: event.stage,
                      errorName: defect instanceof Error ? defect.name : typeof defect,
                    }),
                  ),
                );
              },
            }
          : {}),
        ...(options.onStderrLine || options.stderrFailure
          ? {
              onStderrLine: (line: string) =>
                Effect.gen(function* () {
                  if (options.onStderrLine) yield* options.onStderrLine(line);
                  const reason = options.stderrFailure?.(line);
                  if (reason !== undefined && (yield* Ref.get(fatalRef)) === undefined) {
                    yield* Ref.set(fatalRef, reason);
                    // Scope cleanup's deadline doesn't apply to a direct kill.
                    yield* child.kill({ forceKillAfter: FORCE_KILL_AFTER }).pipe(Effect.ignore);
                  }
                }),
            }
          : {}),
      }),
    ).pipe(Effect.provideService(Scope.Scope, runtimeScope));

    const acp = yield* Effect.service(EffectAcpClient.AcpClient).pipe(Effect.provide(acpContext));

    // `session/load` replays the conversation as ordinary updates; only
    // updates produced by a prompt we sent are live content, or, for an agent
    // that starts turns of its own, anything after the session opened. A count:
    // an agent steered by a second prompt has two open at once.
    const promptsInFlightRef = yield* Ref.make(0);
    /** Turns the agent started or ended itself so far (`markAgentTurnBoundary`). */
    const agentTurnBoundariesRef = yield* Ref.make(0);
    const liveOutsidePromptRef = yield* Ref.make(false);
    const replayingHistoryRef = yield* Ref.make(false);
    // This session's id once known; updates for any other id are a subagent's.
    const ownSessionIdRef = yield* Ref.make<string | undefined>(options.resumeSessionId);
    const contextWindowRef = yield* Ref.make<number | undefined>(undefined);
    const foreignUpdateHandlerRef = yield* Ref.make<
      ((notification: EffectAcpSchema.SessionNotification) => Effect.Effect<void>) | undefined
    >(undefined);
    // A resumed session restarts segment numbering at 0 in this process, so
    // its items would collide with the ones persisted by the previous run.
    let currentItemIdScope = options.resumeSessionId ? `:r${Date.now().toString(36)}` : "";
    let quotaHandlerRegistered = false;
    let lastEntity: string | undefined;
    yield* acp.handleSessionUpdate((received) =>
      Effect.gen(function* () {
        const notification = options.normalizeSessionUpdate?.(received) ?? received;
        const ownSessionId = yield* Ref.get(ownSessionIdRef);
        if (ownSessionId !== undefined && String(notification.sessionId) !== ownSessionId) {
          const handler = yield* Ref.get(foreignUpdateHandlerRef);
          if (handler) yield* handler(notification);
          return;
        }
        // A cursor may arrive long after the entity it names. Associate the
        // first chunk with its live turn, without replaying loaded history.
        if (
          options.clientCapabilities?.session?.cursors &&
          ((yield* Ref.get(promptsInFlightRef)) === 1 ||
            ((yield* Ref.get(liveOutsidePromptRef)) && !(yield* Ref.get(replayingHistoryRef))))
        ) {
          const key = cursorEntityKey(notification.update);
          if (key !== undefined && key !== lastEntity) {
            lastEntity = key;
            yield* Queue.offer(eventQueue, { _tag: "CursorEntity", key });
          }
        }
        const contextUsage = options.contextUsage;
        const usedTokens = contextUsage?.usedTokens(notification);
        if (usedTokens !== undefined) {
          const maxTokens = yield* Ref.get(contextWindowRef);
          yield* Queue.offer(eventQueue, {
            _tag: "ContextUsage",
            usedTokens,
            ...(maxTokens !== undefined ? { maxTokens } : {}),
          });
        }
        yield* handleSessionUpdate({
          queue: eventQueue,
          modeStateRef,
          toolCallsRef,
          compactionsRef,
          assistantSegmentRef,
          promptsInFlightRef,
          liveOutsidePromptRef,
          replayingHistoryRef,
          itemIdScope: currentItemIdScope,
          params: notification,
          // A descriptor classifies a tool call by what the agent sent, not
          // by the bounded copy (bounding can drop a field that matters).
          receivedUpdate: received.update,
          ...(nativeControls ? { configOptionsRef } : {}),
          ...(options.normalizeToolCall ? { normalizeToolCall: options.normalizeToolCall } : {}),
          ...(options.trackSilentToolCalls ? { trackSilentToolCalls: true } : {}),
          ...(currentReportRevisedToolCalls !== undefined
            ? { reportRevisedToolCalls: currentReportRevisedToolCalls }
            : {}),
          ...(options.cancellationNotice !== undefined
            ? { cancellationNotice: options.cancellationNotice }
            : {}),
        });
      }),
    );

    const initializeClientCapabilities = {
      fs: {
        readTextFile: false,
        writeTextFile: false,
        ...options.clientCapabilities?.fs,
      },
      terminal: options.clientCapabilities?.terminal ?? false,
      ...(options.clientCapabilities?.auth ? { auth: options.clientCapabilities.auth } : {}),
      ...(options.clientCapabilities?.elicitation
        ? { elicitation: options.clientCapabilities.elicitation }
        : {}),
      ...(options.clientCapabilities?.session
        ? { session: options.clientCapabilities.session }
        : {}),
      ...(options.clientCapabilities?._meta ? { _meta: options.clientCapabilities._meta } : {}),
    } satisfies NonNullable<EffectAcpSchema.InitializeRequest["clientCapabilities"]>;

    const getStartedState = Effect.gen(function* () {
      const state = yield* Ref.get(startStateRef);
      if (state._tag === "Started") {
        return state.result;
      }
      return yield* new EffectAcpErrors.AcpTransportError({
        detail: "ACP session runtime has not been started",
        cause: "ACP session runtime has not been started",
      });
    });

    const validateConfigOptionValue = (
      configId: string,
      value: string | boolean,
    ): Effect.Effect<void, EffectAcpErrors.AcpError> =>
      Effect.gen(function* () {
        const configOption = findSessionConfigOption(yield* readConfigOptions, configId);
        if (!configOption) {
          return;
        }
        if (configOption.type === "boolean") {
          if (typeof value === "boolean") {
            return;
          }
          return yield* new EffectAcpErrors.AcpRequestError({
            code: -32602,
            errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": expected boolean`,
            data: {
              configId: configOption.id,
              expectedType: "boolean",
              receivedValue: value,
            },
          });
        }
        if (typeof value !== "string") {
          return yield* new EffectAcpErrors.AcpRequestError({
            code: -32602,
            errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": expected string`,
            data: {
              configId: configOption.id,
              expectedType: "string",
              receivedValue: value,
            },
          });
        }
        const allowedValues = collectSessionConfigOptionValues(configOption);
        if (allowedValues.includes(value)) {
          return;
        }
        // This message reaches the chat as the turn error; a 150-model catalog
        // spelled out there buries the one useful fact.
        const expected =
          allowedValues.length <= MAX_LISTED_CONFIG_OPTION_VALUES
            ? `expected one of ${allowedValues.join(", ")}`
            : `the agent doesn't offer it right now (${allowedValues.length} other choices available)`;
        return yield* new EffectAcpErrors.AcpRequestError({
          code: -32602,
          errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": ${expected}`,
          data: {
            configId: configOption.id,
            allowedValues,
            receivedValue: value,
          },
        });
      });

    const updateConfigOptions = (
      response:
        | EffectAcpSchema.SetSessionConfigOptionResponse
        | EffectAcpSchema.LoadSessionResponse
        | EffectAcpSchema.NewSessionResponse
        | EffectAcpSchema.ResumeSessionResponse,
    ): Effect.Effect<void> => Ref.set(configOptionsRef, sessionConfigOptionsFromSetup(response));

    // When a `session/set_config_option` reply omits `configOptions`, update
    // only the changed option's `currentValue` in place instead of wiping the
    // whole list to `[]` (which would defeat warm-turn skip-if-unchanged checks).
    const updateConfigOptionsAfterSet = (
      response: EffectAcpSchema.SetSessionConfigOptionResponse,
      configId: string,
      value: string | boolean,
    ): Effect.Effect<void> =>
      response.configOptions !== undefined
        ? updateConfigOptions(response)
        : Ref.update(configOptionsRef, (current) =>
            current.map((option) =>
              option.id !== configId
                ? option
                : option.type === "boolean" && typeof value === "boolean"
                  ? { ...option, currentValue: value }
                  : option.type !== "boolean" && typeof value === "string"
                    ? { ...option, currentValue: value }
                    : option,
            ),
          );

    const updateCurrentModeId = (modeId: string): Effect.Effect<void> =>
      Ref.update(modeStateRef, (current) =>
        current ? { ...current, currentModeId: modeId } : current,
      );

    const authenticateOnce = (
      initializeResult: EffectAcpSchema.InitializeResponse,
    ): Effect.Effect<boolean, EffectAcpErrors.AcpError> =>
      Effect.gen(function* () {
        if (!shouldAuthenticate(options.authMethodId, initializeResult.authMethods)) {
          return false;
        }
        const methodId = options.authMethodId;
        const deferred = yield* Deferred.make<boolean, EffectAcpErrors.AcpError>();
        const action = yield* Ref.modify(authenticateStateRef, (state) => {
          switch (state._tag) {
            case "Authenticated":
              return [Effect.succeed(true), state] as const;
            case "Failed":
              return [Effect.succeed(false), state] as const;
            case "Authenticating":
              return [Deferred.await(state.deferred), state] as const;
            case "NotAuthenticated": {
              const authenticatePayload = {
                methodId,
              } satisfies EffectAcpSchema.AuthenticateRequest;
              const authenticate = runLoggedRequest(
                "authenticate",
                authenticatePayload,
                acp.agent.authenticate(authenticatePayload),
              );
              const bounded =
                options.authenticateTimeoutMs === undefined
                  ? authenticate
                  : authenticate.pipe(
                      Effect.timeoutOrElse({
                        duration: options.authenticateTimeoutMs,
                        orElse: () => Effect.fail(EffectAcpErrors.AcpRequestError.authRequired()),
                      }),
                    );
              return [
                bounded.pipe(
                  Effect.tap(() =>
                    Ref.set(authenticateStateRef, { _tag: "Authenticated" }).pipe(
                      Effect.andThen(Deferred.succeed(deferred, true)),
                    ),
                  ),
                  Effect.as(true),
                  Effect.onError((cause) =>
                    Ref.set(
                      authenticateStateRef,
                      Cause.hasInterruptsOnly(cause)
                        ? { _tag: "NotAuthenticated" }
                        : { _tag: "Failed" },
                    ).pipe(Effect.andThen(Deferred.failCause(deferred, cause))),
                  ),
                ),
                { _tag: "Authenticating", deferred } as const,
              ] as const;
            }
          }
        });
        return yield* action;
      });

    const withLazyAuthenticate = <A>(
      effect: Effect.Effect<A, EffectAcpErrors.AcpError>,
      hooks?: { readonly onAuthenticateAttempt?: () => void },
    ): Effect.Effect<A, EffectAcpErrors.AcpError> =>
      options.lazyAuthenticate !== true
        ? effect
        : Effect.gen(function* () {
            const wasAuthenticatedBefore =
              (yield* Ref.get(authenticateStateRef))._tag === "Authenticated";
            return yield* effect.pipe(
              Effect.catchIf(
                (error): error is EffectAcpErrors.AcpRequestError =>
                  !wasAuthenticatedBefore &&
                  error._tag === "AcpRequestError" &&
                  error.code === -32000,
                (error) =>
                  Effect.gen(function* () {
                    if (childExited || (yield* Ref.get(fatalRef)) !== undefined) {
                      return yield* Effect.fail(error);
                    }
                    const initializeResult = yield* Ref.get(initializeResultRef);
                    if (initializeResult === undefined) {
                      return yield* Effect.fail(error);
                    }
                    hooks?.onAuthenticateAttempt?.();
                    const didAuthenticate = yield* authenticateOnce(initializeResult);
                    if (!didAuthenticate) {
                      return yield* Effect.fail(error);
                    }
                    return yield* effect;
                  }),
              ),
            );
          });

    /** A change of a legacy stand-in option, sent the way that field is set. */
    const setLegacyControl = (
      sessionId: string,
      configId: string,
      value: string,
    ): Effect.Effect<EffectAcpSchema.SetSessionConfigOptionResponse, EffectAcpErrors.AcpError> =>
      Effect.gen(function* () {
        if (configId === LEGACY_MODE_OPTION_ID) {
          const payload = { sessionId, modeId: value };
          yield* withLazyAuthenticate(
            runLoggedRequest(
              "session/set_mode",
              payload,
              acp.raw.request("session/set_mode", payload),
            ),
          );
          yield* updateCurrentModeId(value);
        } else {
          const payload = { sessionId, modelId: value };
          yield* withLazyAuthenticate(
            runLoggedRequest("session/set_model", payload, acp.agent.setSessionModel(payload)),
          );
          yield* Ref.update(legacyModelStateRef, (current) =>
            current ? { ...current, currentModelId: value } : current,
          );
        }
        return { configOptions: [...(yield* readConfigOptions)] };
      });

    const setConfigOption = (
      configId: string,
      value: string | boolean,
    ): Effect.Effect<EffectAcpSchema.SetSessionConfigOptionResponse, EffectAcpErrors.AcpError> =>
      validateConfigOptionValue(configId, value).pipe(
        Effect.flatMap(() => getStartedState),
        Effect.flatMap((started) =>
          Effect.all([readConfigOptions, readLegacyConfigOptions]).pipe(
            Effect.flatMap(([configOptions, legacy]) => {
              const existing = findSessionConfigOption(configOptions, configId);
              if (existing && configOptionCurrentValueMatches(existing, value)) {
                return Effect.succeed({
                  configOptions,
                } satisfies EffectAcpSchema.SetSessionConfigOptionResponse);
              }
              if (legacy.some((option) => option.id === configId) && typeof value === "string") {
                return setLegacyControl(started.sessionId, configId, value);
              }
              const requestPayload =
                typeof value === "boolean"
                  ? ({
                      sessionId: started.sessionId,
                      configId,
                      type: "boolean",
                      value,
                    } satisfies EffectAcpSchema.SetSessionConfigOptionRequest)
                  : ({
                      sessionId: started.sessionId,
                      configId,
                      value: String(value),
                    } satisfies EffectAcpSchema.SetSessionConfigOptionRequest);
              return withLazyAuthenticate(
                runLoggedRequest(
                  "session/set_config_option",
                  requestPayload,
                  acp.agent.setSessionConfigOption(requestPayload),
                ),
              ).pipe(
                Effect.tap((response) => updateConfigOptionsAfterSet(response, configId, value)),
                Effect.flatMap((response) =>
                  nativeControls
                    ? readConfigOptions.pipe(
                        Effect.map((composed) => ({ ...response, configOptions: composed })),
                      )
                    : Effect.succeed(response),
                ),
              );
            }),
          ),
        ),
      );

    // Native controls: the option ids are the agent's own (`permission`,
    // `sigit-model`) and can change with its updates, so they are looked up
    // when used. Mapped controls keep the conventional ids.
    const modeConfigId = nativeControls
      ? readConfigOptions.pipe(
          Effect.map(
            (configOptions) =>
              (
                configOptions.find(
                  (option) => option.id.trim().toLowerCase() === LEGACY_MODE_OPTION_ID,
                ) ??
                configOptions.find(
                  (option) => option.type === "select" && isModeConfigOption(option),
                )
              )?.id ?? LEGACY_MODE_OPTION_ID,
          ),
        )
      : Effect.succeed(LEGACY_MODE_OPTION_ID);
    const currentModelConfigId = nativeControls
      ? readConfigOptions.pipe(
          Effect.map((configOptions) => findModelConfigOption(configOptions)?.id.trim()),
        )
      : Effect.succeed<string | undefined>(undefined);

    const initializeStateRef = yield* Ref.make<
      | { readonly _tag: "NotInitialized" }
      | {
          readonly _tag: "Initializing";
          readonly deferred: Deferred.Deferred<
            EffectAcpSchema.InitializeResponse,
            EffectAcpErrors.AcpError
          >;
        }
      | { readonly _tag: "Initialized"; readonly result: EffectAcpSchema.InitializeResponse }
    >({ _tag: "NotInitialized" });

    const initializeOnlyOnce = Effect.gen(function* () {
      const initializePayload = {
        protocolVersion: 1,
        clientCapabilities: initializeClientCapabilities,
        clientInfo: options.clientInfo,
        ...(options.initializeMeta ? { _meta: { ...options.initializeMeta } } : {}),
      } satisfies EffectAcpSchema.InitializeRequest;

      const initializeResult = yield* runLoggedRequest(
        "initialize",
        initializePayload,
        acp.agent.initialize(initializePayload),
      );

      yield* Ref.set(initializeResultRef, initializeResult);
      // Register after initialize so the client's buffer retains notifications
      // read in the same batch as the initialize response.
      if (!quotaHandlerRegistered) {
        quotaHandlerRegistered = true;
        yield* acp.handleQuotaStatusUpdate((snapshot) =>
          Effect.gen(function* () {
            if ((yield* Ref.get(initializeResultRef))?.agentCapabilities?.quota != null)
              yield* Queue.offer(eventQueue, { _tag: "QuotaStatus", snapshot });
          }),
        );
      }
      if (options.verifyInitialize) yield* options.verifyInitialize(initializeResult);
      options.onInitialized?.(initializeResult);

      const canStandardFork =
        initializeResult.agentCapabilities?.sessionCapabilities?.fork !== undefined &&
        initializeResult.agentCapabilities?.sessionCapabilities?.fork !== null;
      if (options.standardForkSession !== undefined && !canStandardFork) {
        return yield* Effect.fail(EffectAcpErrors.AcpRequestError.methodNotFound("session/fork"));
      }

      if (options.lazyAuthenticate !== true) {
        yield* authenticateOnce(initializeResult);
      }

      return initializeResult;
    });

    const initializeOnly = Effect.gen(function* () {
      const deferred = yield* Deferred.make<
        EffectAcpSchema.InitializeResponse,
        EffectAcpErrors.AcpError
      >();
      const effect = yield* Ref.modify(initializeStateRef, (state) => {
        switch (state._tag) {
          case "Initialized":
            return [Effect.succeed(state.result), state] as const;
          case "Initializing":
            return [Deferred.await(state.deferred), state] as const;
          case "NotInitialized":
            return [
              initializeOnlyOnce.pipe(
                Effect.tap((result) =>
                  Ref.set(initializeStateRef, { _tag: "Initialized", result }).pipe(
                    Effect.andThen(Deferred.succeed(deferred, result)),
                  ),
                ),
                Effect.onError((cause) =>
                  Deferred.failCause(deferred, cause).pipe(
                    Effect.andThen(Ref.set(initializeStateRef, { _tag: "NotInitialized" })),
                  ),
                ),
              ),
              { _tag: "Initializing", deferred } as const,
            ] as const;
        }
      });
      return yield* effect;
    });

    const startOnce = (overrides?: AcpSessionRuntimeStartOverrides) =>
      Effect.gen(function* () {
        if (overrides !== undefined) {
          if (overrides.requestLogger !== undefined) {
            currentRequestLogger = overrides.requestLogger;
          }
          if (overrides.protocolLogging !== undefined) {
            currentProtocolLogger = overrides.protocolLogging.logger;
          }
          if (overrides.reportRevisedToolCalls !== undefined) {
            currentReportRevisedToolCalls = overrides.reportRevisedToolCalls;
          }
        }
        const effectiveCwd = overrides?.cwd ?? options.cwd;
        const effectiveMcpServers = overrides?.mcpServers ?? options.mcpServers ?? [];
        const effectiveResolveSessionSetup =
          overrides?.resolveSessionSetup ?? options.resolveSessionSetup;
        const effectiveResumeSessionId =
          overrides !== undefined ? overrides.resumeSessionId : options.resumeSessionId;
        const effectiveResumePolicy = overrides?.resumePolicy ?? options.resumePolicy;
        const effectiveForkSession =
          overrides !== undefined ? overrides.forkSession : options.forkSession;
        const effectiveStandardForkSession =
          overrides !== undefined ? overrides.standardForkSession : options.standardForkSession;
        const effectiveOnInitialized = overrides?.onInitialized ?? options.onInitialized;

        const initializeResult = yield* initializeOnly;
        // Re-notify adopting callers and re-check `session/fork` support even
        // when `initializeOnly` returned a cached result from standby warm-up.
        effectiveOnInitialized?.(initializeResult);
        const canStandardFork =
          initializeResult.agentCapabilities?.sessionCapabilities?.fork !== undefined &&
          initializeResult.agentCapabilities?.sessionCapabilities?.fork !== null;
        if (effectiveStandardForkSession !== undefined && !canStandardFork) {
          return yield* Effect.fail(EffectAcpErrors.AcpRequestError.methodNotFound("session/fork"));
        }

        const mcpServers = supportedMcpServers(
          effectiveMcpServers,
          initializeResult.agentCapabilities?.mcpCapabilities,
          options.assumeHttpMcp === true,
        );
        const attachedMcpServerNames = mcpServers.map((server) => server.name);
        const supportsAdditionalDirectories =
          initializeResult.agentCapabilities?.sessionCapabilities?.additionalDirectories !==
            undefined &&
          initializeResult.agentCapabilities?.sessionCapabilities?.additionalDirectories !== null;
        const sessionSetup = effectiveResolveSessionSetup
          ? yield* effectiveResolveSessionSetup({
              initializeResult,
              attachedMcpServerNames: new Set(attachedMcpServerNames),
              supportsAdditionalDirectories,
            })
          : undefined;
        const sessionMeta =
          sessionSetup?.meta !== undefined && Object.keys(sessionSetup.meta).length > 0
            ? { ...sessionSetup.meta }
            : undefined;
        const additionalDirectories =
          supportsAdditionalDirectories &&
          sessionSetup?.additionalDirectories !== undefined &&
          sessionSetup.additionalDirectories.length > 0
            ? [
                ...new Set(
                  sessionSetup.additionalDirectories.filter((dir) => dir.trim().length > 0),
                ),
              ]
            : undefined;
        const systemPromptApplied =
          sessionSetup?.systemPromptApplied === true && sessionMeta !== undefined;
        const sessionExtraFields = {
          ...(sessionMeta !== undefined ? { _meta: sessionMeta } : {}),
          ...(additionalDirectories !== undefined && additionalDirectories.length > 0
            ? { additionalDirectories }
            : {}),
        };

        let sessionId: string;
        let sessionSetupResult:
          | EffectAcpSchema.LoadSessionResponse
          | EffectAcpSchema.NewSessionResponse
          | EffectAcpSchema.ResumeSessionResponse
          | EffectAcpSchema.ForkSessionResponse;
        let resumeFailure: string | undefined;
        if (effectiveStandardForkSession !== undefined) {
          const forkPayload = {
            sessionId: effectiveStandardForkSession.sessionId,
            ...(effectiveStandardForkSession.cursorId !== undefined
              ? { cursorId: effectiveStandardForkSession.cursorId }
              : {}),
            cwd: effectiveCwd,
            mcpServers,
            ...sessionExtraFields,
          } satisfies EffectAcpSchema.ForkSessionRequest;
          const forked = yield* withLazyAuthenticate(
            runLoggedRequest("session/fork", forkPayload, acp.agent.forkSession(forkPayload)),
          );
          sessionId = forked.sessionId;
          sessionSetupResult = forked;
        } else {
          const forkedSessionId = effectiveForkSession
            ? yield* effectiveForkSession((method, payload) =>
                withLazyAuthenticate(
                  runLoggedRequest(method, payload, acp.raw.request(method, payload)),
                ),
              )
            : undefined;
          const reopenSessionId = forkedSessionId ?? effectiveResumeSessionId;
          if (reopenSessionId) {
            // Set resumed identity and item-id scope BEFORE `session/load` or
            // `session/resume` so replayed updates filter foreign sessions and
            // new replies never collide with persisted item IDs from earlier runs.
            if (currentItemIdScope.length === 0) {
              currentItemIdScope = `:r${Date.now().toString(36)}`;
            }
            yield* Ref.set(ownSessionIdRef, reopenSessionId);
            const reopenPayload = {
              sessionId: reopenSessionId,
              cwd: effectiveCwd,
              mcpServers,
              ...sessionExtraFields,
            } satisfies EffectAcpSchema.LoadSessionRequest & EffectAcpSchema.ResumeSessionRequest;
            // `session/resume` reopens without replaying the conversation, which
            // `session/load` streams back update by update; prefer it when offered.
            const canResume =
              initializeResult.agentCapabilities?.sessionCapabilities?.resume !== undefined &&
              initializeResult.agentCapabilities?.sessionCapabilities?.resume !== null;
            let resumeAuthAttempted = false;
            const resumed = yield* withLazyAuthenticate(
              canResume
                ? runLoggedRequest(
                    "session/resume",
                    reopenPayload,
                    acp.agent.resumeSession(reopenPayload),
                  )
                : Ref.set(replayingHistoryRef, true).pipe(
                    Effect.andThen(
                      runLoggedRequest(
                        "session/load",
                        reopenPayload,
                        acp.agent.loadSession(reopenPayload),
                      ),
                    ),
                    Effect.ensuring(Ref.set(replayingHistoryRef, false)),
                  ),
              {
                onAuthenticateAttempt: () => {
                  resumeAuthAttempted = true;
                },
              },
            ).pipe(Effect.exit);
            const authStateAfterResume = yield* Ref.get(authenticateStateRef);
            const resumedAuthFailure =
              options.lazyAuthenticate === true &&
              Exit.isFailure(resumed) &&
              ((isAcpRequestError(Cause.squash(resumed.cause)) &&
                (Cause.squash(resumed.cause) as EffectAcpErrors.AcpRequestError).code === -32000) ||
                (resumeAuthAttempted && authStateAfterResume._tag !== "Authenticated"));
            if (Exit.isSuccess(resumed)) {
              sessionId = reopenSessionId;
              sessionSetupResult = resumed.value;
            } else if (
              forkedSessionId !== undefined ||
              effectiveResumePolicy === "required" ||
              resumedAuthFailure
            ) {
              return yield* Effect.failCause(resumed.cause);
            } else {
              const failure = Cause.squash(resumed.cause);
              resumeFailure =
                failure instanceof Error && failure.message ? failure.message : "unknown error";
              // The replacement session's id is unknown until it answers; its
              // early updates (its controls) must not be dropped as a stranger's.
              yield* Ref.set(ownSessionIdRef, undefined);
              const createPayload = {
                cwd: effectiveCwd,
                mcpServers,
                ...sessionExtraFields,
              } satisfies EffectAcpSchema.NewSessionRequest;
              const created = yield* withLazyAuthenticate(
                runLoggedRequest(
                  "session/new",
                  createPayload,
                  acp.agent.createSession(createPayload),
                ),
              );
              sessionId = created.sessionId;
              sessionSetupResult = created;
            }
          } else {
            const createPayload = {
              cwd: effectiveCwd,
              mcpServers,
              ...sessionExtraFields,
            } satisfies EffectAcpSchema.NewSessionRequest;
            const created = yield* withLazyAuthenticate(
              runLoggedRequest(
                "session/new",
                createPayload,
                acp.agent.createSession(createPayload),
              ),
            );
            sessionId = created.sessionId;
            sessionSetupResult = created;
          }
        }

        yield* Ref.set(modeStateRef, parseSessionModeState(sessionSetupResult));
        // Native controls: an agent may send its options as a notification
        // while the session opens and answer without any (`session/load`);
        // an answer that lists none must not wipe those.
        const setupListsOptions =
          sessionSetupResult.configOptions !== undefined &&
          sessionSetupResult.configOptions !== null;
        if (!nativeControls || setupListsOptions) {
          yield* Ref.set(configOptionsRef, sessionConfigOptionsFromSetup(sessionSetupResult));
        }
        if (nativeControls) {
          yield* Ref.set(
            legacyModelStateRef,
            "models" in sessionSetupResult ? (sessionSetupResult.models ?? undefined) : undefined,
          );
        }

        yield* Ref.set(ownSessionIdRef, sessionId);
        yield* Ref.set(contextWindowRef, options.contextUsage?.windowTokens?.(sessionSetupResult));
        if (options.liveOutsidePrompt) yield* Ref.set(liveOutsidePromptRef, true);
        const nextState = {
          sessionId,
          initializeResult,
          sessionSetupResult,
          modelConfigId: extractModelConfigId(sessionSetupResult),
          attachedMcpServerNames,
          ...(systemPromptApplied ? { systemPromptApplied: true } : {}),
          ...(additionalDirectories !== undefined && additionalDirectories.length > 0
            ? { additionalDirectoriesApplied: additionalDirectories }
            : {}),
          ...(resumeFailure !== undefined ? { resumeFailure } : {}),
        } satisfies AcpStartedState;
        return nextState;
      });

    // A session the agent can close is closed before the process ends, so
    // the agent stops what it runs for it (Grok's background shells live in
    // process groups of their own and would outlive a bare kill).
    yield* Scope.addFinalizer(
      runtimeScope,
      Effect.gen(function* () {
        if (options.skipCloseSessionOnTeardown === true) return;
        const state = yield* Ref.get(startStateRef);
        if (state._tag !== "Started") return;
        const close = state.result.initializeResult.agentCapabilities?.sessionCapabilities?.close;
        if (close === undefined || close === null) return;
        const payload = { sessionId: state.result.sessionId };
        yield* runLoggedRequest("session/close", payload, acp.agent.closeSession(payload)).pipe(
          Effect.timeout(SESSION_CLOSE_TIMEOUT),
          Effect.ignore,
        );
      }),
    );

    const start = (overrides?: AcpSessionRuntimeStartOverrides) =>
      Effect.gen(function* () {
        const deferred = yield* Deferred.make<
          AcpSessionRuntimeStartResult,
          EffectAcpErrors.AcpError
        >();
        const effect = yield* Ref.modify(startStateRef, (state) => {
          switch (state._tag) {
            case "Started":
              return [Effect.succeed(state.result), state] as const;
            case "Starting":
              return [Deferred.await(state.deferred), state] as const;
            case "NotStarted":
              return [
                startOnce(overrides).pipe(
                  Effect.tap((result) =>
                    Ref.set(startStateRef, { _tag: "Started", result }).pipe(
                      Effect.andThen(Deferred.succeed(deferred, result)),
                    ),
                  ),
                  Effect.onError((cause) =>
                    Deferred.failCause(deferred, cause).pipe(
                      Effect.andThen(Ref.set(startStateRef, { _tag: "NotStarted" })),
                    ),
                  ),
                ),
                { _tag: "Starting", deferred } satisfies AcpStartState,
              ] as const;
          }
        });
        return yield* effect;
      });

    return {
      handleRequestPermission: acp.handleRequestPermission,
      handleElicitation: acp.handleElicitation,
      handleReadTextFile: acp.handleReadTextFile,
      handleWriteTextFile: acp.handleWriteTextFile,
      handleCreateTerminal: acp.handleCreateTerminal,
      handleTerminalOutput: acp.handleTerminalOutput,
      handleTerminalWaitForExit: acp.handleTerminalWaitForExit,
      handleTerminalKill: acp.handleTerminalKill,
      handleTerminalRelease: acp.handleTerminalRelease,
      handleSessionUpdate: acp.handleSessionUpdate,
      handleElicitationComplete: acp.handleElicitationComplete,
      handleUnknownExtRequest: acp.handleUnknownExtRequest,
      handleUnknownExtNotification: acp.handleUnknownExtNotification,
      handleExtRequest: acp.handleExtRequest,
      handleExtNotification: acp.handleExtNotification,
      handleForeignSessionUpdate: (handler) => Ref.set(foreignUpdateHandlerRef, handler),
      getToolCall: (toolCallId) =>
        Ref.get(toolCallsRef).pipe(Effect.map((calls) => calls.get(toolCallId))),
      initializeOnly: () => initializeOnly,
      start,
      getEvents: () => Stream.fromQueue(eventQueue),
      flushEvents: (holdUntil) =>
        Effect.gen(function* () {
          const acknowledge = yield* Deferred.make<void>();
          yield* Queue.offer(eventQueue, {
            _tag: "EventStreamBarrier",
            acknowledge,
            ...(holdUntil ? { holdUntil } : {}),
          });
          yield* Deferred.await(acknowledge).pipe(
            Effect.timeout(EVENT_FLUSH_TIMEOUT),
            Effect.ignore,
          );
        }),
      inOrder: (run) => Queue.offer(eventQueue, { _tag: "InOrder", run }).pipe(Effect.asVoid),
      markAgentTurnBoundary: closeActiveAssistantSegment({
        queue: eventQueue,
        assistantSegmentRef,
      }).pipe(Effect.andThen(Ref.update(agentTurnBoundariesRef, (count) => count + 1))),
      closeAssistantSegment: closeActiveAssistantSegment({
        queue: eventQueue,
        assistantSegmentRef,
      }),
      closeAssistantSegmentNow: Ref.modify(assistantSegmentRef, (current) =>
        current.activeItemId === undefined
          ? ([undefined, current] as const)
          : ([current.activeItemId, { nextSegmentIndex: current.nextSegmentIndex }] as const),
      ),
      openAssistantSegmentNow: getStartedState.pipe(
        Effect.orDie,
        Effect.flatMap((started) =>
          Ref.modify(
            assistantSegmentRef,
            (
              current,
            ): readonly [
              { readonly itemId: string; readonly opened: boolean },
              AcpAssistantSegmentState,
            ] => {
              if (current.activeItemId !== undefined) {
                return [{ itemId: current.activeItemId, opened: false }, current] as const;
              }
              const itemId = assistantItemId(
                `${started.sessionId}${currentItemIdScope}`,
                current.nextSegmentIndex,
              );
              return [
                { itemId, opened: true },
                { nextSegmentIndex: current.nextSegmentIndex + 1, activeItemId: itemId },
              ] as const;
            },
          ),
        ),
      ),
      getInitializeResult: Ref.get(initializeResultRef),
      quotaStatus: Effect.gen(function* () {
        if ((yield* Ref.get(initializeResultRef))?.agentCapabilities?.quota == null)
          return undefined;
        return yield* runLoggedRequest("quota/status", {}, acp.agent.quotaStatus({}));
      }),
      setTitle: (title) =>
        Effect.gen(function* () {
          const started = yield* getStartedState;
          if (started.initializeResult.agentCapabilities?.sessionCapabilities?.title == null)
            return yield* EffectAcpErrors.AcpRequestError.methodNotFound("session/set_title");
          const payload = { sessionId: started.sessionId, title };
          return yield* runLoggedRequest(
            "session/set_title",
            payload,
            acp.agent.setSessionTitle(payload),
          );
        }),
      rewind: (cursor) =>
        Effect.gen(function* () {
          const { sessionId } = yield* getStartedState;
          if (
            initializeClientCapabilities.session?.rewind == null ||
            cursor.capabilities?.rewind == null
          )
            return yield* EffectAcpErrors.AcpRequestError.invalidParams(
              "Cursor does not support rewind",
            );
          const payload = { sessionId, cursorId: cursor.cursorId };
          return yield* runLoggedRequest(
            "session/rewind",
            payload,
            acp.agent.rewindSession(payload),
          );
        }),
      getModeState: Ref.get(modeStateRef),
      getConfigOptions: readConfigOptions,
      prompt: (payload) =>
        getStartedState.pipe(
          Effect.flatMap((started) => {
            const requestPayload = {
              sessionId: started.sessionId,
              ...payload,
            } satisfies EffectAcpSchema.PromptRequest;
            return Effect.gen(function* () {
              yield* closeActiveAssistantSegment({ queue: eventQueue, assistantSegmentRef });
              const boundariesBefore = yield* Ref.get(agentTurnBoundariesRef);
              yield* Ref.update(promptsInFlightRef, (count) => count + 1);
              const response = yield* withLazyAuthenticate(
                runLoggedRequest(
                  "session/prompt",
                  requestPayload,
                  acp.agent.prompt(requestPayload),
                ),
              ).pipe(
                Effect.catch((error) =>
                  isAcpRequestCancelledError(error)
                    ? Effect.succeed({ stopReason: "cancelled" } as const)
                    : Effect.fail(error),
                ),
                Effect.ensuring(Ref.update(promptsInFlightRef, (count) => count - 1)),
              );
              // A turn the agent began before this answer already ended the
              // prompt's reply; the reply streaming now is that turn's. A
              // steered prompt's answer leaves the reply of the one that
              // carries the turn on alone.
              if (
                (yield* Ref.get(agentTurnBoundariesRef)) === boundariesBefore &&
                (yield* Ref.get(promptsInFlightRef)) === 0
              ) {
                yield* closeActiveAssistantSegment({ queue: eventQueue, assistantSegmentRef });
              }
              return response;
            });
          }),
        ),
      promptInOrder: (key, payload, beforeQueued) =>
        Effect.gen(function* () {
          const started = yield* getStartedState;
          const requestPayload = {
            sessionId: started.sessionId,
            ...payload,
          } satisfies EffectAcpSchema.PromptRequest;
          yield* closeActiveAssistantSegment({ queue: eventQueue, assistantSegmentRef });
          const boundariesBefore = yield* Ref.get(agentTurnBoundariesRef);
          yield* Ref.update(promptsInFlightRef, (count) => count + 1);
          yield* logRequest({
            method: "session/prompt",
            payload: requestPayload,
            status: "started",
          });
          // Queued once: when the request is out, or by its answer if that
          // is read first (an answer proves the prompt was written).
          let sentQueued = false;
          const queueSent = Effect.suspend(() => {
            if (sentQueued) return Effect.void;
            sentQueued = true;
            return Queue.offer(eventQueue, { _tag: "PromptSent", key }).pipe(Effect.asVoid);
          });
          // Runs on the reader, as the response is read: nothing the agent
          // sent after it is handled before this is queued.
          const onAnswer = (answer: Exit.Exit<unknown, EffectAcpErrors.AcpError>) =>
            Effect.gen(function* () {
              // Only a reply from the agent (success or JSON-RPC error) proves
              // the prompt was written; a synthetic transport failure does not.
              if (Exit.isSuccess(answer) || isAcpRequestError(Cause.squash(answer.cause))) {
                yield* queueSent;
              }
              yield* Ref.update(promptsInFlightRef, (count) => count - 1);
              // As `prompt`: the answer ends the prompt's reply, unless a turn
              // the agent began itself, or a newer prompt, carries one on.
              if (
                (yield* Ref.get(agentTurnBoundariesRef)) === boundariesBefore &&
                (yield* Ref.get(promptsInFlightRef)) === 0
              ) {
                yield* closeActiveAssistantSegment({ queue: eventQueue, assistantSegmentRef });
              }
              const decoded: Exit.Exit<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError> =
                Exit.isSuccess(answer)
                  ? Exit.mapError(
                      decodePromptResponse(answer.value),
                      (issue) =>
                        new EffectAcpErrors.AcpProtocolParseError({
                          detail: "Invalid session/prompt response",
                          cause: issue,
                        }),
                    )
                  : isAcpRequestCancelledError(Cause.squash(answer.cause))
                    ? Exit.succeed({ stopReason: "cancelled" })
                    : Exit.failCause(answer.cause);
              const failed = Exit.isFailure(decoded) ? decoded : undefined;
              const fatal = failed === undefined ? undefined : yield* Ref.get(fatalRef);
              const settled =
                fatal === undefined
                  ? decoded
                  : Exit.fail(
                      new EffectAcpErrors.AcpRequestError({
                        code: -32000,
                        errorMessage: fatal,
                        data: { reason: "stderr" },
                      }),
                    );
              if (beforeQueued !== undefined) yield* beforeQueued;
              yield* Queue.offer(eventQueue, { _tag: "PromptAnswered", key, answer: settled });
              // The log only reads it: it never holds the reader up.
              yield* (
                Exit.isSuccess(settled)
                  ? logRequest({
                      method: "session/prompt",
                      payload: requestPayload,
                      status: "succeeded",
                      result: settled.value,
                    })
                  : logRequest({
                      method: "session/prompt",
                      payload: requestPayload,
                      status: "failed",
                      cause: settled.cause,
                    })
              ).pipe(Effect.forkIn(runtimeScope));
            });
          yield* acp.raw
            .requestInOrder("session/prompt", requestPayload, onAnswer)
            .pipe(Effect.tapError(() => Ref.update(promptsInFlightRef, (count) => count - 1)));
          yield* queueSent;
        }),
      cancel: getStartedState.pipe(
        Effect.flatMap((started) =>
          acp.agent.cancel({
            sessionId: started.sessionId,
            ...(options.cancelMeta ? { _meta: { ...options.cancelMeta } } : {}),
          }),
        ),
      ),
      setMode: (modeId) =>
        Ref.get(modeStateRef).pipe(
          Effect.flatMap((modeState) => {
            if (modeState?.currentModeId === modeId) {
              return Effect.succeed({} satisfies EffectAcpSchema.SetSessionModeResponse);
            }
            return modeConfigId.pipe(
              Effect.flatMap((configId) => setConfigOption(configId, modeId)),
              Effect.tap(() => updateCurrentModeId(modeId)),
              Effect.as({} satisfies EffectAcpSchema.SetSessionModeResponse),
            );
          }),
        ),
      setConfigOption,
      setModel: (model) =>
        Effect.all([getStartedState, currentModelConfigId]).pipe(
          Effect.flatMap(([started, currentId]) =>
            setConfigOption(currentId ?? started.modelConfigId ?? "model", model),
          ),
          Effect.asVoid,
        ),
      request: (method, payload) =>
        runLoggedRequest(method, payload, acp.raw.request(method, payload)),
      notify: acp.raw.notify,
      process: {
        pid: Number(child.pid),
        exited: processExit(Number(child.pid), child.exitCode),
      },
      hasExited: Effect.sync(() => childExited),
    } satisfies AcpSessionRuntimeShape;
  });

/**
 * Legacy agents omit `authMethods` and still expect `authenticate`; agents
 * that advertise a list are only authenticated with a method they listed.
 */
function shouldAuthenticate(
  authMethodId: string | undefined,
  advertised: ReadonlyArray<{ readonly id: string }> | null | undefined,
): authMethodId is string {
  if (!authMethodId) {
    return false;
  }
  if (advertised === undefined || advertised === null) {
    return true;
  }
  return advertised.some((method) => method.id === authMethodId);
}

function sessionConfigOptionsFromSetup(
  response:
    | {
        readonly configOptions?: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null;
      }
    | undefined,
): ReadonlyArray<EffectAcpSchema.SessionConfigOption> {
  return response?.configOptions ?? [];
}

function configOptionCurrentValueMatches(
  configOption: EffectAcpSchema.SessionConfigOption,
  value: string | boolean,
): boolean {
  const currentValue = configOption.currentValue;
  if (configOption.type === "boolean") {
    return currentValue === value;
  }
  if (typeof currentValue !== "string") {
    return false;
  }
  return currentValue.trim() === String(value).trim();
}

function cursorEntityKey(update: EffectAcpSchema.SessionUpdate) {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
    case "agent_thought_chunk":
    case "session_message_chunk":
    case "session_message":
      return update.messageId != null
        ? update.sessionUpdate.replace(/_chunk$/, "") + ":" + update.messageId
        : undefined;
    case "tool_call":
      return "tool_call:" + update.toolCallId;
    case "compaction_update":
    case "compaction_summary_chunk":
      return "compaction:" + update.compactionId;
    default:
      return undefined;
  }
}

const isPromptContentEvent = (event: AcpParsedSessionEvent): boolean =>
  event._tag === "ContentDelta" ||
  event._tag === "ReasoningDelta" ||
  event._tag === "ToolCallUpdated" ||
  event._tag === "PlanUpdated";

const handleSessionUpdate = ({
  queue,
  modeStateRef,
  toolCallsRef,
  compactionsRef,
  assistantSegmentRef,
  promptsInFlightRef,
  liveOutsidePromptRef,
  replayingHistoryRef,
  itemIdScope,
  params,
  receivedUpdate,
  configOptionsRef,
  normalizeToolCall,
  trackSilentToolCalls,
  reportRevisedToolCalls,
  cancellationNotice,
}: {
  readonly queue: Queue.Queue<AcpSessionRuntimeEvent>;
  readonly modeStateRef: Ref.Ref<AcpSessionModeState | undefined>;
  readonly toolCallsRef: Ref.Ref<Map<string, AcpToolCallState>>;
  readonly compactionsRef: Ref.Ref<Map<string, AcpCompactionState>>;
  readonly assistantSegmentRef: Ref.Ref<AcpAssistantSegmentState>;
  readonly promptsInFlightRef: Ref.Ref<number>;
  readonly liveOutsidePromptRef: Ref.Ref<boolean>;
  readonly replayingHistoryRef: Ref.Ref<boolean>;
  /** Suffix keeping item ids unique across resumes (segment numbering restarts per process). */
  readonly itemIdScope: string;
  readonly params: EffectAcpSchema.SessionNotification;
  /** The update as the agent sent it, before `normalizeSessionUpdate`. */
  readonly receivedUpdate?: EffectAcpSchema.SessionNotification["update"];
  /** Given for native controls only: the agent's own option updates land here. */
  readonly configOptionsRef?: Ref.Ref<ReadonlyArray<EffectAcpSchema.SessionConfigOption>>;
  readonly normalizeToolCall?: (
    toolCall: AcpToolCallState,
    report: AcpToolCallReport,
  ) => AcpToolCallState;
  readonly trackSilentToolCalls?: boolean;
  /**
   * Also hand the reader a tool call update that shows nothing new but
   * changes what the call would do (`toolCallSubstance`) as
   * `ToolCallRevised`, for a client with approvals open. Passing a predicate
   * skips serializing tool call substance when no approval is open for that call.
   */
  readonly reportRevisedToolCalls?: boolean | ((toolCallId: string) => boolean);
  readonly cancellationNotice?: string;
}): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (configOptionsRef && params.update.sessionUpdate === "config_option_update") {
      yield* Ref.set(configOptionsRef, params.update.configOptions);
    }
    const parsed = parseSessionUpdateEvent(params);
    if (parsed.modeId) {
      yield* Ref.update(modeStateRef, (current) =>
        current === undefined ? current : updateModeState(current, parsed.modeId!),
      );
    }
    const live = (yield* Ref.get(promptsInFlightRef)) > 0 || (yield* Ref.get(liveOutsidePromptRef));
    for (const event of parsed.events) {
      if (event._tag === "UserMessage" && (yield* Ref.get(promptsInFlightRef)) !== 1) continue;
      if (!live && isPromptContentEvent(event)) {
        // History replay after session/load (or stray output between
        // turns): the transcript already holds it, so it must not be
        // appended to the latest message again.
        continue;
      }
      if (event._tag === "ReasoningDelta") {
        // Reply text after this thought starts a new segment below it.
        yield* closeActiveAssistantSegment({
          queue,
          assistantSegmentRef,
        });
        yield* Queue.offer(queue, event);
        continue;
      }
      if (event._tag === "CompactionUpdated") {
        // Suppress historical compactions streamed during `session/load`, while
        // still delivering live mid-turn and post-load idle compactions.
        if (yield* Ref.get(replayingHistoryRef)) {
          continue;
        }
        yield* closeActiveAssistantSegment({
          queue,
          assistantSegmentRef,
        });
        const merged = yield* Ref.modify(compactionsRef, (current) => {
          const previous = current.get(event.compaction.compactionId);
          const nextCompaction = mergeCompactionState(previous, event.compaction, event.patch);
          const next = new Map(current);
          next.set(nextCompaction.compactionId, nextCompaction);
          if (next.size > 200) {
            for (const [candidateId, candidate] of next) {
              if (candidateId === nextCompaction.compactionId) {
                continue;
              }
              if (
                candidate.status === "completed" ||
                candidate.status === "failed" ||
                candidate.status === "cancelled"
              ) {
                next.delete(candidateId);
                if (next.size <= 200) {
                  break;
                }
              }
            }
          }
          return [nextCompaction, next] as const;
        });
        yield* Queue.offer(queue, {
          _tag: "CompactionUpdated",
          compaction: merged,
          rawPayload: event.rawPayload,
        });
        continue;
      }
      if (event._tag === "ToolCallUpdated") {
        yield* closeActiveAssistantSegment({
          queue,
          assistantSegmentRef,
        });
        const { previous, merged } = yield* Ref.modify(toolCallsRef, (current) => {
          const previous = current.get(event.toolCall.toolCallId);
          const mergedToolCall = mergeToolCallState(previous, event.toolCall);
          const report = (receivedUpdate ?? params.update) as AcpToolCallReport;
          const nextToolCall = normalizeToolCall?.(mergedToolCall, report) ?? mergedToolCall;
          const next = new Map(current);
          if (nextToolCall.status === "completed" || nextToolCall.status === "failed") {
            next.delete(nextToolCall.toolCallId);
          } else {
            next.set(nextToolCall.toolCallId, nextToolCall);
          }
          return [{ previous, merged: nextToolCall }, next] as const;
        });
        if (!shouldEmitToolCallUpdate(previous, merged)) {
          if (trackSilentToolCalls) {
            yield* Queue.offer(queue, { _tag: "ToolCallTracked", toolCall: merged });
          }
          const shouldReportRevised =
            typeof reportRevisedToolCalls === "function"
              ? reportRevisedToolCalls(merged.toolCallId)
              : reportRevisedToolCalls === true;
          if (shouldReportRevised && toolCallSubstance(previous) !== toolCallSubstance(merged)) {
            yield* Queue.offer(queue, { _tag: "ToolCallRevised", toolCall: merged });
          }
          continue;
        }
        yield* Queue.offer(queue, {
          _tag: "ToolCallUpdated",
          toolCall: merged,
          rawPayload: event.rawPayload,
        });
        continue;
      }
      if (event._tag === "ContentDelta") {
        if (cancellationNotice !== undefined && event.text.trim() === cancellationNotice) {
          yield* Queue.offer(queue, {
            _tag: "CancellationNotice",
            text: event.text,
            rawPayload: event.rawPayload,
          });
          continue;
        }
        if (event.text.trim().length === 0) {
          const assistantSegmentState = yield* Ref.get(assistantSegmentRef);
          if (!assistantSegmentState.activeItemId) {
            continue;
          }
        }
        const itemId = yield* ensureActiveAssistantSegment({
          queue,
          assistantSegmentRef,
          sessionId: `${params.sessionId}${itemIdScope}`,
        });
        yield* Queue.offer(queue, {
          ...event,
          itemId,
        });
        continue;
      }
      yield* Queue.offer(queue, event);
    }
  });

function updateModeState(modeState: AcpSessionModeState, nextModeId: string): AcpSessionModeState {
  const normalized = nextModeId.trim();
  if (!normalized) {
    return modeState;
  }
  return modeState.availableModes.some((mode) => mode.id === normalized)
    ? {
        ...modeState,
        currentModeId: normalized,
      }
    : modeState;
}

function shouldEmitToolCallUpdate(
  previous: AcpToolCallState | undefined,
  next: AcpToolCallState,
): boolean {
  if (next.status === "completed" || next.status === "failed") {
    return true;
  }
  // A descriptor that retypes a call (`normalizeToolCall`) changes what the
  // row is, whatever its words; the earlier type must not stay on screen.
  if (previous !== undefined && previous.itemType !== next.itemType) {
    return true;
  }
  if (!next.detail) {
    return false;
  }
  return previous === undefined || previous.title !== next.title || previous.detail !== next.detail;
}

const assistantItemId = (sessionId: string, segmentIndex: number) =>
  `assistant:${sessionId}:segment:${segmentIndex}`;

const ensureActiveAssistantSegment = ({
  queue,
  assistantSegmentRef,
  sessionId,
}: {
  readonly queue: Queue.Queue<AcpSessionRuntimeEvent>;
  readonly assistantSegmentRef: Ref.Ref<AcpAssistantSegmentState>;
  readonly sessionId: string;
}) =>
  Ref.modify<AcpAssistantSegmentState, EnsureActiveAssistantSegmentResult>(
    assistantSegmentRef,
    (current) => {
      if (current.activeItemId) {
        return [{ itemId: current.activeItemId }, current] as const;
      }
      const itemId = assistantItemId(sessionId, current.nextSegmentIndex);
      return [
        {
          itemId,
          startedEvent: {
            _tag: "AssistantItemStarted",
            itemId,
          } satisfies Extract<AcpParsedSessionEvent, { readonly _tag: "AssistantItemStarted" }>,
        },
        {
          nextSegmentIndex: current.nextSegmentIndex + 1,
          activeItemId: itemId,
        } satisfies AcpAssistantSegmentState,
      ] as const;
    },
  ).pipe(
    Effect.flatMap((result) =>
      result.startedEvent
        ? Queue.offer(queue, result.startedEvent).pipe(Effect.as(result.itemId))
        : Effect.succeed(result.itemId),
    ),
  );

const decodePromptResponse = Schema.decodeUnknownExit(EffectAcpSchema.PromptResponse);

const closeActiveAssistantSegment = ({
  queue,
  assistantSegmentRef,
}: {
  readonly queue: Queue.Queue<AcpSessionRuntimeEvent>;
  readonly assistantSegmentRef: Ref.Ref<AcpAssistantSegmentState>;
}) =>
  Ref.modify(assistantSegmentRef, (current) => {
    if (!current.activeItemId) {
      return [undefined, current] as const;
    }
    return [
      {
        _tag: "AssistantItemCompleted",
        itemId: current.activeItemId,
      } satisfies AcpParsedSessionEvent,
      {
        nextSegmentIndex: current.nextSegmentIndex,
      } satisfies AcpAssistantSegmentState,
    ] as const;
  }).pipe(Effect.flatMap((event) => (event ? Queue.offer(queue, event) : Effect.void)));
