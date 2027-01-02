/** Keep server projections, live updates and replays on the same attention facts. */
import type { ScheduledAttention, ThreadSessionSetPayload, TurnId } from "@threadlines/contracts";

/** Provider-initiated replacement turns and broken sessions must surface normally. */
export function attentionAfterSession(
  previous: ScheduledAttention | null | undefined,
  {
    session,
    turnStartedBy,
  }: Pick<typeof ThreadSessionSetPayload.Type, "session" | "turnStartedBy">,
): ScheduledAttention | undefined {
  if (!previous) return;
  if (
    session.status === "error" ||
    session.status === "interrupted" ||
    session.status === "stopped"
  ) {
    return previous.quiet && session.status !== "error" ? previous : undefined;
  }
  const named = turnStartedBy && "messageId" in turnStartedBy ? turnStartedBy : undefined;
  if (named && named.messageId !== previous.messageId) return;
  const turnId = named?.turnId ?? session.activeTurnId;
  if (turnId === null || turnId === previous.turnId) return previous;
  // Ingestion can provisionally mark a sent turn as provider-started.
  // Confirmation still requires the reactor's authoritative message binding.
  if (previous.turnId !== null) return;
  return { ...previous, turnId };
}

/** Ignore duplicate late ends and keep the prior attention only on a confirmed quiet run. */
export function attentionAfterEnd(
  previous: ScheduledAttention | null | undefined,
  end: { readonly turnId: TurnId; readonly quietFollowUp?: true | undefined },
): ScheduledAttention | undefined {
  if (!previous || previous.turnId !== end.turnId || previous.quiet) return previous ?? undefined;
  return end.quietFollowUp ? { ...previous, quiet: true } : undefined;
}
