import type {
  ModelSelection,
  OrchestrationWarmUpTurnInput,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
  ThreadParticipantId,
} from "@threadlines/contracts";

/**
 * When the composer asks the server to start a thread's stopped agent while
 * the user types (docs/early-agent-start.md). The composer fires on the
 * leading edge of typing after a short settling delay that continued typing
 * does not reset, then sends what `nextAgentWarmUp` returns.
 */

/** Leading-edge delay after the first non-empty character before a warm-up goes out. */
export const AGENT_WARM_UP_DEBOUNCE_MS = 150;

/**
 * The same warm-up again only after this long, while the user keeps typing.
 * The server stops an unused early agent 3 minutes after the last one.
 */
export const AGENT_WARM_UP_RENEW_MS = 60_000;

export interface AgentWarmUpInput {
  /** Settings -> Threads -> Start agents while you type. */
  readonly enabled: boolean;
  readonly threadId: ThreadId | null;
  /** The thread exists on the server (a new thread's draft doesn't yet). */
  readonly serverThreadExists: boolean;
  /** Draft metadata for brand-new local drafts (enables worktree fetch prefetch and standby pre-warm). */
  readonly draft?: OrchestrationWarmUpTurnInput["draft"];
  readonly hasText: boolean;
  /** A turn is running or starting: the message will steer or wait instead. */
  readonly turnActive: boolean;
  /** The room agent the message goes to; null for the thread's own agent. */
  readonly participantId: ThreadParticipantId | null;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode | undefined;
}

export interface AgentWarmUpSent {
  readonly key: string;
  readonly atMs: number;
}

const warmUpKey = (target: OrchestrationWarmUpTurnInput) =>
  [
    target.threadId,
    target.participantId ?? "",
    target.modelSelection.instanceId,
    target.modelSelection.model,
    target.runtimeMode,
    target.interactionMode ?? "",
    target.draft?.projectId ?? "",
    target.draft?.worktreeBaseBranch ?? "",
  ].join("\u0000");

/**
 * The warm-up to send now, or null: none applies, or the same one went out
 * less than `AGENT_WARM_UP_RENEW_MS` ago. A different target (agent, model,
 * access level, interaction mode, room recipient, or draft worktree base) goes
 * out at once.
 */
export function nextAgentWarmUp(
  input: AgentWarmUpInput,
  lastSent: AgentWarmUpSent | null,
  nowMs: number,
): { readonly request: OrchestrationWarmUpTurnInput; readonly sent: AgentWarmUpSent } | null {
  if (
    !input.enabled ||
    input.threadId === null ||
    (!input.serverThreadExists && input.draft === undefined) ||
    !input.hasText ||
    input.turnActive
  ) {
    return null;
  }
  const request: OrchestrationWarmUpTurnInput = {
    threadId: input.threadId,
    participantId: input.participantId,
    modelSelection: input.modelSelection,
    runtimeMode: input.runtimeMode,
    ...(input.interactionMode !== undefined ? { interactionMode: input.interactionMode } : {}),
    ...(!input.serverThreadExists && input.draft !== undefined ? { draft: input.draft } : {}),
  };
  const key = warmUpKey(request);
  if (lastSent !== null && lastSent.key === key && nowMs - lastSent.atMs < AGENT_WARM_UP_RENEW_MS) {
    return null;
  }
  return { request, sent: { key, atMs: nowMs } };
}
