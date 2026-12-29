/**
 * Versioned resume cursor for `@cursor/sdk` sessions.
 *
 * Legacy `cursor-agent acp` sessions stored `{ sessionId: "<uuid>", turns: [...] }`
 * with no `kind` marker. Rejecting any cursor whose `kind !== "cursor-sdk"`
 * prevents `@cursor/sdk` from ever attempting to resume an incompatible ACP
 * session ID and triggers Threadlines' automatic `resumeFailed -> historyOwed`
 * transcript recap handoff instead.
 *
 * @module provider/cursorSdk/CursorSdkCursor
 */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const CURSOR_SDK_RESUME_CURSOR_KIND = "cursor-sdk" as const;
export const CURSOR_SDK_RESUME_CURSOR_VERSION = 1 as const;

export const CursorSdkTurnRunEntry = Schema.Struct({
  /** Threadlines orchestration turn id (or user message id when available). */
  turnId: Schema.String,
  /**
   * SDK run id in `JsonlLocalAgentStore`, used to locate `startCheckpointRef` on rollback. Empty
   * when the turn was stopped before Grok took the message in, so its conversation has no trace of it.
   */
  runId: Schema.String,
  userMessageId: Schema.optional(Schema.String),
});
export type CursorSdkTurnRunEntry = typeof CursorSdkTurnRunEntry.Type;

export const CursorSdkResumeCursor = Schema.Struct({
  kind: Schema.Literal(CURSOR_SDK_RESUME_CURSOR_KIND),
  version: Schema.Literal(CURSOR_SDK_RESUME_CURSOR_VERSION),
  agentId: Schema.String,
  stateRoot: Schema.String,
  turns: Schema.optional(Schema.Array(CursorSdkTurnRunEntry)),
  /** Fingerprint of the project's Smart Auto rules this chat last mentioned. */
  autoRules: Schema.optional(Schema.String),
});
export type CursorSdkResumeCursor = typeof CursorSdkResumeCursor.Type;

const decodeCursorSdkResumeCursor = Schema.decodeUnknownOption(CursorSdkResumeCursor);

/** Parse a persisted resume cursor if and only if it belongs to `@cursor/sdk`. */
export function parseCursorSdkResumeCursor(raw: unknown): CursorSdkResumeCursor | undefined {
  const decoded = Option.getOrUndefined(decodeCursorSdkResumeCursor(raw));
  if (!decoded) return undefined;
  const agentId = decoded.agentId.trim();
  const stateRoot = decoded.stateRoot.trim();
  if (agentId.length === 0 || stateRoot.length === 0) return undefined;
  return {
    ...decoded,
    agentId,
    stateRoot,
  };
}

/** True when a non-null persisted cursor exists but is not an SDK cursor (e.g. legacy ACP). */
export function isLegacyNonSdkResumeCursor(raw: unknown): boolean {
  return raw !== undefined && raw !== null && parseCursorSdkResumeCursor(raw) === undefined;
}

export function makeCursorSdkResumeCursor(input: {
  readonly agentId: string;
  readonly stateRoot: string;
  readonly turns?: ReadonlyArray<CursorSdkTurnRunEntry>;
  readonly autoRules?: string | undefined;
}): CursorSdkResumeCursor {
  return {
    kind: CURSOR_SDK_RESUME_CURSOR_KIND,
    version: CURSOR_SDK_RESUME_CURSOR_VERSION,
    agentId: input.agentId,
    stateRoot: input.stateRoot,
    ...(input.turns && input.turns.length > 0 ? { turns: [...input.turns] } : {}),
    ...(input.autoRules !== undefined ? { autoRules: input.autoRules } : {}),
  };
}
