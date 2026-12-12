import { describe, expect, it } from "vite-plus/test";

import {
  buildPendingUserInputResponse,
  chatReplyResponse,
  countAnsweredPendingUserInputQuestions,
  derivePendingUserInputProgress,
  findFirstUnansweredPendingUserInputQuestionIndex,
  type PendingUserInputDraftAnswer,
  resolvePendingUserInputAnswer,
  setPendingUserInputCustomAnswer,
  SKIPPED_PENDING_USER_INPUT_DRAFT,
  togglePendingUserInputOptionSelection,
} from "./pendingUserInput";

const singleSelectQuestion = {
  id: "scope",
  header: "Scope",
  question: "What should the plan target first?",
  options: [
    {
      label: "Orchestration-first",
      description: "Focus on orchestration first",
    },
  ],
  multiSelect: false,
} as const;

const multiSelectQuestion = {
  id: "areas",
  header: "Areas",
  question: "Which areas should this change cover?",
  options: [
    {
      label: "Server",
      description: "Server",
    },
    {
      label: "Web",
      description: "Web",
    },
  ],
  multiSelect: true,
} as const;

describe("resolvePendingUserInputAnswer", () => {
  it("prefers a custom answer over selected options", () => {
    expect(
      resolvePendingUserInputAnswer(singleSelectQuestion, {
        selectedOptionLabels: ["Orchestration-first"],
        customAnswer: "Keep the existing envelope for one release",
      }),
    ).toBe("Keep the existing envelope for one release");
  });

  it("falls back to the selected option for single-select questions", () => {
    expect(
      resolvePendingUserInputAnswer(singleSelectQuestion, {
        selectedOptionLabels: ["Orchestration-first"],
      }),
    ).toBe("Orchestration-first");
  });

  it("returns all selected labels for multi-select questions", () => {
    expect(
      resolvePendingUserInputAnswer(multiSelectQuestion, {
        selectedOptionLabels: ["Server", "Web"],
      }),
    ).toEqual(["Server", "Web"]);
  });

  it("clears the preset selection when a custom answer is entered", () => {
    expect(
      setPendingUserInputCustomAnswer(
        {
          selectedOptionLabels: ["Server", "Web"],
        },
        "doesn't matter",
      ),
    ).toEqual({
      customAnswer: "doesn't matter",
    });
  });
});

describe("togglePendingUserInputOptionSelection", () => {
  it("keeps an explicit empty set separate from extras, skipping and unanswered questions", () => {
    const question = { ...multiSelectQuestion, noneLabel: "No extras" };
    const choose = (draft: PendingUserInputDraftAnswer | undefined, label: string) =>
      togglePendingUserInputOptionSelection(question, draft, label);
    const extras = choose(choose(undefined, "Server"), "Web");
    const none = choose(extras, "No extras");
    expect(buildPendingUserInputResponse([question], {})).toBeNull();
    expect(buildPendingUserInputResponse([question], { areas: none })).toEqual({
      answers: { areas: "No extras" },
      unanswered: {},
    });
    expect(derivePendingUserInputProgress([question], { areas: none }, 0)).toMatchObject({
      selectedOptionLabels: ["No extras"],
      canAdvance: true,
    });
    expect(resolvePendingUserInputAnswer(question, choose(none, "Web"))).toEqual(["Web"]);
    expect(resolvePendingUserInputAnswer(question, choose(none, "No extras"))).toBeNull();
    expect(
      resolvePendingUserInputAnswer(question, setPendingUserInputCustomAnswer(none, "Other")),
    ).toBe("Other");
    expect(
      resolvePendingUserInputAnswer(question, { selectedOptionLabels: ["Web", "No extras"] }),
    ).toBeNull();
    expect(
      buildPendingUserInputResponse([question], { areas: SKIPPED_PENDING_USER_INPUT_DRAFT }),
    ).toEqual({
      answers: {},
      unanswered: { areas: "skipped" },
    });
  });

  it("toggles options for multi-select questions", () => {
    expect(togglePendingUserInputOptionSelection(multiSelectQuestion, undefined, "Server")).toEqual(
      {
        customAnswer: "",
        selectedOptionLabels: ["Server"],
      },
    );

    expect(
      togglePendingUserInputOptionSelection(
        multiSelectQuestion,
        {
          selectedOptionLabels: ["Server", "Web"],
        },
        "Server",
      ),
    ).toEqual({
      customAnswer: "",
      selectedOptionLabels: ["Web"],
    });
  });
});

describe("buildPendingUserInputResponse", () => {
  it("returns a canonical answer map for complete prompts", () => {
    expect(
      buildPendingUserInputResponse(
        [
          singleSelectQuestion,
          {
            id: "compat",
            header: "Compat",
            question: "How strict should compatibility be?",
            options: [
              {
                label: "Keep current envelope",
                description: "Preserve current wire format",
              },
            ],
            multiSelect: false,
          },
        ],
        {
          scope: {
            selectedOptionLabels: ["Orchestration-first"],
          },
          compat: {
            customAnswer: "Keep the current envelope for one release window",
          },
        },
      ),
    ).toEqual({
      answers: {
        scope: "Orchestration-first",
        compat: "Keep the current envelope for one release window",
      },
      unanswered: {},
    });
  });

  it("returns arrays for answered multi-select prompts", () => {
    expect(
      buildPendingUserInputResponse([multiSelectQuestion], {
        areas: {
          selectedOptionLabels: ["Server", "Web"],
        },
      }),
    ).toEqual({
      answers: { areas: ["Server", "Web"] },
      unanswered: {},
    });
  });

  it("returns null when any question is unanswered", () => {
    expect(buildPendingUserInputResponse([singleSelectQuestion], {})).toBeNull();
  });

  it("marks skipped questions, and the rest when the card closes or a chat reply goes", () => {
    const drafts = { scope: SKIPPED_PENDING_USER_INPUT_DRAFT };
    const questions = [singleSelectQuestion, multiSelectQuestion];
    expect(buildPendingUserInputResponse(questions, drafts)).toBeNull();
    expect(buildPendingUserInputResponse(questions, drafts, "dismissed")).toEqual({
      answers: {},
      unanswered: { scope: "skipped", areas: "dismissed" },
    });
    expect(chatReplyResponse(questions, drafts)).toEqual({
      answers: {},
      unanswered: { scope: "skipped", areas: "replied_in_chat" },
    });
    // Nothing left open on the card: the reply answers the last question.
    expect(
      chatReplyResponse(questions, { ...drafts, areas: { selectedOptionLabels: ["Web"] } }),
    ).toEqual({ answers: {}, unanswered: { scope: "skipped", areas: "replied_in_chat" } });
  });
});

describe("pending user input question progress", () => {
  const questions = [
    singleSelectQuestion,
    {
      id: "compat",
      header: "Compat",
      question: "How strict should compatibility be?",
      options: [
        {
          label: "Keep current envelope",
          description: "Preserve current wire format",
        },
      ],
      multiSelect: false,
    },
  ] as const;

  it("counts only answered questions", () => {
    expect(
      countAnsweredPendingUserInputQuestions(questions, {
        scope: {
          selectedOptionLabels: ["Orchestration-first"],
        },
      }),
    ).toBe(1);
  });

  it("finds the first unanswered question", () => {
    expect(
      findFirstUnansweredPendingUserInputQuestionIndex(questions, {
        scope: {
          selectedOptionLabels: ["Orchestration-first"],
        },
      }),
    ).toBe(1);
  });

  it("returns the last question index when all answers are complete", () => {
    expect(
      findFirstUnansweredPendingUserInputQuestionIndex(questions, {
        scope: {
          selectedOptionLabels: ["Orchestration-first"],
        },
        compat: {
          customAnswer: "Keep it for one release window",
        },
      }),
    ).toBe(1);
  });

  it("derives the active question and advancement state", () => {
    expect(
      derivePendingUserInputProgress(
        questions,
        {
          scope: {
            selectedOptionLabels: ["Orchestration-first"],
          },
        },
        0,
      ),
    ).toMatchObject({
      questionIndex: 0,
      activeQuestion: questions[0],
      selectedOptionLabels: ["Orchestration-first"],
      customAnswer: "",
      resolvedAnswer: "Orchestration-first",
      answeredQuestionCount: 1,
      isLastQuestion: false,
      isComplete: false,
      canAdvance: true,
    });
  });

  it("treats multi-select questions as answered when they have selected options", () => {
    expect(
      derivePendingUserInputProgress(
        [multiSelectQuestion],
        {
          areas: {
            selectedOptionLabels: ["Server", "Web"],
          },
        },
        0,
      ),
    ).toMatchObject({
      selectedOptionLabels: ["Server", "Web"],
      resolvedAnswer: ["Server", "Web"],
      canAdvance: true,
      isComplete: true,
    });
  });
});
