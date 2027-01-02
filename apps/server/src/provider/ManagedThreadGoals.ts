import type {
  ProviderInstanceId,
  RuntimeThreadGoalSnapshot,
  ServerProviderGoalCapabilities,
  TurnId,
} from "@threadlines/contracts";

/**
 * Capabilities for Threadlines-managed goals on providers with per-call token
 * spend telemetry (OpenCode, Muse Code, Pi).
 */
export const MANAGED_GOAL_CAPABILITIES_WITH_BUDGET = {
  pause: true,
  tokenBudget: true,
  progress: "tokens",
} as const satisfies ServerProviderGoalCapabilities;

/**
 * Capabilities for Threadlines-managed goals on providers without reliable
 * per-turn token spend telemetry (Cursor, fx, and community ACP agents).
 */
export const MANAGED_GOAL_CAPABILITIES_NO_BUDGET = {
  pause: true,
  tokenBudget: false,
  progress: "tokens",
} as const satisfies ServerProviderGoalCapabilities;

export const MANAGED_GOAL_COMPLETE_MARKER = "<!-- GOAL_COMPLETE -->";
export const MANAGED_GOAL_CANCELLED_MARKER = "<!-- GOAL_CANCELLED -->";
export const MANAGED_GOAL_BLOCKED_PATTERN = /^<!--\s*GOAL_BLOCKED(?::\s*([\s\S]*?))?\s*-->$/u;

export type ManagedGoalMarker =
  | { readonly kind: "complete" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "blocked"; readonly reason: string | undefined };

/**
 * Parses a standalone goal control marker only when it appears as the final
 * non-empty line of the reply, so quoting or explaining markers inline in prose
 * never accidentally completes, blocks, or clears the goal.
 */
export function extractTrailingManagedGoalMarker(replyTail: string): ManagedGoalMarker | null {
  const lines = replyTail.trimEnd().split(/\r?\n/u);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim() ?? "";
    if (line.length === 0) {
      continue;
    }
    if (line === MANAGED_GOAL_COMPLETE_MARKER) {
      return { kind: "complete" };
    }
    if (line === MANAGED_GOAL_CANCELLED_MARKER) {
      return { kind: "cancelled" };
    }
    const blockedMatch = MANAGED_GOAL_BLOCKED_PATTERN.exec(line);
    if (blockedMatch !== null) {
      const reason = blockedMatch[1]?.trim();
      return { kind: "blocked", reason: reason && reason.length > 0 ? reason : undefined };
    }
    return null;
  }
  return null;
}

const TRAILING_GOAL_MARKER =
  /(^|\s)<!--\s*GOAL_(?:COMPLETE|CANCELLED|BLOCKED(?::(?:(?!-->)[^\n])*)?)\s*-->$/u;

/**
 * `text` without the goal marker that ends it. Markers are for Threadlines,
 * which reads them off the provider's own events; the goal bar says what they
 * mean, so a saved reply leaves them out. A marker stands apart from the words
 * before it: pass `startsApart: false` when `text` goes straight on from some.
 */
export function withoutTrailingGoalMarker(text: string, startsApart = true): string {
  const trimmed = text.trimEnd();
  const marker = trimmed.endsWith("-->") ? TRAILING_GOAL_MARKER.exec(trimmed) : null;
  if (marker === null || (marker[1] === "" && !startsApart)) {
    return text;
  }
  return trimmed.slice(0, marker.index).trimEnd();
}

const GOAL_MARKER_NAMES = ["GOAL_COMPLETE", "GOAL_CANCELLED", "GOAL_BLOCKED"] as const;

/**
 * Where a goal marker may be starting at the end of a reply still streaming in,
 * so it can wait until the reply shows whether the marker ends it.
 */
export function possibleGoalMarkerStart(text: string, startsApart = true): number | null {
  const standsApart = (index: number) =>
    index === 0 ? startsApart : /\s/u.test(text.charAt(index - 1));
  const start = text.lastIndexOf("<!--");
  if (start !== -1 && standsApart(start)) {
    const comment = text.slice(start);
    const body = comment.slice("<!--".length).trimStart();
    const unfinished =
      !body.includes("\n") &&
      !body.includes("-->") &&
      GOAL_MARKER_NAMES.some((name) => name.startsWith(body) || body.startsWith(name));
    if (unfinished || withoutTrailingGoalMarker(comment) === "") {
      return start;
    }
  }
  const opening = /<(?:!-?)?$/u.exec(text);
  return opening !== null && standsApart(opening.index) ? opening.index : null;
}

/** Maximum autonomous rounds before pausing to prevent runaway loops. */
export const MANAGED_GOAL_MAX_ROUNDS = 25;

const MANAGED_GOAL_REPLY_TAIL_MAX_CHARS = 8_192;
const MANAGED_GOAL_REPLY_TAIL_KEEP_CHARS = 4_096;

export type ManagedGoalPendingKind = "start" | "continue";

export interface ManagedGoalState {
  revision: number;
  readonly providerInstanceId: ProviderInstanceId;
  readonly supportsTokenBudget: boolean;
  /** True when hydrated from persisted state after restart (never cleared on send failure). */
  readonly wasRestored?: boolean;
  snapshot: RuntimeThreadGoalSnapshot;
  roundsSinceResume: number;
  activeSinceMs: number | null;
  /** The specific root turn whose reply is allowed to evaluate this revision. */
  boundTurnId: TurnId | null;
  /** True while a turn send is in flight before its turn ID is observed. */
  awaitingTurnStart: boolean;
  /** Next prompt kind to dispatch once the thread is idle and unblocked. */
  pendingPromptKind: ManagedGoalPendingKind | null;
  /** Every turn this goal ran: what their subagents spend counts toward it, whenever they report. */
  readonly turnIds: Set<TurnId>;
  /** Bounded tail of assistant text for the bound root turn. */
  replyTail: string;
  /** Cumulative per-call tokens reported during the bound root turn. */
  turnLastTokensSum: number;
  /** Highest context-window usage reported during the bound root turn. */
  turnPeakUsedTokens: number;
  /** Baseline context fill when the goal started, for fill-only telemetry. */
  baselineContextTokens: number | null;
}

export function bindManagedGoalToTurn(state: ManagedGoalState, turnId: TurnId): void {
  state.boundTurnId = turnId;
  state.awaitingTurnStart = false;
  state.turnIds.add(turnId);
}

export function appendManagedGoalReplyTail(current: string, delta: string): string {
  if (delta.length === 0) {
    return current;
  }
  const combined = current + delta;
  if (combined.length <= MANAGED_GOAL_REPLY_TAIL_MAX_CHARS) {
    return combined;
  }
  return combined.slice(combined.length - MANAGED_GOAL_REPLY_TAIL_KEEP_CHARS);
}

export function accumulateManagedGoalElapsedSeconds(
  state: Pick<ManagedGoalState, "snapshot" | "activeSinceMs">,
  nowMs: number,
): number {
  const base = Math.max(0, state.snapshot.timeUsedSeconds);
  if (state.activeSinceMs === null || state.snapshot.status !== "active") {
    return base;
  }
  const deltaSeconds = Math.max(0, Math.floor((nowMs - state.activeSinceMs) / 1_000));
  return base + deltaSeconds;
}

export function computeManagedGoalTurnTokens(
  state: Pick<
    ManagedGoalState,
    "turnLastTokensSum" | "turnPeakUsedTokens" | "baselineContextTokens"
  >,
): { readonly addedTokens: number; readonly nextBaselineContextTokens: number | null } {
  if (state.turnLastTokensSum > 0) {
    return {
      addedTokens: Math.floor(state.turnLastTokensSum),
      nextBaselineContextTokens: state.baselineContextTokens,
    };
  }
  if (state.turnPeakUsedTokens <= 0) {
    return {
      addedTokens: 0,
      nextBaselineContextTokens: state.baselineContextTokens,
    };
  }
  const baseline = state.baselineContextTokens;
  if (baseline === null) {
    return {
      addedTokens: Math.floor(state.turnPeakUsedTokens),
      nextBaselineContextTokens: state.turnPeakUsedTokens,
    };
  }
  const delta = Math.max(0, Math.floor(state.turnPeakUsedTokens - baseline));
  return {
    addedTokens: delta,
    nextBaselineContextTokens: Math.max(baseline, state.turnPeakUsedTokens),
  };
}

export function formatManagedGoalElapsed(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  if (whole < 60) return `${whole}s`;
  const totalMinutes = Math.floor(whole / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

export function formatManagedGoalStartPrompt(input: {
  readonly objective: string;
  readonly tokenBudget: number | null;
  readonly context?: string | undefined;
}): string {
  const lines: Array<string> = [];
  if (input.context && input.context.trim().length > 0) {
    lines.push(input.context.trim(), "");
  }
  lines.push(`Goal: ${input.objective.trim()}`);
  if (input.tokenBudget !== null) {
    lines.push(`Token budget: ${input.tokenBudget.toLocaleString("en-US")} tokens.`);
  }
  lines.push(
    "",
    "Work autonomously toward this goal without stopping to ask for confirmation unless you are blocked on a user decision, missing credential, or broken environment.",
    "At the end of your reply:",
    `- Include \`${MANAGED_GOAL_COMPLETE_MARKER}\` on its own line once the goal is fully achieved and verified.`,
    "- Include `<!-- GOAL_BLOCKED: brief reason -->` on its own line if you cannot proceed without user input or because of a broken environment or credential.",
    `- Include \`${MANAGED_GOAL_CANCELLED_MARKER}\` on its own line only if the user explicitly asks to cancel the goal.`,
    "Keep working until the goal is complete or you are blocked; if your turn ends before then, Threadlines will automatically continue the next round.",
  );
  return lines.join("\n");
}

export function formatManagedGoalContinuePrompt(input: {
  readonly objective: string;
  readonly round: number;
  readonly maxRounds: number;
  readonly tokensUsed: number;
  readonly tokenBudget: number | null;
  readonly timeUsedSeconds?: number | undefined;
  readonly context?: string | undefined;
}): string {
  const lines: Array<string> = [];
  if (input.context && input.context.trim().length > 0) {
    lines.push(input.context.trim(), "");
  }
  const details = [`round ${input.round} of ${input.maxRounds}`];
  if (input.timeUsedSeconds !== undefined && input.timeUsedSeconds >= 0) {
    details.push(`${formatManagedGoalElapsed(input.timeUsedSeconds)} elapsed`);
  }
  if (input.tokenBudget !== null) {
    details.push(
      `${Math.max(0, input.tokenBudget - input.tokensUsed).toLocaleString("en-US")} of ${input.tokenBudget.toLocaleString("en-US")} tokens remaining`,
    );
  }
  lines.push(
    `Continue working toward the active goal (${details.join(", ")}): ${input.objective.trim()}`,
    "",
    "Pick up where you left off and keep working until the goal is complete or you are blocked.",
    `When the goal is fully achieved and verified, include \`${MANAGED_GOAL_COMPLETE_MARKER}\` on its own line at the end of your reply. If blocked on user input, missing credentials, or a broken environment, include \`<!-- GOAL_BLOCKED: brief reason -->\` on its own line.`,
  );
  return lines.join("\n");
}

export type ManagedGoalTurnEvaluation =
  | { readonly kind: "clear" }
  | {
      readonly kind: "complete" | "block" | "budgetLimited" | "pause" | "continue";
      readonly snapshot: RuntimeThreadGoalSnapshot;
      readonly nextRoundsSinceResume: number;
      readonly nextBaselineContextTokens: number | null;
    };

export function evaluateManagedGoalTurn(input: {
  readonly state: ManagedGoalState;
  readonly turnState: "completed" | "failed" | "interrupted" | "cancelled";
  readonly errorMessage?: string | undefined;
  readonly usageLimit?: unknown;
  readonly nowMs: number;
  readonly nowIso: string;
}): ManagedGoalTurnEvaluation {
  const { state } = input;
  const { addedTokens, nextBaselineContextTokens } = computeManagedGoalTurnTokens(state);
  const tokensUsed = state.snapshot.tokensUsed + addedTokens;
  const timeUsedSeconds = accumulateManagedGoalElapsedSeconds(state, input.nowMs);
  const previousChecks = state.snapshot.checks ?? 0;

  if (input.turnState === "interrupted" || input.turnState === "cancelled") {
    return {
      kind: "pause",
      nextRoundsSinceResume: state.roundsSinceResume,
      nextBaselineContextTokens,
      snapshot: {
        ...state.snapshot,
        status: "paused",
        tokensUsed,
        timeUsedSeconds,
        checks: previousChecks,
        lastCheck: "Paused when stopped",
        updatedAt: input.nowIso,
      },
    };
  }

  if (input.turnState === "failed") {
    const isUsageLimited = input.usageLimit !== undefined;
    return {
      kind: "pause",
      nextRoundsSinceResume: state.roundsSinceResume,
      nextBaselineContextTokens,
      snapshot: {
        ...state.snapshot,
        status: isUsageLimited ? "usageLimited" : "paused",
        tokensUsed,
        timeUsedSeconds,
        checks: previousChecks,
        lastCheck:
          input.errorMessage?.trim() ||
          (isUsageLimited ? "Paused at usage limit" : "Paused after turn failure"),
        updatedAt: input.nowIso,
      },
    };
  }

  const checks = previousChecks + 1;
  const nextRounds = state.roundsSinceResume + 1;
  const trailingMarker = extractTrailingManagedGoalMarker(state.replyTail);

  if (trailingMarker?.kind === "cancelled") {
    return { kind: "clear" };
  }

  if (trailingMarker?.kind === "complete") {
    return {
      kind: "complete",
      nextRoundsSinceResume: nextRounds,
      nextBaselineContextTokens,
      snapshot: {
        ...state.snapshot,
        status: "complete",
        tokensUsed,
        timeUsedSeconds,
        checks,
        lastCheck: "Goal complete",
        updatedAt: input.nowIso,
      },
    };
  }

  if (trailingMarker?.kind === "blocked") {
    return {
      kind: "block",
      nextRoundsSinceResume: nextRounds,
      nextBaselineContextTokens,
      snapshot: {
        ...state.snapshot,
        status: "blocked",
        tokensUsed,
        timeUsedSeconds,
        checks,
        lastCheck: trailingMarker.reason ?? "Waiting for input",
        updatedAt: input.nowIso,
      },
    };
  }

  if (
    state.supportsTokenBudget &&
    state.snapshot.tokenBudget != null &&
    tokensUsed >= state.snapshot.tokenBudget
  ) {
    return {
      kind: "budgetLimited",
      nextRoundsSinceResume: nextRounds,
      nextBaselineContextTokens,
      snapshot: {
        ...state.snapshot,
        status: "budgetLimited",
        tokensUsed,
        timeUsedSeconds,
        checks,
        lastCheck: "Token budget reached",
        updatedAt: input.nowIso,
      },
    };
  }

  if (nextRounds >= MANAGED_GOAL_MAX_ROUNDS) {
    return {
      kind: "pause",
      nextRoundsSinceResume: nextRounds,
      nextBaselineContextTokens,
      snapshot: {
        ...state.snapshot,
        status: "paused",
        tokensUsed,
        timeUsedSeconds,
        checks,
        lastCheck: `Paused after ${MANAGED_GOAL_MAX_ROUNDS} rounds, resume to continue`,
        updatedAt: input.nowIso,
      },
    };
  }

  return {
    kind: "continue",
    nextRoundsSinceResume: nextRounds,
    nextBaselineContextTokens,
    snapshot: {
      ...state.snapshot,
      status: "active",
      tokensUsed,
      timeUsedSeconds,
      checks,
      lastCheck: `Round ${checks} complete, continuing`,
      updatedAt: input.nowIso,
    },
  };
}
