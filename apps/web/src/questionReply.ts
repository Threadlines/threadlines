/**
 * What the user answered to an agent's questions, as the chat shows it: each
 * question over its answer, with the choices they passed on.
 *
 * An answer reaches the chat one of two ways. A question asked while the agent
 * works on is answered with a message (`question-answer:<requestId>`), whose
 * text repeats the question for the agent. One the agent waits on gets its
 * answer directly, so no message holds it: the chat stands one in where it was
 * answered. Both are read against the question as it was asked, which the
 * thread's steps keep.
 */
import {
  ApprovalRequestId,
  OutsideAgentConnectionId,
  type OrchestrationQueuedFollowUp,
  type OrchestrationThreadActivity,
  type OutsideAgentRef,
  type ThreadParticipantId,
  type UserInputQuestion,
} from "@threadlines/contracts";
import { USER_INPUT_ACTIVITY_KINDS } from "@threadlines/shared/pendingRequests";
import {
  formatUserInputReply,
  readUnansweredQuestionText,
  unansweredQuestionText,
} from "@threadlines/shared/questionAnswers";
import {
  isQuestionAnswerMessageId,
  questionAnswerMessageId,
} from "@threadlines/shared/queuedFollowUps";

import type { WorkLogEntry } from "./session-logic";
import { parseUserInputQuestions } from "./sessionShellLogic";
import type { ChatMessage } from "./types";

/** What a step says about a question: that it was asked, answered, or by whom outside. */
export type WorkLogQuestion = { readonly requestId: string } & (
  | {
      readonly kind: "asked";
      readonly questions: ReadonlyArray<UserInputQuestion>;
      /** Answered with a message in the chat, not handed to the waiting agent. */
      readonly byMessage: boolean;
      readonly participantId: ThreadParticipantId | null;
    }
  | {
      readonly kind: "answered";
      readonly answers: Readonly<Record<string, unknown>>;
      /** An agent outside Threadlines gave them, whose step names it. */
      readonly fromOutside: boolean;
    }
  | { readonly kind: "answered-outside"; readonly by: OutsideAgentRef }
);

export interface QuestionReplyChoice {
  readonly label: string;
  /** The agent's advice, which it writes at the end of the label. */
  readonly recommended: boolean;
  readonly description: string | null;
  readonly picked: boolean;
}

export interface QuestionReplyItem {
  readonly id: string;
  readonly question: string;
  readonly choices: ReadonlyArray<QuestionReplyChoice>;
  /** `chat`: the message under the questions answers it (`QuestionReply.chatReply`). */
  readonly answer: "picked" | "typed" | "skipped" | "closed" | "chat";
  /** What the user typed instead of picking. */
  readonly typed: string | null;
}

export interface QuestionReply {
  readonly items: ReadonlyArray<QuestionReplyItem>;
  /** What the user wrote in the chat instead of choosing. */
  readonly chatReply: string | null;
  /** The agent stopped for the answer, so its turn goes on around the row. */
  readonly agentWaited: boolean;
  /** No message holds the answer: the row only shows it, and nothing can be done from it. */
  readonly standIn: boolean;
}

const RECOMMENDED_SUFFIX = /\s*\(recommended\)\s*$/iu;

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** By payload, which the store keeps: a step derived again names the same question. */
const questionsByPayload = new WeakMap<object, WorkLogQuestion | null>();

/** What an activity says about a question, or null. An app's own form is not one. */
export function workLogQuestion(
  activity: Pick<OrchestrationThreadActivity, "kind" | "payload" | "participantId">,
): WorkLogQuestion | null {
  if (!activity.kind.startsWith("user-input.")) return null;
  const payload = asRecord(activity.payload);
  if (payload === null) return null;
  const known = questionsByPayload.get(payload);
  if (known !== undefined) return known;
  const question = readQuestion(activity, payload);
  questionsByPayload.set(payload, question);
  return question;
}

function readQuestion(
  activity: Pick<OrchestrationThreadActivity, "kind" | "participantId">,
  payload: Record<string, unknown>,
): WorkLogQuestion | null {
  const { requestId } = payload;
  if (typeof requestId !== "string" || requestId.length === 0) return null;
  if (activity.kind === USER_INPUT_ACTIVITY_KINDS.requested) {
    const questions = payload.elicitation ? null : parseUserInputQuestions(payload);
    return questions === null
      ? null
      : {
          kind: "asked",
          requestId,
          questions,
          byMessage: payload.responseMode === "message",
          participantId: activity.participantId ?? null,
        };
  }
  if (activity.kind === USER_INPUT_ACTIVITY_KINDS.resolved) {
    const answers = asRecord(payload.answers);
    // With a reason, the question ended without the user (the turn stopped).
    return answers === null || payload.reason !== undefined || Object.keys(answers).length === 0
      ? null
      : { kind: "answered", requestId, answers, fromOutside: payload.answeredBy !== undefined };
  }
  if (activity.kind === "user-input.answered-from-outside") {
    const { connectionId, name } = payload;
    return typeof connectionId === "string" && typeof name === "string"
      ? {
          kind: "answered-outside",
          requestId,
          by: { connectionId: OutsideAgentConnectionId.make(connectionId), name },
        }
      : null;
  }
  return null;
}

/**
 * The answers in the text an agent was sent for `questions`, for a message whose
 * own record of them isn't here. Null when it reads otherwise, or when an
 * answer quotes the next question, so where it ends can't be told.
 */
function answersInText(
  questions: ReadonlyArray<UserInputQuestion>,
  text: string,
): Record<string, unknown> | null {
  const answers: Record<string, unknown> = {};
  let rest = text;
  for (const [index, question] of questions.entries()) {
    const heading = `${question.question}\n`;
    if (!rest.startsWith(heading)) return null;
    rest = rest.slice(heading.length);
    const next = questions[index + 1];
    const nextHeading = next && `\n\n${next.question}\n`;
    const end = nextHeading ? rest.indexOf(nextHeading) : rest.length;
    if (end < 0 || (nextHeading && rest.includes(nextHeading, end + 1))) return null;
    const answer = rest.slice(0, end);
    // Several picks are a list, a pick to an item (formatUserInputReply). The
    // user can type a list too, which stays as written.
    const picks =
      question.multiSelect && answer.startsWith("- ")
        ? answer
            .slice(2)
            .split("\n- ")
            .map((pick) => pick.replaceAll("\n  ", "\n"))
        : null;
    answers[question.id] =
      picks !== null && pickedLabels(question, picks) !== null ? picks : answer;
    rest = rest.slice(end + 2);
  }
  return answers;
}

/** The labels an answer picked, or null when the user wrote it themselves. */
function pickedLabels(question: UserInputQuestion, answer: unknown): ReadonlySet<string> | null {
  const labels = question.options.map((option) => option.label);
  const same = (left: string, right: string) =>
    left.replace(/\r\n?/gu, "\n").trim() === right.replace(/\r\n?/gu, "\n").trim();
  const find = (value: unknown) =>
    typeof value === "string" ? labels.find((label) => same(label, value)) : undefined;
  const values = Array.isArray(answer) ? answer : [answer];
  const picked = values.map(find);
  if (picked.length > 0 && picked.every((label) => label !== undefined)) return new Set(picked);
  // Several picks as one line, in the order they were offered.
  if (question.multiSelect && typeof answer === "string") {
    const listed = labels.filter((label) => answer.includes(label));
    if (listed.length > 1 && listed.join(", ") === answer) return new Set(listed);
  }
  return null;
}

function replyItem(
  question: UserInputQuestion,
  answer: unknown,
): { readonly item: QuestionReplyItem; readonly chatReply: string | null } {
  const picked = pickedLabels(question, answer);
  const text = (Array.isArray(answer) ? answer : [answer])
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .join(", ");
  const unanswered = picked === null ? readUnansweredQuestionText(text) : null;
  const item: QuestionReplyItem = {
    id: question.id,
    question: question.question,
    choices: question.options.map(({ label, description }) => {
      const bare = label.replace(RECOMMENDED_SUFFIX, "");
      const recommended =
        bare.length > 0 &&
        bare !== label.trimEnd() &&
        // Beside a choice of the same name, only the suffix tells them apart.
        !question.options.some((option) => option.label === bare);
      return {
        label: recommended ? bare : label,
        recommended,
        // Some agents repeat the label where a description goes.
        description: description.trim().length > 0 && description !== label ? description : null,
        picked: picked?.has(label) ?? false,
      };
    }),
    answer:
      picked !== null
        ? "picked"
        : unanswered?.reason === "skipped"
          ? "skipped"
          : unanswered?.reason === "dismissed" || text.length === 0
            ? "closed"
            : unanswered?.reason === "replied_in_chat"
              ? "chat"
              : "typed",
    typed: picked === null && unanswered === null && text.length > 0 ? text : null,
  };
  return { item, chatReply: unanswered?.reply ?? null };
}

function questionReply(
  questions: ReadonlyArray<UserInputQuestion>,
  answers: Readonly<Record<string, unknown>>,
  { agentWaited, standIn }: Pick<QuestionReply, "agentWaited" | "standIn">,
): QuestionReply {
  const read = questions.map((question) => replyItem(question, answers[question.id]));
  const items = read.map(({ item }) => item);
  return {
    // The chat reply comes last, so the questions it answers go right above it.
    items: [
      ...items.filter((item) => item.answer !== "chat"),
      ...items.filter((item) => item.answer === "chat"),
    ],
    chatReply: read.find(({ chatReply }) => chatReply !== null)?.chatReply ?? null,
    agentWaited,
    standIn,
  };
}

/** The answer to one question, in words. */
export function questionAnswerText(item: QuestionReplyItem): string {
  switch (item.answer) {
    case "picked":
      return item.choices.flatMap((choice) => (choice.picked ? [choice.label] : [])).join("\n");
    case "typed":
      return item.typed ?? "";
    case "skipped":
      return "Skipped";
    case "closed":
      return "Not answered";
    case "chat":
      return "";
  }
}

/** The whole reply as text, to copy: every question over its answer. */
export function questionReplyText(reply: QuestionReply): string {
  return [
    ...reply.items.map((item) =>
      [item.question, questionAnswerText(item)].filter((part) => part.length > 0).join("\n"),
    ),
    ...(reply.chatReply !== null ? [reply.chatReply] : []),
  ].join("\n\n");
}

/** Every text an open reply shows, in the order it is drawn; the chat reply is apart. */
export function questionReplyTexts(reply: QuestionReply): string[] {
  return reply.items.flatMap((item) => [
    item.question,
    ...item.choices.flatMap(({ label, description }) =>
      description === null ? [label] : [label, description],
    ),
    ...(item.typed !== null ? [item.typed] : []),
  ]);
}

/** Whether opening the reply shows more than its folded lines do. */
export function questionReplyOpens(reply: QuestionReply): boolean {
  return reply.items.some((item) => item.choices.length > 0 || foldsQuestion(item.question));
}

/** Longest question that shows whole: about three lines of the bubble on a phone. */
const QUESTION_UNFOLDED_MAX_LENGTH = 120;

function foldsQuestion(question: string): boolean {
  return question.length > QUESTION_UNFOLDED_MAX_LENGTH || question.includes("\n");
}

/**
 * A question as its folded line shows it. Agents often give their reasons
 * first, so a long one shows the sentence that asks.
 */
export function foldedQuestion(question: string): string {
  return foldsQuestion(question) ? askingSentence(question) : question;
}

/** The sentence of a question that asks, or all of it when none ends in a question mark. */
export function askingSentence(question: string): string {
  const asks = question.split(/(?<=[.!?])\s+|\n+/u).find((sentence) => sentence.endsWith("?"));
  return asks ?? question;
}

type AskedQuestion = Extract<WorkLogQuestion, { kind: "asked" }>;
type AnsweredQuestion = Extract<WorkLogQuestion, { kind: "answered" }>;

/** Kept by message and answer, so a row whose answer hasn't changed keeps its message. */
const repliedMessages = new WeakMap<
  ChatMessage,
  {
    readonly asked: AskedQuestion;
    readonly answered: AnsweredQuestion | undefined;
    readonly message: ChatMessage;
  }
>();
const standInMessages = new WeakMap<
  AnsweredQuestion,
  { readonly asked: AskedQuestion; readonly by: OutsideAgentRef | undefined; message: ChatMessage }
>();

/** What the user wrote in the chat instead of answering a question the agent waited on. */
function chatReplyInstead(
  asked: AskedQuestion,
  answered: AnsweredQuestion | undefined,
  text: string,
): QuestionReply {
  // The message can land before the answers it came with.
  const answers =
    answered?.answers ??
    Object.fromEntries(
      asked.questions.map(({ id }) => [id, unansweredQuestionText("replied_in_chat")]),
    );
  return {
    ...questionReply(asked.questions, answers, { agentWaited: true, standIn: false }),
    chatReply: text,
  };
}

/** The answers a message holds: as recorded when they make its text, else read from it. */
function sentAnswers(
  asked: AskedQuestion,
  answered: AnsweredQuestion | undefined,
  text: string,
): Readonly<Record<string, unknown>> | null {
  return answered !== undefined && formatUserInputReply(asked.questions, answered.answers) === text
    ? answered.answers
    : answersInText(asked.questions, text);
}

/** The reply in the text of a message sent to answer `asked`, or null when it reads otherwise. */
function sentReply(
  asked: AskedQuestion,
  answered: AnsweredQuestion | undefined,
  text: string,
): QuestionReply | null {
  const answers = asked.byMessage ? sentAnswers(asked, answered, text) : null;
  return answers === null
    ? null
    : questionReply(asked.questions, answers, { agentWaited: false, standIn: false });
}

function repliedMessage(
  message: ChatMessage,
  asked: AskedQuestion,
  answered: AnsweredQuestion | undefined,
): ChatMessage {
  const known = repliedMessages.get(message);
  if (known?.asked === asked && known.answered === answered) return known.message;
  const reply = asked.byMessage
    ? sentReply(asked, answered, message.text)
    : chatReplyInstead(asked, answered, message.text);
  const next = reply === null ? message : { ...message, questionReply: reply };
  repliedMessages.set(message, { asked, answered, message: next });
  return next;
}

/** The message that stands in for an answer the waiting agent got directly. */
function standInMessage(
  asked: AskedQuestion,
  answered: AnsweredQuestion,
  entry: Pick<WorkLogEntry, "createdAt" | "eventSequence" | "turnId">,
  by: OutsideAgentRef | undefined,
): ChatMessage | null {
  // Without a turn it would read as the message that starts the next one.
  if (!entry.turnId) return null;
  // Not the user's, and the step that says whose hasn't come.
  if (answered.fromOutside && by === undefined) return null;
  const known = standInMessages.get(answered);
  if (known?.asked === asked && known.by === by) return known.message;
  const reply = questionReply(asked.questions, answered.answers, {
    agentWaited: true,
    standIn: true,
  });
  if (reply.items.every((item) => item.answer === "closed")) return null;
  const message: ChatMessage = {
    id: questionAnswerMessageId(ApprovalRequestId.make(asked.requestId)),
    role: "user",
    text: questionReplyText(reply),
    turnId: entry.turnId,
    createdAt: entry.createdAt,
    ...(entry.eventSequence !== undefined ? { eventSequence: entry.eventSequence } : {}),
    ...(asked.participantId !== null ? { participantId: asked.participantId } : {}),
    // Another agent's answer shows under its name, as text.
    ...(by !== undefined ? { fromOutside: by } : { questionReply: reply }),
    streaming: false,
  };
  standInMessages.set(answered, { asked, by, message });
  return message;
}

type QuestionStep = Pick<WorkLogEntry, "question" | "createdAt" | "eventSequence" | "turnId">;

/** The questions the steps hold and what was answered to them. */
function questionsIn(workEntries: ReadonlyArray<Pick<QuestionStep, "question">>) {
  const askedByMessageId = new Map<string, AskedQuestion>();
  const answeredByRequestId = new Map<string, AnsweredQuestion>();
  const outsideByRequestId = new Map<string, OutsideAgentRef>();
  for (const { question } of workEntries) {
    if (question === undefined) continue;
    if (question.kind === "asked") {
      askedByMessageId.set(questionAnswerMessageId(question.requestId), question);
    } else if (question.kind === "answered") {
      answeredByRequestId.set(question.requestId, question);
    } else {
      outsideByRequestId.set(question.requestId, question.by);
    }
  }
  return { askedByMessageId, answeredByRequestId, outsideByRequestId };
}

/**
 * The thread's messages with the user's answers readable: a message that
 * answers a question carries the question's reply, and an answer no message
 * holds gets one. The same array when the steps hold no question.
 */
export function withQuestionReplies(
  messages: ChatMessage[],
  workEntries: ReadonlyArray<QuestionStep>,
): ChatMessage[] {
  const { askedByMessageId, answeredByRequestId, outsideByRequestId } = questionsIn(workEntries);
  if (askedByMessageId.size === 0) return messages;
  const messageIds = new Set<string>();
  const shown = messages.map((message) => {
    messageIds.add(message.id);
    const asked = askedByMessageId.get(message.id);
    return asked === undefined || message.fromOutside !== undefined
      ? message
      : repliedMessage(message, asked, answeredByRequestId.get(asked.requestId));
  });
  for (const entry of workEntries) {
    const answered = entry.question;
    if (answered?.kind !== "answered") continue;
    const messageId = questionAnswerMessageId(answered.requestId);
    const asked = askedByMessageId.get(messageId);
    if (asked === undefined || asked.byMessage || messageIds.has(messageId)) continue;
    const message = standInMessage(
      asked,
      answered,
      entry,
      outsideByRequestId.get(answered.requestId),
    );
    if (message === null) continue;
    messageIds.add(messageId);
    shown.push(message);
  }
  return shown;
}

type QueuedAnswer = Pick<OrchestrationQueuedFollowUp, "messageId" | "text">;

/** Kept by queued message and answer, so a step that changes neither keeps the reply. */
const queuedReplies = new WeakMap<
  QueuedAnswer,
  {
    readonly asked: AskedQuestion;
    readonly answered: AnsweredQuestion | undefined;
    readonly reply: QuestionReply | null;
  }
>();

const NO_QUEUED_REPLIES: ReadonlyMap<string, QuestionReply> = new Map();

/** The replies in the answers still waiting in the queue, by message id. */
export function queuedQuestionReplies(
  queued: ReadonlyArray<QueuedAnswer>,
  workEntries: ReadonlyArray<Pick<QuestionStep, "question">>,
): ReadonlyMap<string, QuestionReply> {
  const answers = queued.filter(({ messageId }) => isQuestionAnswerMessageId(messageId));
  if (answers.length === 0) return NO_QUEUED_REPLIES;
  const { askedByMessageId, answeredByRequestId } = questionsIn(workEntries);
  const replies = new Map<string, QuestionReply>();
  for (const followUp of answers) {
    const asked = askedByMessageId.get(followUp.messageId);
    if (asked === undefined) continue;
    const answered = answeredByRequestId.get(asked.requestId);
    const known = queuedReplies.get(followUp);
    const reply =
      known?.asked === asked && known.answered === answered
        ? known.reply
        : sentReply(asked, answered, followUp.text);
    queuedReplies.set(followUp, { asked, answered, reply });
    if (reply !== null) replies.set(followUp.messageId, reply);
  }
  return replies;
}

/** Whether both hold the same replies, so the queue has nothing to draw again. */
export function sameQueuedReplies(
  kept: ReadonlyMap<string, QuestionReply>,
  next: ReadonlyMap<string, QuestionReply>,
): boolean {
  return kept.size === next.size && [...next].every(([id, reply]) => kept.get(id) === reply);
}

const stepsWithoutQuestion = new WeakMap<WorkLogEntry, WorkLogEntry>();

/**
 * The steps, with a question's own step no longer quoting it once the reply
 * right under it does. The same array when none did.
 */
export function withoutRepeatedQuestions(
  workEntries: WorkLogEntry[],
  messages: ReadonlyArray<ChatMessage>,
): WorkLogEntry[] {
  const replied = messages.filter((message) => message.questionReply !== undefined);
  if (replied.length === 0) return workEntries;
  const repeats = (entry: WorkLogEntry) => {
    if (entry.toolTitle !== "Question" || !entry.detail) return false;
    // The step keeps the start of a long one.
    const quoted = entry.detail.replace(/(?:\.{3}|…)$/u, "");
    return replied.some(
      (message) =>
        message.turnId === entry.turnId &&
        message.questionReply?.items.some((item) => item.question.startsWith(quoted)),
    );
  };
  let changed = false;
  const entries = workEntries.map((entry) => {
    if (!repeats(entry)) return entry;
    changed = true;
    const known = stepsWithoutQuestion.get(entry);
    if (known) return known;
    const { detail: _detail, ...step } = entry;
    stepsWithoutQuestion.set(entry, step);
    return step;
  });
  return changed ? entries : workEntries;
}
