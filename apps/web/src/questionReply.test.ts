import {
  ApprovalRequestId,
  EventId,
  MessageId,
  type OrchestrationThreadActivity,
  OutsideAgentConnectionId,
  TurnId,
  type UserInputQuestion,
} from "@threadlines/contracts";
import { formatUserInputReply, unansweredQuestionText } from "@threadlines/shared/questionAnswers";
import { questionAnswerMessageId } from "@threadlines/shared/queuedFollowUps";
import { describe, expect, it } from "vite-plus/test";

import { foldedQuestion, questionReplyText, withQuestionReplies } from "./questionReply";
import { deriveWorkLogEntries } from "./session-logic";
import type { ChatMessage } from "./types";

const turnId = TurnId.make("turn-1");
const answeredAt = "2026-12-26T10:01:00.000Z";

const name: UserInputQuestion = {
  id: "name",
  header: "Name",
  question: "What should it be called?",
  options: [
    { label: "Alder (Recommended)", description: "Short." },
    { label: "Birch", description: "Birch" },
  ],
  multiSelect: false,
};
const extras: UserInputQuestion = {
  id: "extras",
  header: "Extras",
  question: "Which extras should it have?",
  options: [
    { label: "Print view", description: "" },
    { label: "Dark mode", description: "" },
    { label: "Search", description: "" },
  ],
  multiSelect: true,
};

function activity(
  kind: string,
  payload: Record<string, unknown>,
  createdAt: string,
): OrchestrationThreadActivity {
  return {
    id: EventId.make(`${kind}:${createdAt}`),
    kind,
    tone: "info",
    summary: kind,
    payload: { requestId: "request-1", ...payload },
    turnId,
    createdAt,
  };
}

const asked = (questions: ReadonlyArray<UserInputQuestion>, payload = {}) =>
  activity("user-input.requested", { questions, ...payload }, "2026-12-26T10:00:00.000Z");
const resolved = (payload: Record<string, unknown>) =>
  activity("user-input.resolved", payload, answeredAt);

function answerMessage(text: string): ChatMessage {
  return {
    id: MessageId.make(questionAnswerMessageId(ApprovalRequestId.make("request-1"))),
    role: "user",
    text,
    turnId,
    createdAt: answeredAt,
    streaming: false,
  };
}

const read = (
  messages: ChatMessage[],
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): ChatMessage[] => withQuestionReplies(messages, deriveWorkLogEntries(activities));

describe("withQuestionReplies", () => {
  it("reads the picks back out of the message that carried them to the agent", () => {
    const message = answerMessage(
      "What should it be called?\nAlder (Recommended)\n\nWhich extras should it have?\n- Print view\n- Search",
    );
    const [shown] = read([message], [asked([name, extras], { responseMode: "message" })]);

    expect(shown?.questionReply).toMatchObject({
      standIn: false,
      chatReply: null,
      items: [
        {
          question: name.question,
          answer: "picked",
          choices: [
            { label: "Alder", recommended: true, description: "Short.", picked: true },
            // Its description only repeats the label.
            { label: "Birch", recommended: false, description: null, picked: false },
          ],
        },
        {
          question: extras.question,
          answer: "picked",
          choices: [{ picked: true }, { picked: false }, { picked: true }],
        },
      ],
    });
  });

  it("tells typed, skipped and chat answers apart", () => {
    const reply = (answer: string) =>
      read(
        [answerMessage(`What should it be called?\n${answer}`)],
        [asked([name], { responseMode: "message" })],
      )[0]?.questionReply;

    expect(reply("Cedar, like\n\nthe old one")?.items[0]).toMatchObject({
      answer: "typed",
      typed: "Cedar, like\n\nthe old one",
    });
    expect(reply(unansweredQuestionText("skipped"))?.items[0]).toMatchObject({
      answer: "skipped",
      typed: null,
    });
    expect(reply(unansweredQuestionText("replied_in_chat", "Who is it for?"))).toMatchObject({
      items: [{ answer: "chat", typed: null }],
      chatReply: "Who is it for?",
    });
  });

  it("keeps each answer as given when one quotes the next question or is a typed list", () => {
    const answers = {
      extras: "- dogs\n- cats",
      name: "Later:\n\nWhich color?\nBlue, maybe",
      color: "Green",
    };
    const color = { ...name, id: "color", question: "Which color?", options: [] };
    const questions = [extras, name, color];
    const text = formatUserInputReply(questions, answers)!;
    const question = asked(questions, { responseMode: "message" });

    const [shown] = read([answerMessage(text)], [question, resolved({ answers })]);
    expect(shown?.questionReply?.items.map(({ typed }) => typed)).toEqual(Object.values(answers));
    // Nothing says where the second answer ends, so the message stays plain.
    expect(read([answerMessage(text)], [question])[0]?.questionReply).toBeUndefined();
  });

  it("tells a choice from its recommended twin", () => {
    const twins = {
      ...name,
      options: [
        { label: "Blue", description: "" },
        { label: "Blue (Recommended)", description: "" },
      ],
    };
    const [shown] = read(
      [],
      [asked([twins]), resolved({ answers: { name: "Blue (Recommended)" } })],
    );
    expect(shown?.text).toBe("What should it be called?\nBlue (Recommended)");
  });

  it("leaves a message that doesn't read as an answer to the question as it is", () => {
    const message = answerMessage("Something else entirely");
    expect(read([message], [asked([name], { responseMode: "message" })])).toEqual([message]);
  });

  it("shows the answer an agent waited for, which no message holds", () => {
    const steps = [asked([name]), resolved({ answers: { name: "Birch" } })];
    const messages = read([], steps);

    expect(messages).toMatchObject([
      {
        role: "user",
        text: "What should it be called?\nBirch",
        turnId,
        createdAt: answeredAt,
        questionReply: { standIn: true, items: [{ answer: "picked" }] },
      },
    ]);
    // The same message each time the steps are read, so its row isn't drawn again.
    expect(read([], steps)[0]).toBe(messages[0]);
  });

  it("puts the question over a chat reply instead of showing it twice", () => {
    const [shown, ...rest] = read(
      [answerMessage("Who is it for?")],
      [
        asked([name]),
        resolved({
          answers: { name: unansweredQuestionText("replied_in_chat", "Who is it for?") },
        }),
      ],
    );
    expect(rest).toEqual([]);
    expect(shown?.questionReply).toMatchObject({
      standIn: false,
      items: [{ question: name.question, answer: "chat" }],
      chatReply: "Who is it for?",
    });
  });

  it("shows no answer for a question that ended without one", () => {
    const ended = (payload: Record<string, unknown>) =>
      read([], [asked([name]), resolved(payload)]);
    expect(ended({ answers: { name: unansweredQuestionText("dismissed") } })).toEqual([]);
    expect(ended({ answers: { name: "Birch" }, reason: "turn-ended" })).toEqual([]);
    expect(ended({ answers: {} })).toEqual([]);
  });

  it("never shows another agent's answer as the user's", () => {
    const answered = resolved({
      answers: { name: "Birch" },
      answeredBy: "Scout (outside agent)",
    });
    // Its name comes in a step of its own, which can land later or be lost.
    expect(read([], [asked([name]), answered])).toEqual([]);

    const [shown] = read(
      [],
      [
        asked([name]),
        activity(
          "user-input.answered-from-outside",
          { connectionId: "connection-1", name: "Scout" },
          answeredAt,
        ),
        answered,
      ],
    );
    expect(shown?.fromOutside).toEqual({
      connectionId: OutsideAgentConnectionId.make("connection-1"),
      name: "Scout",
    });
    expect(shown?.questionReply).toBeUndefined();
  });
});

describe("foldedQuestion", () => {
  it("shows the sentence that asks when the reasons come first", () => {
    const reasons = "It only goes live after every check passes, and undoing it takes a minute. ";
    expect(foldedQuestion(`${reasons.repeat(2)}May I publish it? I can also wait.`)).toBe(
      "May I publish it?",
    );
    expect(foldedQuestion("Ready. Publish it?")).toBe("Ready. Publish it?");
  });
});

describe("questionReplyText", () => {
  it("copies every question over its answer", () => {
    const [shown] = read(
      [],
      [
        asked([name, extras]),
        resolved({ answers: { name: "Birch", extras: unansweredQuestionText("skipped") } }),
      ],
    );
    expect(questionReplyText(shown!.questionReply!)).toBe(
      "What should it be called?\nBirch\n\nWhich extras should it have?\nSkipped",
    );
  });
});
