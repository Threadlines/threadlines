import type { CiWorkflow, CiWorkflowInput } from "@threadlines/contracts";

export type CiFormValues = Readonly<Record<string, string>>;

/** `dry_run` and `dryRun` as "Dry run". */
function inputNameWords(name: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/[_\s-]+/gu, " ")
    .trim()
    .toLowerCase();
  return words.length === 0 ? name : words.charAt(0).toUpperCase() + words.slice(1);
}

const LABEL_MAX_LENGTH = 32;

/** A description short enough to be a label is the label; a longer one goes under the name. */
export function ciInputLabel(input: Pick<CiWorkflowInput, "name" | "description">): {
  readonly label: string;
  readonly hint: string | null;
} {
  const words = inputNameWords(input.name);
  const { description } = input;
  if (description === null || description.toLowerCase() === words.toLowerCase()) {
    return { label: words, hint: null };
  }
  return description.length <= LABEL_MAX_LENGTH && !/[.!?:]/u.test(description)
    ? { label: description, hint: null }
    : { label: words, hint: description };
}

/** Whether an input is picked from a list. An environment list we could not read is typed instead. */
export function isCiSelectInput(input: Pick<CiWorkflowInput, "type" | "options">): boolean {
  return input.type === "choice" || (input.type === "environment" && input.options.length > 0);
}

export function initialCiFormValues(workflow: Pick<CiWorkflow, "inputs">): CiFormValues {
  return Object.fromEntries(
    workflow.inputs.map((input) => [
      input.name,
      input.type === "boolean" ? String(input.defaultValue === "true") : input.defaultValue,
    ]),
  );
}

/**
 * The form for another run like the one with this title: a title that names one
 * of a list's options ("Desktop Release nightly") picks it.
 */
export function ciFormValuesLike(
  workflow: Pick<CiWorkflow, "inputs">,
  title: string | null,
): CiFormValues {
  const spaced = (text: string) =>
    ` ${text
      .toLowerCase()
      .split(/[^\p{L}\p{N}._-]+/u)
      .join(" ")} `;
  const said = spaced(title ?? "");
  const named = workflow.inputs.flatMap((input) => {
    const found = isCiSelectInput(input)
      ? input.options.filter((option) => option !== "" && said.includes(spaced(option)))
      : [];
    // "US West" names "US" too, and means the longer one.
    const options = found.filter(
      (option) =>
        !found.some((other) => other !== option && spaced(other).includes(spaced(option))),
    );
    return options.length === 1 ? [[input.name, options[0]!] as const] : [];
  });
  return { ...initialCiFormValues(workflow), ...Object.fromEntries(named) };
}

/** What is missing or cannot be sent, by input name. */
export function ciFormErrors(
  workflow: Pick<CiWorkflow, "inputs">,
  values: CiFormValues,
): Readonly<Record<string, string>> {
  const errors: Record<string, string> = {};
  for (const input of workflow.inputs) {
    const value = (values[input.name] ?? "").trim();
    if (input.required && value === "") {
      errors[input.name] = isCiSelectInput(input) ? "Choose one." : "Fill this in.";
    } else if (input.type === "number" && value !== "" && !Number.isFinite(Number(value))) {
      errors[input.name] = "Enter a number.";
    }
  }
  return errors;
}

/**
 * What goes to the host. An empty field is left out, unless emptying it was
 * the choice: the host would put the input's default back.
 */
export function ciDispatchInputs(
  workflow: Pick<CiWorkflow, "inputs">,
  values: CiFormValues,
): Record<string, string> {
  return Object.fromEntries(
    workflow.inputs.flatMap((input) => {
      const value = values[input.name] ?? "";
      return value === "" && input.defaultValue === "" ? [] : [[input.name, value]];
    }),
  );
}

const PUBLIC_WORDS: ReadonlySet<string> = new Set([
  "stable",
  "production",
  "prod",
  "live",
  "latest",
]);

function isPublicValue(input: CiWorkflowInput, value: string): boolean {
  if (input.type === "boolean" || input.type === "number") return false;
  const lower = value.trim().toLowerCase();
  // An option may carry the word ("production-eu"); free text may merely mention it.
  return isCiSelectInput(input)
    ? lower.split(/[^a-z0-9]+/u).some((word) => PUBLIC_WORDS.has(word))
    : PUBLIC_WORDS.has(lower);
}

/** A longer label is cut off on a phone. */
const CONFIRM_BUTTON_MAX = 24;

export interface CiStartConfirmation {
  /** The one line above the button. */
  readonly text: string;
  readonly button: string;
}

/** What to ask before a start that reaches everyone, or null when nothing needs asking. */
export function ciStartConfirmation(
  workflow: CiWorkflow,
  values: CiFormValues,
): CiStartConfirmation | null {
  const isDryRun = workflow.inputs.some(
    (input) =>
      input.type === "boolean" &&
      values[input.name] === "true" &&
      /dry[\s_-]*run/iu.test(`${input.name} ${input.description ?? ""}`),
  );
  if (isDryRun) return null;
  const chosen = workflow.inputs.filter((input) => isPublicValue(input, values[input.name] ?? ""));
  if (chosen.length === 0) return null;
  const isStableRelease = chosen.some(
    (input) =>
      /channel/iu.test(input.name) && (values[input.name] ?? "").trim().toLowerCase() === "stable",
  );
  if (isStableRelease) {
    return {
      text: "This publishes a stable release to everyone.",
      button: "Publish stable release",
    };
  }
  const named = chosen.map((input) => (values[input.name] ?? "").trim());
  const settings = chosen.map(
    (input, index) => `${ciInputLabel(input).label} set to ${named[index]}`,
  );
  const button = `Run with ${named[0]}`;
  return {
    text: `This runs ${workflow.name} with ${[settings.slice(0, -1).join(", "), settings.at(-1)].filter(Boolean).join(" and ")}.`,
    button:
      new Set(named).size === 1 && button.length <= CONFIRM_BUTTON_MAX ? button : "Confirm and run",
  };
}

const LISTED_WORKFLOWS = 6;

/** The workflows that ran last come first; a long list keeps the rest behind one line. */
export function splitCiWorkflows(
  workflows: readonly CiWorkflow[],
  lastRunAt: ReadonlyMap<string, string>,
): { readonly listed: readonly CiWorkflow[]; readonly more: readonly CiWorkflow[] } {
  const ranAt = (workflow: CiWorkflow) => Date.parse(lastRunAt.get(workflow.id) ?? "") || 0;
  const sorted = workflows.toSorted(
    (left, right) => ranAt(right) - ranAt(left) || left.name.localeCompare(right.name),
  );
  // One line that hides one workflow saves nothing.
  return sorted.length <= LISTED_WORKFLOWS + 1
    ? { listed: sorted, more: [] }
    : { listed: sorted.slice(0, LISTED_WORKFLOWS), more: sorted.slice(LISTED_WORKFLOWS) };
}
