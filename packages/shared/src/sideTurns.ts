/**
 * A thread's live side answers: room agents answering read-only while another
 * agent holds the thread. A thread runs up to
 * MAX_LIVE_SIDE_TURNS at once, one per agent, oldest first.
 *
 * The thread carries them as `sideTurns`, and as `sideTurn` (the first) for
 * clients older than the list. Everything reads them through `liveSideTurns`,
 * which also understands an older server's lone `sideTurn`, and writes them
 * through `withSideTurns`, so the two fields never disagree.
 */
import {
  isProviderAvailable,
  MAX_LIVE_SIDE_TURNS,
  type ServerProvider,
  type OrchestrationSideTurn,
  type OrchestrationThreadActivity,
  type RoomAgentRequestId,
  type SideTurnId,
  type ThreadParticipantId,
} from "@threadlines/contracts";

/** One line of Markdown as plain words. */
export const plainMarkdownLine = (line: string) =>
  line
    // Each class leaves out its own opening bracket, so a long line full of
    // them is read once, not again from every bracket.
    .replace(/!?\[([^[\]]+)\]\((?:[^()]|\([^()]*\))+\)/g, "$1")
    .replace(/^(?:#+|[-+*>]|\d+\.)\s+|[*~`]|(?<!\w)_+|(?<!_)_+(?!\w)/g, "")
    .trim();

/** Longer than any row shows, so a one-paragraph answer isn't kept twice. */
const HEADLINE_MAX = 300;

/**
 * What an answer says first, as one line of plain words. A heading on its own
 * ("Findings") says little, so the line right under it comes along. A table or
 * code has no such line, and the next one can belong to another section ("The
 * rest is fine"), so a heading over either stands alone. Empty when there are
 * no words.
 */
export function answerHeadline(text: string): string {
  let heading = "";
  let words = "";
  let inCode = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const fence = /^(?:```|~~~)/.test(line);
    if (fence) inCode = !inCode;
    if (fence || inCode || line.startsWith("|")) {
      if (heading) break;
      continue;
    }
    const plain = plainMarkdownLine(line);
    if (!/[\p{L}\d]/u.test(plain)) continue;
    if (/^#+\s/.test(line)) {
      heading ||= plain;
      continue;
    }
    words = plain;
    break;
  }
  const headline = [heading, words].filter(Boolean).join(/[.:!?]$/.test(heading) ? " " : ": ");
  const characters = Array.from(headline);
  return characters.length > HEADLINE_MAX
    ? `${characters.slice(0, HEADLINE_MAX).join("").trimEnd()}…`
    : headline;
}

// Antigravity can report end_turn after a denial and mark the rest of the
// batch failed without output. Only describe the failure that has evidence. A
// denial ends the review, so it is the reason even when another read of its
// batch settled after it.
export function reviewToolFailure(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  sideTurnId: SideTurnId,
): string | undefined {
  let lastFailure: string | undefined;
  let recovered = false;
  for (let i = activities.length - 1; i >= 0; i--) {
    const activity = activities[i]!;
    if (activity.sideTurnId !== sideTurnId || activity.kind !== "tool.completed") continue;
    const payload = activity.payload as {
      status?: unknown;
      detail?: unknown;
      data?: { kind?: unknown; rawOutput?: unknown; rawInput?: { Path?: unknown } };
    } | null;
    if (payload?.status !== "failed") {
      recovered = true;
      continue;
    }
    const output = payload.data?.rawOutput;
    if (typeof output !== "string" || !output.trim()) continue;
    const denied = /^permission check failed for /i.test(output);
    if (!denied && (recovered || lastFailure !== undefined)) continue;
    if (payload.data?.kind !== "read") {
      if (denied) return "The review blocked a tool that requires permission.";
      continue;
    }
    // Keep tool output and absolute paths out of the room and the caller's prompt.
    const path = payload.data.rawInput?.Path ?? payload.detail;
    const file =
      typeof path === "string" && !path.endsWith("...")
        ? path.split(/[\\/]/).slice(-2).join("/")
        : "";
    const name =
      /^[\w.@()+ -]+(?:\/[\w.@()+ -]+)?$/.test(file) && file.length <= 100 ? file : "the file";
    if (denied) return `The reviewer was denied access to ${name}.`;
    lastFailure = /file does not exist|no such file or directory|file not found|\bENOENT\b/i.test(
      output,
    )
      ? `The reviewer couldn't find ${name}.`
      : `The reviewer couldn't read ${name}.`;
  }
  return lastFailure;
}

/** What a configured reviewer can read. Only the built-in side-answer
 * drivers can review without an explicit capability from this computer. */
export function roomReviewAccess(
  provider: ServerProvider | undefined,
): ServerProvider["roomReviewAccess"] {
  if (
    !provider?.enabled ||
    !isProviderAvailable(provider) ||
    provider.status === "error" ||
    provider.status === "disabled" ||
    provider.auth.capabilities?.chat?.status === "unavailable"
  ) {
    return undefined;
  }
  const native = provider.driver === "codex" || provider.driver === "claudeAgent";
  // Existing sessions can still work while a probe is pending. Starting the
  // isolated runtime checks access just as it does for an agent's review.
  if (
    native &&
    provider.auth.status === "unknown" &&
    (provider.statusReason === "provider_probe_pending" ||
      provider.statusReason === "provider_probe_timeout")
  ) {
    return "checkout";
  }
  if (!provider.installed || provider.auth.status !== "authenticated") return undefined;
  return native ? "checkout" : provider.roomReviewAccess;
}

export interface SideTurnFields {
  readonly sideTurns?: ReadonlyArray<OrchestrationSideTurn> | undefined;
  readonly sideTurn?: OrchestrationSideTurn | null | undefined;
}

const NONE: ReadonlyArray<OrchestrationSideTurn> = [];

/** The live side answers, oldest first. */
export function liveSideTurns(thread: SideTurnFields): ReadonlyArray<OrchestrationSideTurn> {
  if (thread.sideTurns !== undefined) return thread.sideTurns;
  return thread.sideTurn ? [thread.sideTurn] : NONE;
}

/** The live side answer with this id, if it is still live. */
export const liveSideTurn = (
  thread: SideTurnFields,
  sideTurnId: SideTurnId,
): OrchestrationSideTurn | undefined =>
  liveSideTurns(thread).find((sideTurn) => sideTurn.sideTurnId === sideTurnId);

/** The live side answer for a room request, if it is still live. */
export const liveSideTurnForRequest = (
  thread: SideTurnFields,
  requestId: RoomAgentRequestId,
): OrchestrationSideTurn | undefined =>
  liveSideTurns(thread).find((sideTurn) => sideTurn.requestId === requestId);

/** Whether an agent (null: the thread's own) is answering on the side. */
export const isAnsweringOnTheSide = (
  thread: SideTurnFields,
  participantId: ThreadParticipantId | null,
): boolean => liveSideTurns(thread).some((sideTurn) => sideTurn.participantId === participantId);

/** A user review has its own read-only session and never shares a conversation
 * with the agent. The agent can keep working while that review runs. */
export function sideAnswerBlocksTurn(
  thread: SideTurnFields,
  participantId: ThreadParticipantId | null,
): boolean {
  return liveSideTurns(thread).some(
    (turn) =>
      turn.participantId === participantId &&
      (turn.kind !== "review" || turn.askedBy !== undefined || turn.requestId !== undefined),
  );
}

/** Whether any side answer is live. */
export const hasLiveSideTurn = (thread: SideTurnFields): boolean =>
  liveSideTurns(thread).length > 0;

/** Both fields for a new list: what a projection writes. */
export const withSideTurns = (
  sideTurns: ReadonlyArray<OrchestrationSideTurn>,
): {
  readonly sideTurns: ReadonlyArray<OrchestrationSideTurn>;
  readonly sideTurn: OrchestrationSideTurn | null;
} => ({ sideTurns, sideTurn: sideTurns[0] ?? null });

/**
 * Both fields for a thread read back from storage: none at all when nothing
 * is live, so a quiet thread's shell carries neither.
 */
export const liveSideTurnFields = (
  sideTurns: ReadonlyArray<OrchestrationSideTurn> | null | undefined,
): ReturnType<typeof withSideTurns> | Record<string, never> =>
  sideTurns !== null && sideTurns !== undefined && sideTurns.length > 0
    ? withSideTurns(sideTurns)
    : {};

/**
 * Why another side answer by this agent can't start now, or null. The decider,
 * the room tools and the composer all ask this, so they refuse alike.
 */
export function sideTurnStartRefusal(
  thread: SideTurnFields,
  participantId: ThreadParticipantId | null,
): string | null {
  if (isAnsweringOnTheSide(thread, participantId)) {
    return "That agent is already answering on the side. Wait for it to finish.";
  }
  if (liveSideTurns(thread).length >= MAX_LIVE_SIDE_TURNS) {
    return `${MAX_LIVE_SIDE_TURNS} agents are already answering on the side. Wait for one to finish.`;
  }
  return null;
}
