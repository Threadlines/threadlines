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
  none: Schema.optionalKey(ChoiceOption).annotate({
    description:
      "Only for many where zero is valid. A separate option that clears the other picks.",
  }),
});

/** A single decision may contain several independent groups. */
export const ChoiceParameters = Schema.Struct({
  groups: Schema.Array(ChoiceGroup).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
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
        "Post a nonblocking Choice card here. Mark recommended options and explain why. Use one for alternatives, many only for compatible toggles. Every combination across groups must work. Ask a prerequisite separately first. Never request secrets or replace app approvals. The answer arrives later as a user message.",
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
  const prompts = new Set<string>();
  for (const group of input.groups) {
    const question = group.question.trim();
    const header = group.header.trim();
    const reason = group.reason.trim();
    if (!header || !question || !reason || prompts.has(comparisonKey(question))) {
      return "Give each group a header, a distinct question and a reason for the recommendation.";
    }
    prompts.add(comparisonKey(question));
    const multiSelect = group.mode === "many";
    if (group.none && !multiSelect) {
      return "For a single choice, include any valid alternative in options.";
    }
    const all = group.none ? [...group.options, group.none] : group.options;
    const seen = new Set<string>();
    for (const option of all) {
      const key = comparisonKey(option.label);
      if (!key || seen.has(key) || /[\r\n]/u.test(option.label) || key.includes("(recommended)")) {
        return "Use distinct, single-line labels. Mark suggestions with recommended instead of adding a suffix.";
      }
      seen.add(key);
    }
    const picks = group.options.filter((item) => item.recommended);
    if (
      group.none?.recommended
        ? picks.length > 0
        : !picks.length || (!multiSelect && picks.length > 1)
    ) {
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
      ...(group.none ? { noneLabel: displayLabel(group.none) } : {}),
    });
  }
  return questions;
}
