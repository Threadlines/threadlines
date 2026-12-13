/** A provider-independent question card, with one selection rule per group. */
import type { UserInputQuestion } from "@threadlines/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import { CHOICE_TOOL_NAME } from "./roomToolAccess.ts";
import { loadedOnDemand } from "./toolLoading.ts";

/** Labels are also the reply values. The app owns the recommendation suffix. */
const ChoiceOption = Schema.Struct({
  label: Schema.String.check(Schema.isMaxLength(120)),
  recommended: Schema.optionalKey(Schema.Boolean),
});

const ChoiceGroup = Schema.Struct({
  header: Schema.String.check(Schema.isMaxLength(32)),
  question: Schema.String.check(Schema.isMaxLength(1200)),
  reason: Schema.String.check(Schema.isMaxLength(400)).annotate({
    description: "Briefly explain the recommended choice or set.",
  }),
  mode: Schema.Literals(["one", "many"]),
  options: Schema.Array(ChoiceOption).check(Schema.isMinLength(2), Schema.isMaxLength(12)),
});

const TextGroup = Schema.Struct({
  header: ChoiceGroup.fields.header,
  question: ChoiceGroup.fields.question,
  mode: Schema.Literal("text"),
});

/** A single decision may contain several independent groups. */
export const ChoiceParameters = Schema.Struct({
  groups: Schema.Array(Schema.Union([ChoiceGroup, TextGroup])).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(4),
  ),
  live: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Share draft fields between the user's selected devices. Only submission answers.",
    }),
  ),
  pageId: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "With live, place the same fields on your latest version of this show_page page.",
    }),
  ),
});
export type ChoiceParameters = typeof ChoiceParameters.Type;

/** Showing a question does not mean the user answered it. */
const ChoiceResult = Schema.Struct({
  outcome: Schema.Literals(["asked_user", "refused", "not_allowed"]),
  detail: Schema.String,
});
export type ChoiceResult = typeof ChoiceResult.Type;

export const ChoiceToolkit = Toolkit.make(
  loadedOnDemand(
    Tool.make(CHOICE_TOOL_NAME, {
      description:
        "Post a nonblocking Choice here. Use text for free input, one for alternatives, many only for compatible toggles. Explain recommendations. Every combination must work. Ask prerequisites separately. Never request secrets or replace app approvals. Only submitted answers arrive as messages.",
      parameters: ChoiceParameters,
      success: ChoiceResult,
    })
      .annotate(Tool.Title, "Ask a question")
      // Never silently drop an unsupported constraint such as maxSelections.
      .annotate(Tool.Strict, true)
      .annotate(Tool.Readonly, true)
      .annotate(Tool.Destructive, false)
      .annotate(Tool.Idempotent, true)
      .annotate(Tool.OpenWorld, false),
  ),
);

const displayLabel = (option: typeof ChoiceOption.Type) =>
  option.label.trim() + (option.recommended ? " (Recommended)" : "");

const comparisonKey = (value: string) => value.trim().replace(/\s+/gu, " ").toLowerCase();

/** Validate the whole decision before showing even the first question. */
export function choiceQuestions(
  input: ChoiceParameters,
): ReadonlyArray<UserInputQuestion> | string {
  const questions: UserInputQuestion[] = [];
  if (input.pageId !== undefined && (!input.live || !input.pageId.trim())) {
    return "Use a pageId from show_page with live enabled.";
  }
  const prompts = new Set<string>();
  for (const group of input.groups) {
    const question = group.question.trim();
    const header = group.header.trim();
    const reason = group.mode === "text" ? "" : group.reason.trim();
    if (
      !header ||
      !question ||
      (group.mode !== "text" && !reason) ||
      prompts.has(comparisonKey(question))
    ) {
      return "Give each group a header, a distinct question and a reason for the recommendation.";
    }
    prompts.add(comparisonKey(question));
    if (group.mode === "text") {
      questions.push({
        id: `choice-${questions.length + 1}`,
        header,
        question,
        multiSelect: false,
        options: [],
      });
      continue;
    }
    const multiSelect = group.mode === "many";
    const seen = new Set<string>();
    for (const option of group.options) {
      const key = comparisonKey(option.label);
      if (!key || seen.has(key) || /[\r\n]/u.test(option.label) || key.includes("(recommended)")) {
        return "Use distinct, single-line labels. Mark suggestions with recommended instead of adding a suffix.";
      }
      seen.add(key);
    }
    const picks = group.options.filter((item) => item.recommended);
    if (!picks.length || (!multiSelect && picks.length > 1)) {
      return "Recommend one legal answer per group, or several compatible options in a many group.";
    }
    const options = [...picks, ...group.options.filter((item) => !item.recommended)].map(
      (option) => {
        const label = displayLabel(option);
        return { label, description: label };
      },
    );
    questions.push({
      id: `choice-${questions.length + 1}`,
      header,
      question: `${reason} ${question}`,
      multiSelect,
      options,
    });
  }
  return questions;
}
