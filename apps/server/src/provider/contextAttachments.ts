import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type ChatAttachment,
  type ProviderSendTurnInput,
} from "@threadlines/contracts";

/**
 * Merges a turn's own attachments with earlier context attachments (keeping
 * the turn's own attachments first, deduplicating by id, and capping the total
 * at PROVIDER_SEND_TURN_MAX_ATTACHMENTS with newest context attachments winning
 * when slots are tight).
 */
export function mergeTurnAttachments(
  primary: ReadonlyArray<ChatAttachment> | undefined,
  context: ReadonlyArray<ChatAttachment> | undefined,
): ReadonlyArray<ChatAttachment> | undefined {
  const own = primary ?? [];
  const carried = context ?? [];
  if (carried.length === 0) return primary;

  const seen = new Set(own.map((attachment) => attachment.id));
  const uniqueCarried = carried.filter((attachment) => {
    if (seen.has(attachment.id)) return false;
    seen.add(attachment.id);
    return true;
  });
  const remaining = Math.max(0, PROVIDER_SEND_TURN_MAX_ATTACHMENTS - own.length);
  const keptCarried = remaining === 0 ? [] : uniqueCarried.slice(-remaining);
  const merged = [...own, ...keptCarried];
  return merged.length > 0 ? merged : undefined;
}

/**
 * Collapses `contextAttachments` into `attachments` for drivers that never
 * defer context on typed slash commands (Claude, Codex, Pi, Muse).
 */
export function withMergedContextAttachments(
  input: ProviderSendTurnInput,
): Omit<ProviderSendTurnInput, "contextAttachments"> {
  const { contextAttachments, ...turn } = input;
  if (contextAttachments === undefined || contextAttachments.length === 0) {
    return turn;
  }
  const merged = mergeTurnAttachments(turn.attachments, contextAttachments);
  return {
    ...turn,
    ...(merged !== undefined ? { attachments: merged } : {}),
  };
}
