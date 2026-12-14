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

// One flat group for every mode, because providers that strip `anyOf`
// (Antigravity) would drop a union's fields. choiceQuestions checks each mode.
const ChoiceGroup = Schema.Struct({
  header: Schema.String.check(Schema.isMaxLength(32)),
  question: Schema.String.check(Schema.isMaxLength(1200)),
  reason: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(400)).annotate({
      description:
        "Briefly explain the recommended choice or set. Required for one and many. Leave out for text.",
    }),
  ),
  mode: Schema.Literals(["one", "many", "text"]),
  // The 2-option minimum is checked per mode in choiceQuestions, so an empty
  // list on a text group is not refused for being too short.
  options: Schema.optionalKey(
    Schema.Array(ChoiceOption)
      .check(Schema.isMaxLength(12))
      .annotate({ description: "2 to 12 options. Required for one and many. Leave out for text." }),
  ),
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
        "Post a nonblocking Choice card here. Use text for a typed answer, one for alternatives, many only for compatible toggles. Mark recommended options and explain why. Leave 'none' to the custom answer field. Every combination across groups must work. Ask a prerequisite separately first. Never request secrets or replace app approvals. The answer arrives later as a user message.",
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
    // A typed answer has no options, so there is no recommendation to explain.
    // An empty list or a blank reason counts as left out.
    if (group.mode === "text" && (group.options?.length || group.reason?.trim())) {
      return "A group in mode text takes no options or reason. Leave them out, or use mode one or many to offer options.";
    }
    const reason = group.reason?.trim() ?? "";
    // Name the options too, so a choice missing both its reason and its options hears about both at once.
    if (
      !header ||
      !question ||
      (group.mode !== "text" && !reason) ||
      prompts.has(comparisonKey(question))
    ) {
      return "Give each group a header and a distinct question. A group in mode one or many also needs a reason for the recommendation and 2 to 12 options.";
    }
    prompts.add(comparisonKey(question));
    const id = `choice-${questions.length + 1}`;
    // With no options, the card shows only its answer box.
    if (group.mode === "text") {
      questions.push({ id, header, question, multiSelect: false, options: [] });
      continue;
    }
    if (group.options === undefined || group.options.length < 2) {
      return "Give each group in mode one or many 2 to 12 options.";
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
      return "Recommend one legal answer for a group in mode one, or one or more compatible options for a group in mode many.";
    }
    const options = [...picks, ...group.options.filter((item) => !item.recommended)].map(
      (option) => {
        const label = displayLabel(option);
        return { label, description: label };
      },
    );
    questions.push({
      id,
      header,
      question: `${reason} ${question}`,
      multiSelect,
      options,
    });
  }
  return questions;
}
