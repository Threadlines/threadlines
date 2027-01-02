import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  ApprovalRequestId,
  EventId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ProviderItemId,
  ThreadId,
  TurnId,
} from "./baseSchemas.ts";
import {
  AgentText,
  ChatAttachment,
  ChatSkillReferenceList,
  MessageDeviceKind,
  ModelSelection,
  OrchestrationMessageRole,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ProviderApprovalDecision,
  ProviderApprovalPolicy,
  ProviderInteractionMode,
  ProviderRequestKind,
  ProviderSandboxMode,
  ProviderUserInputAnswers,
  UserInputUnanswered,
  RuntimeMode,
  ThreadBootstrapCreateThread,
} from "./orchestration.ts";
import { ProviderInstanceId, ProviderDriverKind } from "./providerInstance.ts";
import { ProviderTurnResend } from "./providerRuntime.ts";

const ProviderSessionStatus = Schema.Literals([
  "connecting",
  "ready",
  "running",
  "error",
  "closed",
]);

export const ProviderSession = Schema.Struct({
  provider: ProviderDriverKind,
  // Optional during the driver/instance migration. Once every producer
  // populates it (post-slice-4), routing flips to instance-id-only and the
  // legacy `provider` field is removed.
  providerInstanceId: Schema.optional(ProviderInstanceId),
  status: ProviderSessionStatus,
  runtimeMode: RuntimeMode,
  cwd: Schema.optional(TrimmedNonEmptyString),
  model: Schema.optional(TrimmedNonEmptyString),
  threadId: ThreadId,
  resumeCursor: Schema.optional(Schema.Unknown),
  /** Provider-owned id for the primary conversation, when the driver exposes it. */
  providerThreadId: Schema.optional(TrimmedNonEmptyString),
  activeTurnId: Schema.optional(TurnId),
  /**
   * Background tasks (commands, agents) alive in this runtime right now, when
   * the driver can tell. Same meaning as on the thread's session, but the
   * runtime's own count, so it holds even for a room agent whose thread
   * session belongs to another agent. Stopping or restarting the runtime
   * kills them.
   */
  pendingBackgroundTaskCount: Schema.optional(NonNegativeInt),
  /**
   * The runtime was started with the room tools endpoint attached. A room
   * agent whose runtime predates the room lacks it and is restarted with
   * resume at its next turn.
   */
  roomTools: Schema.optional(Schema.Boolean),
  /** The reviewer receives only the request and captured diff. */
  snapshotReviewOnly: Schema.optional(Schema.Boolean),
  /** The adapter reused an initialized process when opening this session. */
  standbyAdopted: Schema.optional(Schema.Boolean),
  /**
   * Extensions (MCP connections, plugins, or skills) changed after this
   * runtime started, and this driver reloads them by restarting the process
   * with resume before the next idle turn.
   */
  extensionsStale: Schema.optional(Schema.Boolean),
  /**
   * The model this runtime last refused to switch to. Its list of the account's
   * models can be old, so the next idle turn on that model restarts it with resume.
   */
  refusedModel: Schema.optional(TrimmedNonEmptyString),
  /**
   * A resume was asked for but the provider could not reopen that
   * conversation, so this session starts without it. The next turn carries
   * the thread's history (see ProviderCommandReactor).
   */
  resumeFailed: Schema.optional(Schema.Boolean),
  /**
   * The session reopened the conversation its resume cursor named (set by
   * ProviderService.startSession). Absent: it started without one, or the
   * reopen failed (`resumeFailed`). A moved thread's carried session counts
   * as arrived only on this.
   */
  resumed: Schema.optional(Schema.Boolean),
  /**
   * The provider warned that transcript persistence is disabled for this
   * session, so stopping the process would lose model context even though a
   * cursor exists.
   */
  sessionPersistenceDisabled: Schema.optional(Schema.Boolean),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  lastError: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderSession = typeof ProviderSession.Type;

/**
 * One entry in a {@link ThreadContextSeed} — either a verbatim conversation
 * message or a compact tool-action summary. Carried oldest-first.
 */
export const ThreadContextSeedEntry = Schema.Struct({
  kind: Schema.Literals(["message", "tool"]),
  // Present for `kind === "message"`; identifies the speaker.
  role: Schema.optional(OrchestrationMessageRole),
  // Lets isolated suggestions match a seeded reply to its published pages.
  turnId: Schema.optional(TurnId),
  // Who wrote it, when the role's own name would mislead: an outside agent's
  // user-role message is not the user's (@threadlines/shared/messageAuthor).
  author: Schema.optional(Schema.String),
  // Verbatim message text, or the tool activity's summary line. May be empty
  // on decode (the builder filters empties); kept permissive so partial seeds
  // round-trip without validation churn.
  text: Schema.String,
});
export type ThreadContextSeedEntry = typeof ThreadContextSeedEntry.Type;

/**
 * `ThreadContextSeed` — provider-agnostic conversation rehydration payload.
 *
 * Built from the orchestration transcript (not from any adapter-owned
 * `resumeCursor`) so a thread can hand off to a *different* driver mid-thread.
 * The new adapter renders this into a priming preamble when it starts a fresh
 * session without native resume.
 *
 * Fidelity is tiered: recent turns are verbatim in `entries`, older history is
 * optionally compacted into `olderSummary`, and the shared working tree is
 * referenced (not embedded) via `workspacePointer`.
 */
export const ThreadContextSeedMovedFrom = Schema.Struct({
  label: TrimmedNonEmptyString,
  sourceOs: Schema.optional(TrimmedNonEmptyString),
});
export type ThreadContextSeedMovedFrom = typeof ThreadContextSeedMovedFrom.Type;

export const ThreadContextSeed = Schema.Struct({
  version: Schema.Literal(1),
  // Driver the conversation is being handed off *from*, for orientation copy.
  fromProvider: ProviderDriverKind,
  // LLM-compacted (or truncation-marked) summary of older history elided from
  // `entries`. Absent when the full recent history fit the budget.
  olderSummary: Schema.optional(TrimmedNonEmptyString),
  // Recent verbatim entries (messages + tool summaries), oldest-first.
  entries: Schema.Array(ThreadContextSeedEntry),
  // Earlier conversation attachments available on disk to send alongside this
  // handoff turn (newest-first priority when over cap, ordered oldest-first).
  attachments: Schema.optional(
    Schema.Array(ChatAttachment).check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS)),
  ),
  // Count of earlier attachments from included messages that could not be
  // attached (missing on disk or past the turn attachment cap).
  omittedAttachmentCount: Schema.optional(NonNegativeInt),
  // Source computer and OS when this thread moved from another machine.
  movedFrom: Schema.optional(ThreadContextSeedMovedFrom),
  // True when the previous turn ran tools after the latest user message and
  // stopped before writing an assistant reply.
  interruptedTurn: Schema.optional(Schema.Boolean),
  // One-line orientation pointing the new provider at the shared working tree.
  workspacePointer: Schema.optional(TrimmedNonEmptyString),
});
export type ThreadContextSeed = typeof ThreadContextSeed.Type;

/**
 * `ProviderSessionForkFrom` — same-driver native fork request.
 *
 * Opens the new session as a provider-side fork of another thread's persisted
 * history instead of seeding a fresh session from the transcript. Requires the
 * source thread to live in the same provider instance (same provider home).
 */
export const ProviderSessionForkFrom = Schema.Struct({
  providerThreadId: TrimmedNonEmptyString,
  // Preferred exact boundary for replacing a user prompt: exclude this turn
  // and everything after it. Never sent together with `lastTurnId`.
  beforeTurnId: Schema.optional(TrimmedNonEmptyString),
  // Stable fallback boundary: copy history through this turn, inclusive.
  // Absent boundaries mean fork the full history.
  lastTurnId: Schema.optional(TrimmedNonEmptyString),
  // Persisted resume cursor of the source binding, attached by ProviderService
  // so adapters that store turn history in their cursor (ACP) can verify fork
  // boundaries even after a server restart.
  sourceResumeCursor: Schema.optional(Schema.Unknown),
});
export type ProviderSessionForkFrom = typeof ProviderSessionForkFrom.Type;

export const ProviderSessionStartInput = Schema.Struct({
  threadId: ThreadId,
  provider: Schema.optional(ProviderDriverKind),
  // See ProviderSession for the migration story.
  providerInstanceId: Schema.optional(ProviderInstanceId),
  cwd: Schema.optional(TrimmedNonEmptyString),
  modelSelection: Schema.optional(ModelSelection),
  resumeCursor: Schema.optional(Schema.Unknown),
  /** External imports and early starts require the selected native thread to
   *  resume exactly; normal recovery keeps the historical fallback-to-fresh
   *  behavior. */
  resumePolicy: Schema.optional(Schema.Literals(["fallback", "required"])),
  // Cross-driver handoff: provider-agnostic conversation rehydration used when
  // there is no native `resumeCursor` for the target driver. Adapters inject it
  // as a priming preamble on the first turn.
  contextSeed: Schema.optional(ThreadContextSeed),
  // Same-driver native fork of another thread's provider history. Mutually
  // exclusive with `resumeCursor`; callers fall back to `contextSeed` seeding
  // when the fork cannot be honored.
  forkFrom: Schema.optional(ProviderSessionForkFrom),
  /**
   * Start fresh from outside work (docs/design/assistants.md, step 3):
   * nothing the previous runtime left queued may wake this one by itself. A
   * driver whose native session outlives its runtime (OpenCode) interrupts it
   * and silences its next self-wake; one process per runtime ends it anyway.
   */
  quietResume: Schema.optional(Schema.Boolean),
  /**
   * Start locked down, for a room's side answer: read-only tools, no
   * approvals or questions, and nothing loaded from the user's or the
   * project's settings (no hooks, plugins, or MCP servers). The runtime stays
   * that way for its whole life. A driver that cannot guarantee this refuses
   * to start.
   *
   * `side-review` is an independent review: also fresh (never a fork), with
   * no project instruction files and no memory loaded automatically.
   */
  lockdown: Schema.optional(Schema.Literals(["side-answer", "side-review"])),
  /**
   * With `side-review`: folders besides `cwd` the review may read, because its
   * request names them. For a driver that limits a review to the checkout.
   */
  reviewReadRoots: Schema.optional(Schema.Array(Schema.String)),
  /**
   * Attach the room tools endpoint (`threadlines_room`). A main runtime gets
   * every room tool; a locked-down side runtime gets only the read tools its
   * kind allows.
   */
  roomTools: Schema.optional(Schema.Boolean),
  /**
   * Without `roomTools`: attach the room endpoint with `app_guide` alone, the
   * agents' guide to Threadlines, for a thread
   * whose rooms, invites and agent-started threads are all off. The session
   * doesn't count as having the room tools, so turning one of those on still
   * restarts it with them.
   */
  guideTools: Schema.optional(Schema.Boolean),
  /**
   * A thread created for a scheduled run can finish without the per-turn
   * dispatch required for a follow-up in an existing thread.
   */
  scheduledRunTools: Schema.optional(Schema.Boolean),
  /**
   * With `roomTools`: agents may change scheduled tasks ("Agents can start
   * threads" isn't off), so the main runtime's instructions point it at them.
   */
  scheduleTools: Schema.optional(Schema.Boolean),
  /**
   * Attach the page tools endpoint (`threadlines_pages`): `show_page` and
   * `preview_page`. Never for a locked-down side
   * runtime.
   */
  agentPages: Schema.optional(Schema.Boolean),
  /**
   * Turn on the provider's own page publishing (Claude Code artifacts, which
   * upload a page to claude.ai). Only with `agentPages`: the chat shows the
   * local copy of what was published. Drivers without one ignore it.
   */
  artifacts: Schema.optional(Schema.Boolean),
  /**
   * Start a new conversation in the provider's code mode (Claude Code Mode:
   * one script makes several tool calls). Only a fresh conversation reads it;
   * a resumed or forked one keeps the mode it started in, which the driver
   * records in its resume cursor. Drivers without one ignore it.
   */
  codeMode: Schema.optional(Schema.Boolean),
  /**
   * Attach `ask_user_to_run` (`threadlines_commands`).
   * Never for a locked-down side runtime.
   */
  commandRequests: Schema.optional(Schema.Boolean),
  /**
   * Attach the device tools endpoint (`threadlines_device`): `device_list`,
   * `device_open`, `device_screenshot`, `device_close`.
   * Set when "Use devices" and "Agents can use devices" are both on. Never for
   * a locked-down side runtime.
   */
  deviceTools: Schema.optional(Schema.Boolean),
  /**
   * Attach native macOS computer-use and real Chrome tools (`threadlines_computer`,
   * docs/design/native-computer-use-and-chrome.md). Set when either `enableComputerUse`
   * or `enableChromeControl` is on. Never for a locked-down side runtime.
   */
  computerTools: Schema.optional(Schema.Boolean),
  /**
   * Whether the session supports prompt suggestions. ACP negotiates native
   * updates at startup. Other providers can decide on each turn.
   */
  promptSuggestions: Schema.optional(Schema.Boolean),
  /**
   * Hint for whether the initial turn on a newly started session expects a
   * next-message suggestion. Adapters that toggle suggestions through session
   * flag settings (Claude) can boot with the matching value and avoid a
   * blocking control round-trip before the first prompt.
   */
  initialSuggestNextMessage: Schema.optional(Schema.Boolean),
  approvalPolicy: Schema.optional(ProviderApprovalPolicy),
  sandboxMode: Schema.optional(ProviderSandboxMode),
  runtimeMode: RuntimeMode,
  /** Interaction mode the upcoming turn expects, so adapters can boot directly in Plan mode. */
  interactionMode: Schema.optional(ProviderInteractionMode),
  /**
   * The project's brief, as standing instructions for this session.
   * Filled by `ProviderService` at every
   * start, recovery included, from the project as it is then; never by
   * callers. Each driver puts it where its own standing instructions go.
   * Absent: nothing to add (no brief, a fenced thread, a side runtime).
   */
  projectInstructions: Schema.optional(Schema.String),
  /**
   * What to send in its place when the session turns out to have no note
   * tools. Filled by `ProviderService` only when `projectInstructions` lists
   * notes by title, which an agent that cannot read a note can't use.
   */
  projectInstructionsWithoutNoteTools: Schema.optional(Schema.String),
});
export type ProviderSessionStartInput = typeof ProviderSessionStartInput.Type;

/**
 * The part of `input` a person typed into Threadlines' composer, kept apart
 * from the context the server put in front of it (a room catch-up, a
 * resumed or forked history, child-thread notes). `input` is always the whole
 * text, so a driver that ignores this field behaves as before. A driver that
 * can tell its provider which words are the user's own (Claude's human
 * origin, which also gates its "ultracode" keyword) sends `context` and
 * `text` apart and marks only `text` as the person's. Absent whenever an
 * agent, another thread or automation wrote the message, or the user sent it
 * as plain text.
 */
export const ProviderTypedInput = Schema.Struct({
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS)),
  /** What the server put in front of `text`. Absent: `input` is `text`. */
  context: Schema.optional(Schema.String),
});
export type ProviderTypedInput = typeof ProviderTypedInput.Type;

/**
 * Who the message that starts a turn came from, for usage analytics only
 * (never who the person is, and drivers ignore it). Retry sends the same
 * message, so it keeps that message's label, except a task's: its retry
 * counts as `automatic`. `person`: a client app sent it for its user (typed,
 * a plan they chose, their answer).
 * `room_agent`: another agent in the room asked or handed over.
 * `other_thread`: another thread's agent (a parent's request, a child's
 * report). `outside_agent`: an agent outside Threadlines. `task`: a scheduled
 * or event task's run. `automatic`: Threadlines on its own (continuing after a
 * usage limit, pull request automation).
 */
export const ProviderTurnOrigin = Schema.Literals([
  "person",
  "room_agent",
  "other_thread",
  "outside_agent",
  "task",
  "automatic",
]);
export type ProviderTurnOrigin = typeof ProviderTurnOrigin.Type;

/** Which room lane ran a turn, for usage analytics only. */
export const ProviderTurnLane = Schema.Literals(["main", "side", "side_review"]);
export type ProviderTurnLane = typeof ProviderTurnLane.Type;

/** Closed allowlist of OS platforms reported on paired-device and turn telemetry. */
export const AnalyticsDevicePlatform = Schema.Literals([
  "ios",
  "ipados",
  "android",
  "macos",
  "windows",
  "linux",
  "chromeos",
  "unknown",
]);
export type AnalyticsDevicePlatform = typeof AnalyticsDevicePlatform.Type;

/**
 * Which kind of device a person sent a message from, for usage analytics only
 * (never the device's name, and drivers ignore it).
 */
export const ProviderTurnClient = Schema.Struct({
  kind: MessageDeviceKind,
  place: Schema.optional(Schema.Literals(["here", "elsewhere"])),
  platform: Schema.optional(AnalyticsDevicePlatform),
});
export type ProviderTurnClient = typeof ProviderTurnClient.Type;

export const ProviderTurnHandoffCheckpointFailKind = Schema.Literals([
  "timeout",
  "lock",
  "permission",
  "spawn",
  "publish",
  "exit",
  "repo",
  "unsupported",
  "filesystem",
  "invariant",
  "other",
]);
export type ProviderTurnHandoffCheckpointFailKind =
  typeof ProviderTurnHandoffCheckpointFailKind.Type;

/**
 * How long the steps before the agent gets a message took, for usage analytics
 * only. `queueMs`: waiting behind the thread's earlier work. `prepareMs`: getting
 * the agent ready, its startup included when it had to start. `checkpointMs`:
 * saving the code snapshot the turn is measured against. `checkpointFailed`:
 * that snapshot was not saved, so the wait bought nothing.
 */
export const ProviderTurnHandoffSteps = Schema.Struct({
  queueMs: NonNegativeInt,
  prepareMs: NonNegativeInt,
  checkpointMs: NonNegativeInt,
  /** Work between leaving the thread queue and preparing the session. */
  beforePrepareMs: Schema.optional(NonNegativeInt),
  /** These run inside prepareMs. Building the request and staging can overlap. */
  restoreMs: Schema.optional(NonNegativeInt),
  buildRequestMs: Schema.optional(NonNegativeInt),
  stageMs: Schema.optional(NonNegativeInt),
  /** Inside checkpointMs. Only present when waiting for another capture or retrying. */
  claimWaitMs: Schema.optional(NonNegativeInt),
  fallbackMs: Schema.optional(NonNegativeInt),
  checkpointFailed: Schema.optional(Schema.Boolean),
  checkpointFailKind: Schema.optional(ProviderTurnHandoffCheckpointFailKind),
});
export type ProviderTurnHandoffSteps = typeof ProviderTurnHandoffSteps.Type;

export const ProviderSendTurnInput = Schema.Struct({
  threadId: ThreadId,
  /** Usage-checked sends may only use the account and live session prepared for this send. */
  requireSharedHistory: Schema.optional(Schema.Literal(true)),
  messageId: Schema.optional(MessageId),
  input: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS)),
  ),
  attachments: Schema.optional(
    Schema.Array(ChatAttachment).check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS)),
  ),
  /**
   * Earlier conversation attachments carried with a handoff or moved-thread
   * summary. Drivers that can defer context on typed slash commands (ACP,
   * OpenCode) withhold these whenever they withhold the context preamble;
   * `ProviderService` merges them into `attachments` for every other driver.
   */
  contextAttachments: Schema.optional(
    Schema.Array(ChatAttachment).check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS)),
  ),
  skills: Schema.optional(ChatSkillReferenceList),
  /** See ProviderTypedInput. */
  typed: Schema.optional(ProviderTypedInput),
  /** The parts of `input` the sender brought in, word for word (see MessagePastedRanges). */
  pastes: Schema.optional(Schema.Array(Schema.String)),
  /**
   * The parts of `input` (and of `typed.context`) other agents wrote, in the
   * order they stand there: a room agent's or another thread's message, what
   * agents said in a catch-up or a handed-over conversation, with the user's
   * messages between them (not `typed.text`). A driver that can say so to its provider does
   * (Claude), so nothing an agent wrote is taken for the user's request or
   * approval. Absent when no agent wrote any of it, and for a side answer,
   * which only reads.
   */
  agentTexts: Schema.optional(Schema.Array(AgentText)),
  /**
   * What the agent should know about this message besides its words: the
   * device the user sent it from (see MessageSentFrom), and which files
   * changed after its last reply. Kept out of `input` and `typed`. A driver with a way to
   * send it apart from the user's words does so, and drops it rather than
   * change how those words are handled; for every other driver the provider
   * service puts it in front of `input` first.
   */
  deviceNote: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1_000))),
  modelSelection: Schema.optional(ModelSelection),
  interactionMode: Schema.optional(ProviderInteractionMode),
  /** When the message that starts this turn reached the server; turn latency counts from here. */
  requestedAt: Schema.optional(IsoDateTime),
  /** See ProviderTurnOrigin. */
  origin: Schema.optional(ProviderTurnOrigin),
  /** See ProviderTurnLane. */
  lane: Schema.optional(ProviderTurnLane),
  /** Active agents in the room (1 for a single-agent thread), for usage analytics only. */
  roomAgentCount: Schema.optional(PositiveInt),
  /** Messages in the chat when this turn started, for usage analytics only. */
  chatMessageCount: Schema.optional(NonNegativeInt),
  /** See ProviderTurnClient. */
  clientDevice: Schema.optional(ProviderTurnClient),
  /**
   * A person is waiting for this reply and can use a suggestion afterwards.
   * Omit for unattended turns, plans and messages with a queued follow-up.
   */
  suggestNextMessage: Schema.optional(Schema.Boolean),
  /** See ProviderTurnResend. */
  resend: Schema.optional(ProviderTurnResend),
  /** See ProviderTurnHandoffSteps. */
  handoffSteps: Schema.optional(ProviderTurnHandoffSteps),
  telemetryContext: Schema.optional(
    Schema.Struct({
      kind: Schema.Literal("thread_fork"),
      // How the forked session was seeded: provider-side history fork or
      // budgeted transcript preamble.
      seedMode: Schema.optional(Schema.Literals(["provider-native", "context-seed"])),
      sourceModelSelection: Schema.optional(ModelSelection),
      includedMessageCount: NonNegativeInt,
      includedToolSummaryCount: NonNegativeInt,
      includedAttachmentCount: NonNegativeInt,
      omittedAttachmentCount: NonNegativeInt,
    }),
  ),
});
export type ProviderSendTurnInput = typeof ProviderSendTurnInput.Type;

export const ProviderSteerTurnInput = Schema.Struct({
  threadId: ThreadId,
  expectedTurnId: TurnId,
  messageId: Schema.optional(MessageId),
  input: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS)),
  ),
  attachments: Schema.optional(
    Schema.Array(ChatAttachment).check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS)),
  ),
  skills: Schema.optional(ChatSkillReferenceList),
  /** See ProviderTypedInput. */
  typed: Schema.optional(ProviderTypedInput),
  /** The parts of `input` the sender brought in, word for word (see MessagePastedRanges). */
  pastes: Schema.optional(Schema.Array(Schema.String)),
  /** See ProviderSendTurnInput.agentTexts. */
  agentTexts: Schema.optional(Schema.Array(AgentText)),
  /** See ProviderSendTurnInput.deviceNote. */
  deviceNote: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1_000))),
  /** See ProviderTurnClient. */
  clientDevice: Schema.optional(ProviderTurnClient),
  /**
   * A person steered this turn and can use a suggestion once it finishes.
   * Omit for automated steers, plans and messages with a queued follow-up.
   */
  suggestNextMessage: Schema.optional(Schema.Boolean),
  /**
   * The message was sent without Fast Mode. A Claude turn running on it leaves
   * it before the message goes in, or the steer fails: it spends usage credits.
   */
  fastModeOff: Schema.optional(Schema.Literal(true)),
});
export type ProviderSteerTurnInput = typeof ProviderSteerTurnInput.Type;

/** Where a review runs. Codex 0.166 dropped separate review threads; reviews run in the chat. */
export const ProviderReviewDelivery = Schema.Literals(["inline"]);
export type ProviderReviewDelivery = typeof ProviderReviewDelivery.Type;

export const ProviderReviewTarget = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("uncommittedChanges"),
  }),
  Schema.Struct({
    type: Schema.Literal("baseBranch"),
    branch: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    type: Schema.Literal("commit"),
    sha: TrimmedNonEmptyString,
    title: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  }),
  Schema.Struct({
    type: Schema.Literal("custom"),
    instructions: TrimmedNonEmptyString,
  }),
]);
export type ProviderReviewTarget = typeof ProviderReviewTarget.Type;

export const ProviderStartReviewInput = Schema.Struct({
  threadId: ThreadId,
  target: ProviderReviewTarget,
  delivery: Schema.optional(ProviderReviewDelivery),
  cwd: Schema.optional(TrimmedNonEmptyString),
  modelSelection: Schema.optional(ModelSelection),
  runtimeMode: Schema.optional(RuntimeMode),
  bootstrap: Schema.optional(ThreadBootstrapCreateThread),
  /**
   * Explicit opt-in from capable clients: when the selected provider does not
   * support native `review/start`, run a read-only review turn instead and
   * return `turnId: null` with `mode: "prompt"`. Omitted by older clients so
   * they never receive a null `turnId`.
   */
  allowPromptFallback: Schema.optional(Schema.Boolean),
});
export type ProviderStartReviewInput = typeof ProviderStartReviewInput.Type;

export const ProviderTurnStartResult = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
  resumeCursor: Schema.optional(Schema.Unknown),
  /**
   * The provider was sent only the person's typed text (`typed.text`), as one
   * of its own commands, without the context in front of it (`typed.context`)
   * or context the driver holds. Nothing that context carried was delivered:
   * the caller keeps every debt it paid for the next message.
   */
  contextDeferred: Schema.optional(Schema.Literal(true)),
  /**
   * The prompt that carried this message was never written to the provider:
   * its setup (the mode, the model) failed first, or the session ended
   * before it went out. Neither the message nor the context in front of it
   * was delivered; the driver keeps the context it held for the next
   * message, the caller keeps every debt it was to pay, and the turn ends
   * failed. Absent: the prompt was written (a driver returns only after it
   * was, or after its setup failed).
   */
  undelivered: Schema.optional(Schema.Literal(true)),
  /**
   * The send reopened a runtime that had gone and the provider could not
   * reopen its conversation (`resumeFailed`): the message went to a new
   * conversation without the thread's history. The caller owes that history
   * to its next message, as after any start that couldn't resume.
   */
  historyOwed: Schema.optional(Schema.Literal(true)),
});
export type ProviderTurnStartResult = typeof ProviderTurnStartResult.Type;

export const ProviderReviewExecutionMode = Schema.Literals(["native", "prompt"]);
export type ProviderReviewExecutionMode = typeof ProviderReviewExecutionMode.Type;

export const ProviderStartReviewResult = Schema.Struct({
  threadId: ThreadId,
  turnId: Schema.NullOr(TurnId),
  resumeCursor: Schema.optional(Schema.Unknown),
  reviewThreadId: TrimmedNonEmptyString,
  delivery: ProviderReviewDelivery,
  mode: Schema.optional(ProviderReviewExecutionMode),
});
export type ProviderStartReviewResult = typeof ProviderStartReviewResult.Type;

export class ProviderStartReviewError extends Schema.TaggedError<ProviderStartReviewError>()(
  "ProviderStartReviewError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const ProviderExternalThreadSource = Schema.Literals([
  "cli",
  "vscode",
  "exec",
  "appServer",
  "unknown",
]);
export type ProviderExternalThreadSource = typeof ProviderExternalThreadSource.Type;

export const ProviderExternalThreadStatus = Schema.Literals([
  "notLoaded",
  "idle",
  "active",
  "systemError",
]);
export type ProviderExternalThreadStatus = typeof ProviderExternalThreadStatus.Type;

/** One root conversation discovered in a provider instance's own storage. */
export const ProviderExternalThreadCandidate = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  providerThreadId: TrimmedNonEmptyString,
  sessionId: TrimmedNonEmptyString,
  source: ProviderExternalThreadSource,
  name: Schema.NullOr(TrimmedNonEmptyString),
  preview: Schema.String,
  cwd: TrimmedNonEmptyString,
  cliVersion: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  status: ProviderExternalThreadStatus,
  canImport: Schema.Boolean,
  unavailableReason: Schema.optional(TrimmedNonEmptyString),
  /** Present when this native session is already attached to a Threadlines thread. */
  linkedThreadId: Schema.optional(ThreadId),
});
export type ProviderExternalThreadCandidate = typeof ProviderExternalThreadCandidate.Type;

export const ProviderExternalThreadListInput = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  cwd: TrimmedNonEmptyString,
  cursor: Schema.optional(TrimmedNonEmptyString),
  searchTerm: Schema.optional(TrimmedNonEmptyString),
  limit: Schema.optional(NonNegativeInt),
});
export type ProviderExternalThreadListInput = typeof ProviderExternalThreadListInput.Type;

export const ProviderExternalThreadListResult = Schema.Struct({
  data: Schema.Array(ProviderExternalThreadCandidate),
  nextCursor: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderExternalThreadListResult = typeof ProviderExternalThreadListResult.Type;

export const ProviderExternalThreadTranscriptMessage = Schema.Struct({
  providerItemId: TrimmedNonEmptyString,
  providerTurnId: TrimmedNonEmptyString,
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String,
  createdAt: IsoDateTime,
});
export type ProviderExternalThreadTranscriptMessage =
  typeof ProviderExternalThreadTranscriptMessage.Type;

/** Server-internal compatibility/read result used to backfill an import. */
export const ProviderExternalThreadSnapshot = Schema.Struct({
  candidate: ProviderExternalThreadCandidate,
  messages: Schema.Array(ProviderExternalThreadTranscriptMessage),
  driver: Schema.optional(ProviderDriverKind),
  resumeCursor: Schema.optional(Schema.Unknown),
});
export type ProviderExternalThreadSnapshot = typeof ProviderExternalThreadSnapshot.Type;

export const ProviderExternalThreadImportInput = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  providerThreadId: TrimmedNonEmptyString,
  projectId: ProjectId,
  threadId: ThreadId,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
});
export type ProviderExternalThreadImportInput = typeof ProviderExternalThreadImportInput.Type;

export const ProviderExternalThreadImportResult = Schema.Struct({
  threadId: ThreadId,
  importedMessageCount: NonNegativeInt,
});
export type ProviderExternalThreadImportResult = typeof ProviderExternalThreadImportResult.Type;

export class ProviderExternalThreadError extends Schema.TaggedError<ProviderExternalThreadError>()(
  "ProviderExternalThreadError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const ProviderSubagentTranscriptInput = Schema.Struct({
  threadId: ThreadId,
  /** Provider-side subagent id. For Claude this is either the on-disk agent id
   *  or the spawning tool_use id; the adapter resolves both. */
  agentId: TrimmedNonEmptyString,
  limit: Schema.optional(NonNegativeInt),
  /** Zero-based entry offset for paginated transcript reads. */
  offset: Schema.optional(NonNegativeInt),
  /** Provider-owned opaque cursor for the next page. Prefer this over offset
   *  when the provider supports stable cursor pagination. */
  cursor: Schema.optional(TrimmedNonEmptyString),
  /** Read the newest `limit` entries. Takes precedence over `offset`. */
  fromEnd: Schema.optional(Schema.Boolean),
});
export type ProviderSubagentTranscriptInput = typeof ProviderSubagentTranscriptInput.Type;

/** One renderable step of a subagent's nested conversation, mapped
 *  provider-side from the raw transcript. */
export const ProviderSubagentTranscriptEntry = Schema.Struct({
  /** Stable provider item id, when available. */
  id: Schema.optional(TrimmedNonEmptyString),
  role: Schema.Literals(["user", "assistant", "system", "thinking"]),
  text: Schema.String,
  /** ISO 8601 timestamp of the transcript record, when the provider records one. */
  at: Schema.optional(TrimmedNonEmptyString),
  toolUses: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      summary: Schema.String,
      /** The agent's own one-line label for the call, when it wrote one
       *  (Claude's shell tools take a `description`). */
      description: Schema.optional(Schema.String),
    }),
  ),
  outputPreview: Schema.optional(Schema.String),
  /** The provider marked this record's tool results as errors (a failed
   *  command, a test run that exited non-zero). */
  outputIsError: Schema.optional(Schema.Boolean),
});
export type ProviderSubagentTranscriptEntry = typeof ProviderSubagentTranscriptEntry.Type;

/** Whether a user can address a spawned agent without asking its parent to
 * relay the message. `unknown` keeps older provider runtimes fail-closed. */
export const ProviderSubagentDirectInput = Schema.Literals([
  "available",
  "parentOnly",
  "unknown",
  "unsupported",
]);
export type ProviderSubagentDirectInput = typeof ProviderSubagentDirectInput.Type;

export const ProviderSubagentTranscriptResult = Schema.Struct({
  entries: Schema.Array(ProviderSubagentTranscriptEntry),
  truncated: Schema.Boolean,
  /** Provider-reported identity of the agent whose transcript this is. */
  agent: Schema.optional(
    Schema.Struct({
      id: TrimmedNonEmptyString,
      agentType: Schema.optional(TrimmedNonEmptyString),
      description: Schema.optional(TrimmedNonEmptyString),
      model: Schema.optional(TrimmedNonEmptyString),
      spawnDepth: Schema.optional(NonNegativeInt),
      directInput: Schema.optional(ProviderSubagentDirectInput),
    }),
  ),
  /** Zero-based index of the first returned entry. Optional for compatibility
   *  with older Threadlines servers. */
  offset: Schema.optional(NonNegativeInt),
  /** Total mapped entries in the provider-owned transcript at read time. */
  totalEntries: Schema.optional(NonNegativeInt),
  /** Opaque cursor for reading the page immediately before these entries. */
  nextCursor: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderSubagentTranscriptResult = typeof ProviderSubagentTranscriptResult.Type;

/** A command an agent of `threadId` (its own or a room agent) is running now,
 *  named by the tool call that started it. */
export const ProviderCommandOutputInput = Schema.Struct({
  threadId: ThreadId,
  toolCallId: TrimmedNonEmptyString,
});
export type ProviderCommandOutputInput = typeof ProviderCommandOutputInput.Type;

/**
 * What a running command has printed so far, read from the live session.
 * `pending`: a session knows the command but has nothing to read yet (Claude
 * registers a command a few seconds after it starts). `unavailable`: no live
 * session can read it (it ended, or the provider streams output instead).
 */
export const ProviderCommandOutputResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("running"),
    /** The end of the output as the provider decoded it, escape sequences
     *  included. */
    tail: Schema.String,
    /** Size of the whole output so far, in bytes. */
    totalBytes: NonNegativeInt,
  }),
  Schema.Struct({ status: Schema.Literals(["pending", "unavailable"]) }),
]);
export type ProviderCommandOutputResult = typeof ProviderCommandOutputResult.Type;

export class ProviderSubagentTranscriptError extends Schema.TaggedError<ProviderSubagentTranscriptError>()(
  "ProviderSubagentTranscriptError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/** A user message sent straight to a spawned subagent, bypassing the parent. */
export const ProviderSubagentInputRequest = Schema.Struct({
  threadId: ThreadId,
  /** Provider-side subagent id, as on ProviderSubagentTranscriptInput. */
  agentId: TrimmedNonEmptyString,
  text: TrimmedNonEmptyString,
});
export type ProviderSubagentInputRequest = typeof ProviderSubagentInputRequest.Type;

export const ProviderSubagentInputResult = Schema.Struct({
  /** The provider's id for the turn the message started, when it reports one. */
  turnId: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderSubagentInputResult = typeof ProviderSubagentInputResult.Type;

export const ProviderSubagentInputFailureReason = Schema.Literals([
  "parentOnly",
  "unsupportedProvider",
  "unavailable",
  "invalidTarget",
  "unknown",
]);
export type ProviderSubagentInputFailureReason = typeof ProviderSubagentInputFailureReason.Type;

export class ProviderSubagentInputError extends Schema.TaggedError<ProviderSubagentInputError>()(
  "ProviderSubagentInputError",
  {
    message: TrimmedNonEmptyString,
    reason: Schema.optional(ProviderSubagentInputFailureReason),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const ProviderInterruptTurnInput = Schema.Struct({
  threadId: ThreadId,
  turnId: Schema.optional(TurnId),
});
export type ProviderInterruptTurnInput = typeof ProviderInterruptTurnInput.Type;

export const ProviderRealtimeAudioChunk = Schema.Struct({
  data: Schema.String,
  sampleRate: NonNegativeInt,
  numChannels: NonNegativeInt,
  samplesPerChannel: Schema.optional(NonNegativeInt),
  itemId: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderRealtimeAudioChunk = typeof ProviderRealtimeAudioChunk.Type;

export const ProviderRealtimeOutputModality = Schema.Literals(["audio", "text"]);
export type ProviderRealtimeOutputModality = typeof ProviderRealtimeOutputModality.Type;

export const ProviderRealtimeStartInput = Schema.Struct({
  threadId: ThreadId,
  outputModality: Schema.optional(ProviderRealtimeOutputModality),
});
export type ProviderRealtimeStartInput = typeof ProviderRealtimeStartInput.Type;

export const ProviderRealtimeStopInput = Schema.Struct({
  threadId: ThreadId,
});
export type ProviderRealtimeStopInput = typeof ProviderRealtimeStopInput.Type;

export const ProviderRealtimeAppendAudioInput = Schema.Struct({
  threadId: ThreadId,
  audio: ProviderRealtimeAudioChunk,
});
export type ProviderRealtimeAppendAudioInput = typeof ProviderRealtimeAppendAudioInput.Type;

export const ProviderRealtimeListVoicesInput = Schema.Struct({
  threadId: ThreadId,
});
export type ProviderRealtimeListVoicesInput = typeof ProviderRealtimeListVoicesInput.Type;

export const ProviderRealtimeVoicesList = Schema.Struct({
  v1: Schema.Array(TrimmedNonEmptyString),
  v2: Schema.Array(TrimmedNonEmptyString),
  defaultV1: TrimmedNonEmptyString,
  defaultV2: TrimmedNonEmptyString,
});
export type ProviderRealtimeVoicesList = typeof ProviderRealtimeVoicesList.Type;

export const ProviderRealtimeListVoicesResult = Schema.Struct({
  voices: ProviderRealtimeVoicesList,
});
export type ProviderRealtimeListVoicesResult = typeof ProviderRealtimeListVoicesResult.Type;

export class ProviderRealtimeError extends Schema.TaggedError<ProviderRealtimeError>()(
  "ProviderRealtimeError",
  {
    message: TrimmedNonEmptyString,
  },
) {}

export const ProviderStopSessionInput = Schema.Struct({
  threadId: ThreadId,
});
export type ProviderStopSessionInput = typeof ProviderStopSessionInput.Type;

export const ProviderRespondToRequestInput = Schema.Struct({
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  decision: ProviderApprovalDecision,
});
export type ProviderRespondToRequestInput = typeof ProviderRespondToRequestInput.Type;

export const ProviderRespondToUserInputInput = Schema.Struct({
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  /** Every question answered; unanswered ones in words the agent reads. */
  answers: ProviderUserInputAnswers,
  /** Which questions went unanswered, and how, for a provider that records it. */
  unanswered: Schema.optional(UserInputUnanswered),
  /** The parts of a chat reply among `answers` the user brought in, word for word (see MessagePastedRanges). */
  pastes: Schema.optional(Schema.Array(Schema.String)),
  /** The agent outside Threadlines that gave the answers, when the user did not. */
  answeredBy: Schema.optional(Schema.String),
});
export type ProviderRespondToUserInputInput = typeof ProviderRespondToUserInputInput.Type;

const ProviderEventKind = Schema.Literals(["session", "notification", "request", "error"]);

export const ProviderEvent = Schema.Struct({
  id: EventId,
  kind: ProviderEventKind,
  provider: ProviderDriverKind,
  // See ProviderSession for the migration story.
  providerInstanceId: Schema.optional(ProviderInstanceId),
  threadId: ThreadId,
  createdAt: IsoDateTime,
  method: TrimmedNonEmptyString,
  message: Schema.optional(TrimmedNonEmptyString),
  turnId: Schema.optional(TurnId),
  itemId: Schema.optional(ProviderItemId),
  providerThreadId: Schema.optional(TrimmedNonEmptyString),
  requestId: Schema.optional(ApprovalRequestId),
  requestKind: Schema.optional(ProviderRequestKind),
  textDelta: Schema.optional(Schema.String),
  payload: Schema.optional(Schema.Unknown),
});
export type ProviderEvent = typeof ProviderEvent.Type;
