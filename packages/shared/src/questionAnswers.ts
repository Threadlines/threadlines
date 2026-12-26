/**
 * How the answers to an agent's questions read to the agent. The server writes
 * them; the chat reads them back to show each question over its answer.
 */
import type {
  ProviderUserInputAnswers,
  UserInputQuestion,
  UserInputUnansweredReason,
} from "@threadlines/contracts";

const SKIPPED_TEXT = "The user skipped this question.";
const DISMISSED_TEXT = "The user closed the questions without answering.";
const CHAT_REPLY_PREFIX = "The user answered in the chat instead of choosing:\n\n";
const CHAT_REPLY_ELSEWHERE_TEXT =
  "The user's chat reply, given as the answer to an earlier question, covers this one too.";

/**
 * The answer an agent gets for an unanswered question. A chat reply is the
 * answer to the first question it covers; `reply` is null for the rest, which
 * point to it.
 */
export function unansweredQuestionText(
  reason: UserInputUnansweredReason,
  reply: string | null = null,
): string {
  switch (reason) {
    case "skipped":
      return SKIPPED_TEXT;
    case "dismissed":
      return DISMISSED_TEXT;
    case "replied_in_chat":
      return reply === null ? CHAT_REPLY_ELSEWHERE_TEXT : `${CHAT_REPLY_PREFIX}${reply}`;
  }
}

/** Reads `unansweredQuestionText` back; null for an answer the user gave. */
export function readUnansweredQuestionText(
  answer: string,
): { readonly reason: UserInputUnansweredReason; readonly reply: string | null } | null {
  if (answer === SKIPPED_TEXT) return { reason: "skipped", reply: null };
  if (answer === DISMISSED_TEXT) return { reason: "dismissed", reply: null };
  if (answer === CHAT_REPLY_ELSEWHERE_TEXT) return { reason: "replied_in_chat", reply: null };
  return answer.startsWith(CHAT_REPLY_PREFIX)
    ? { reason: "replied_in_chat", reply: answer.slice(CHAT_REPLY_PREFIX.length) }
    : null;
}

/** Include each question in the reply so later answers retain their context. */
export function formatUserInputReply(
  questions: ReadonlyArray<UserInputQuestion>,
  answers: ProviderUserInputAnswers,
): string | undefined {
  const replies: string[] = [];
  for (const question of questions) {
    const answer = answers[question.id];
    const values: ReadonlyArray<unknown> =
      typeof answer === "string" ? [answer] : Array.isArray(answer) ? answer : [];
    const text = values.flatMap((value) =>
      typeof value === "string" && value.trim() ? [value.trim()] : [],
    );
    if (text.length === 0 || text.length !== values.length) {
      return undefined;
    }
    // Selections contain distinct option labels. Typed answers arrive as strings.
    if (Array.isArray(answer) && question.options.length > 0) {
      const labels = new Set(question.options.map((option) => option.label));
      if (
        (!question.multiSelect && text.length > 1) ||
        new Set(text).size !== text.length ||
        text.some((label) => !labels.has(label))
      )
        return undefined;
    }
    // Commas can belong to a label. Give each pick its own line and keep
    // continuation lines inside the same item. Preserve typed replies as written.
    const answerText =
      question.multiSelect && Array.isArray(answer)
        ? text.map((label) => `- ${label.replace(/\r\n?|\n/g, "\n  ")}`).join("\n")
        : text.join(", ");
    replies.push(`${question.question}\n${answerText}`);
  }
  return replies.length > 0 ? replies.join("\n\n") : undefined;
}
