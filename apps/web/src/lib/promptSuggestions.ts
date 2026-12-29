import type {
  OrchestrationLatestTurn,
  OrchestrationThreadActivity,
  ProviderDriverKind,
  ThreadParticipantId,
  TurnId,
} from "@threadlines/contracts";
import { isChatReadAnswerMessage } from "@threadlines/shared/chatReads";

import type { ChatMessage, SessionPhase } from "../types";

export const SUGGESTION_SETTINGS = {
  claudeAgent: "claudeSuggestions",
  codex: "codexSuggestions",
  antigravity: "antigravitySuggestions",
  opencode: "opencodeSuggestions",
  pi: "piSuggestions",
  muse: "museSuggestions",
  fx: "fxSuggestions",
  acpRegistry: "acpRegistrySuggestions",
} as const;
export type SuggestionDriverKind = keyof typeof SUGGESTION_SETTINGS;

export function isSuggestionDriverKind(
  driver: string | null | undefined,
): driver is SuggestionDriverKind {
  return driver != null && Object.hasOwn(SUGGESTION_SETTINGS, driver);
}

export function suggestionSettingKey(driver: string | undefined) {
  return isSuggestionDriverKind(driver) ? SUGGESTION_SETTINGS[driver] : undefined;
}

/** An agent's guess at the next message, shown in the composer. */
export interface PromptSuggestion {
  /** The activity that carried it; a new suggestion has a new id. */
  readonly id: string;
  /** As shown and as filled in: trimmed, preserving case. */
  readonly text: string;
}

/**
 * Suggestions recorded before the projection stamped their provider. Only
 * Claude made suggestions then.
 */
const UNSTAMPED_SUGGESTION_PROVIDER = "claudeAgent";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function asTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** The kind of agent that made a suggestion. */
function promptSuggestionProvider(activity: OrchestrationThreadActivity): string {
  return asTrimmedString(asRecord(activity.payload)?.provider) ?? UNSTAMPED_SUGGESTION_PROVIDER;
}

export function deriveLatestPromptSuggestion(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  options?: {
    readonly turnId?: TurnId | null | undefined;
    /** Only suggestions this accepts; see `isFromRecipient`. */
    readonly accept?: ((activity: OrchestrationThreadActivity) => boolean) | undefined;
  },
): PromptSuggestion | null {
  for (let index = activities.length - 1; index >= 0; index -= 1) {
    const activity = activities[index];
    if (!activity || activity.kind !== "prompt-suggestion.updated") {
      continue;
    }
    if (options?.turnId !== undefined && activity.turnId !== options.turnId) {
      continue;
    }
    if (options?.accept !== undefined && !options.accept(activity)) {
      continue;
    }

    const payload = asRecord(activity.payload);
    if (payload?.suggestion === null) {
      return null;
    }
    const suggestion = asTrimmedString(payload?.suggestion);
    if (suggestion) {
      return { id: activity.id, text: suggestion };
    }
  }

  return null;
}

export type RoomSuggestionMessage = Pick<
  ChatMessage,
  | "id"
  | "role"
  | "turnId"
  | "participantId"
  | "sideTurnId"
  | "fromAgent"
  | "fromThread"
  | "fromOutside"
  | "afterMove"
  | "pullRequestWatch"
  | "trigger"
  | "requestKind"
  | "requestOutcome"
  | "notSent"
  | "streaming"
>;

function isPersonSuggestionMessage(
  message: Pick<
    RoomSuggestionMessage,
    | "id"
    | "fromAgent"
    | "fromThread"
    | "fromOutside"
    | "afterMove"
    | "pullRequestWatch"
    | "trigger"
    | "requestKind"
  >,
): boolean {
  return (
    message.fromAgent === undefined &&
    message.fromThread === undefined &&
    message.fromOutside === undefined &&
    message.pullRequestWatch !== true &&
    message.afterMove !== true &&
    !isChatReadAnswerMessage(message.id) &&
    message.trigger === undefined &&
    message.requestKind === undefined
  );
}

/**
 * In a room where another agent ran the thread's latest turn (for example,
 * answering a child-thread report or room reply), finds the addressed agent's
 * own latest completed turn so its prompt suggestion can still show while the
 * composer targets it.
 *
 * Returns null once a person's message or any newer prompt addressed to this
 * agent appeared after that turn, since its suggestion is then stale.
 */
export function resolveRoomFallbackSuggestionTurnId(input: {
  readonly messages: ReadonlyArray<RoomSuggestionMessage>;
  readonly recipientAgentId: ThreadParticipantId | null;
  readonly turnOwners: ReadonlyMap<TurnId, ThreadParticipantId | null>;
  readonly latestTurnId: TurnId;
  readonly sessionParticipantId: ThreadParticipantId | null;
}): TurnId | null {
  const { messages, recipientAgentId, turnOwners, latestTurnId, sessionParticipantId } = input;
  const latestTurnOwner = turnOwners.has(latestTurnId)
    ? (turnOwners.get(latestTurnId) ?? null)
    : sessionParticipantId;
  if (latestTurnOwner === recipientAgentId) {
    return null;
  }

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.sideTurnId !== undefined) {
      continue;
    }
    if (message.role === "assistant") {
      if (message.turnId == null) {
        continue;
      }
      if ((message.participantId ?? null) === recipientAgentId) {
        return message.streaming ? null : message.turnId;
      }
      continue;
    }
    if (message.role !== "user") {
      continue;
    }
    if (
      message.notSent === true ||
      message.requestOutcome === "cancelled" ||
      message.requestKind === "invite"
    ) {
      continue;
    }
    if (message.turnId != null) {
      if (turnOwners.get(message.turnId) === recipientAgentId) {
        continue;
      }
      if (isPersonSuggestionMessage(message)) {
        return null;
      }
      continue;
    }
    if ((message.participantId ?? null) === recipientAgentId) {
      return null;
    }
    if (isPersonSuggestionMessage(message)) {
      return null;
    }
  }

  return null;
}

export interface PromptSuggestionSelectionInput {
  /**
   * The kind of agent the next message goes to (in a room, the one the
   * composer addresses). A suggestion is its maker's guess at what you'd say
   * to it, so it shows only while the next message goes to the same kind of
   * agent: switching a thread from Claude to Codex hides Claude's.
   */
  readonly recipientDriverKind: ProviderDriverKind | undefined;
  /**
   * The user turned that kind of agent's suggestions off in Settings (Codex
   * suggestions): ones already made hide too.
   */
  readonly recipientSuggestionsOff?: boolean;
  /**
   * In a room, whether a suggestion came from the agent the next message goes
   * to. Another agent's never shows, even one of the same kind. Absent: every
   * suggestion is the thread's own agent's.
   */
  readonly isFromRecipient?: ((activity: OrchestrationThreadActivity) => boolean) | undefined;
  readonly phase: SessionPhase;
  /**
   * In a room, an agent answering on the side. It counts as work in progress
   * like a running turn.
   */
  readonly sideAnswerInProgress: boolean;
  readonly isSendBusy: boolean;
  readonly hasComposerApproval: boolean;
  readonly pendingUserInputCount: number;
  readonly showPlanFollowUpPrompt: boolean;
  /** Messages waiting above the composer: the next message is already decided. */
  readonly queuedMessageCount: number;
  readonly latestTurn: Pick<OrchestrationLatestTurn, "turnId" | "state"> | null;
  /**
   * In a room, the addressed agent's own latest completed turn when another
   * agent ran `latestTurn` without an intervening user message.
   */
  readonly fallbackTurnId?: TurnId | null | undefined;
  /**
   * The turn whose suggestion the user already acted on, by sending a
   * follow-up or by pressing Escape. Its suggestion stays hidden until a newer
   * turn completes, so it does not flash back over the composer during the
   * connecting / awaiting response window where the composer is empty but the
   * new turn has not registered yet.
   */
  readonly dismissedTurnId: TurnId | null;
  /**
   * Additional turns dismissed in this session, so dismissing a second room
   * agent's suggestion does not bring back an earlier agent's dismissed one.
   */
  readonly dismissedTurnIds?: ReadonlySet<TurnId> | undefined;
  readonly activities: ReadonlyArray<OrchestrationThreadActivity>;
}

/**
 * Decide which prompt suggestion (if any) the composer offers. What is typed
 * decides how it shows; see `resolvePromptSuggestionView`. Kept as a pure
 * function so the gating can be unit tested without rendering the composer.
 */
export function promptSuggestionTarget(input: PromptSuggestionSelectionInput): TurnId | null {
  if (input.recipientDriverKind === undefined || input.recipientSuggestionsOff === true) {
    return null;
  }
  if (
    input.phase === "running" ||
    input.sideAnswerInProgress ||
    input.isSendBusy ||
    input.hasComposerApproval ||
    input.pendingUserInputCount > 0 ||
    input.queuedMessageCount > 0
  ) {
    return null;
  }
  if (input.showPlanFollowUpPrompt) {
    return null;
  }

  const latestTurn = input.latestTurn;
  if (!latestTurn || latestTurn.state === "running") {
    return null;
  }
  const usingFallback = input.fallbackTurnId != null && input.fallbackTurnId !== latestTurn.turnId;
  if (!usingFallback && latestTurn.state !== "completed") {
    return null;
  }
  const targetTurnId = usingFallback ? input.fallbackTurnId : latestTurn.turnId;
  if (
    (input.dismissedTurnId !== null && targetTurnId === input.dismissedTurnId) ||
    input.dismissedTurnIds?.has(targetTurnId) === true
  ) {
    return null;
  }

  return targetTurnId;
}

export function selectPromptSuggestion(
  input: PromptSuggestionSelectionInput,
): PromptSuggestion | null {
  const targetTurnId = promptSuggestionTarget(input);
  if (targetTurnId === null) return null;
  const recipientDriverKind = input.recipientDriverKind;
  const isFromRecipient = input.isFromRecipient;
  return deriveLatestPromptSuggestion(input.activities, {
    turnId: targetTurnId,
    accept: (activity) =>
      promptSuggestionProvider(activity) === recipientDriverKind &&
      (isFromRecipient === undefined || isFromRecipient(activity)),
  });
}

/**
 * How a suggestion shows for what is typed:
 * - `placeholder`: the box is empty; the suggestion takes the hint's place.
 * - `completion`: the typed text starts the suggestion (ignoring case), so
 *   the rest stays in gray after the cursor and Tab finishes it.
 * Null hides it. Only one plain line with the cursor at its end completes:
 * the editor draws "@" and "$" tokens as chips and a leading "/" as a
 * command, which the gray rest could not line up with.
 */
export type PromptSuggestionView =
  | { readonly kind: "placeholder" }
  | { readonly kind: "completion"; readonly remainder: string };

export function resolvePromptSuggestionView(input: {
  readonly prompt: string;
  /** Where the cursor sits in `prompt`. */
  readonly cursor: number;
  readonly suggestion: string;
}): PromptSuggestionView | null {
  const { prompt, suggestion } = input;
  if (prompt.length === 0) {
    return { kind: "placeholder" };
  }
  if (input.cursor !== prompt.length || prompt.length >= suggestion.length) {
    return null;
  }
  if (/[\n@$]/.test(prompt) || prompt.startsWith("/")) {
    return null;
  }
  if (suggestion.slice(0, prompt.length).toLowerCase() !== prompt.toLowerCase()) {
    return null;
  }
  return { kind: "completion", remainder: suggestion.slice(prompt.length) };
}

/**
 * A suggestion's sheen: one sweep as it arrives, a few reminders after in case
 * the user looked away, then never again.
 */
export const PROMPT_SUGGESTION_SWEEP = {
  /** One sweep's CSS from start to finish, the Tab key's glow included. */
  durationMs: 1_700,
  /** From the start of one sweep to the start of the next. */
  everyMs: 7_000,
  times: 4,
} as const;

/**
 * Runs the sweeps for a suggestion that just arrived. `onSweepingChange` hears
 * when each one starts and when it has finished, so the composer animates only
 * during a sweep and holds still between them. Returns a stop for a suggestion
 * that goes away early.
 */
export function startPromptSuggestionSweeps(
  onSweepingChange: (sweeping: boolean) => void,
): () => void {
  const { durationMs, everyMs, times } = PROMPT_SUGGESTION_SWEEP;
  let remaining = times;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const sweep = () => {
    remaining -= 1;
    onSweepingChange(true);
    timer = setTimeout(() => {
      onSweepingChange(false);
      timer = remaining > 0 ? setTimeout(sweep, everyMs - durationMs) : undefined;
    }, durationMs);
  };
  sweep();
  return () => clearTimeout(timer);
}
