import type { CiWorkflow, CiWorkflowInput } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  ciDispatchInputs,
  ciFormErrors,
  ciFormValuesLike,
  ciInputLabel,
  ciStartConfirmation,
  initialCiFormValues,
} from "./ciWorkflowForm.logic";

function input(name: string, overrides: Partial<CiWorkflowInput> = {}): CiWorkflowInput {
  return {
    name,
    description: null,
    type: "string",
    required: false,
    defaultValue: "",
    options: [],
    ...overrides,
  };
}

const workflow = (...inputs: CiWorkflowInput[]): CiWorkflow => ({
  id: "1",
  name: "Desktop Release",
  path: ".github/workflows/release.yml",
  inputs,
});

const channel = input("channel", {
  type: "choice",
  options: ["nightly", "stable"],
  defaultValue: "nightly",
});
const dryRun = input("dry_run", { type: "boolean" });

describe("a workflow's form", () => {
  it("labels an input by a short description, else by its name with the description under it", () => {
    expect(ciInputLabel(input("build_scope", { description: "Build scope" }))).toEqual({
      label: "Build scope",
      hint: null,
    });
    expect(ciInputLabel(input("scope", { description: "What to build" })).label).toBe(
      "What to build",
    );
    expect(
      ciInputLabel(input("dryRun", { description: "Check the rules without a release." })),
    ).toEqual({ label: "Dry run", hint: "Check the rules without a release." });
  });

  it("sends booleans as words, leaves out what was never filled, and keeps a cleared default cleared", () => {
    const form = workflow(channel, dryRun, input("notes"), input("tag", { defaultValue: "next" }));
    expect(ciDispatchInputs(form, initialCiFormValues(form))).toEqual({
      channel: "nightly",
      dry_run: "false",
      tag: "next",
    });
    expect(ciDispatchInputs(form, { ...initialCiFormValues(form), tag: "" }).tag).toBe("");
  });

  it("picks the option another run's title names, unless it names two", () => {
    const form = workflow(channel, dryRun);
    expect(ciFormValuesLike(form, "Desktop Release Stable / auto")).toEqual({
      channel: "stable",
      dry_run: "false",
    });
    for (const title of [null, "Desktop Release unstable", "Move nightly to stable"]) {
      expect(ciFormValuesLike(form, title)).toEqual(initialCiFormValues(form));
    }
    const region = input("region", { type: "choice", options: ["US", "US East", "US West"] });
    expect(ciFormValuesLike(workflow(region), "Deploy US West").region).toBe("US West");
  });

  it("refuses an empty required field and a number that is none", () => {
    const form = workflow(
      input("version", { required: true }),
      input("shards", { type: "number", defaultValue: "4" }),
    );
    const values = initialCiFormValues(form);
    expect(Object.keys(ciFormErrors(form, values))).toEqual(["version"]);
    expect(Object.keys(ciFormErrors(form, { version: " ", shards: "four" }))).toEqual([
      "version",
      "shards",
    ]);
    expect(ciFormErrors(form, { version: "1.2.3", shards: "8" })).toEqual({});
  });
});

describe("asking before a start that reaches everyone", () => {
  const environment = input("environment", {
    type: "environment",
    options: ["preview", "Production"],
  });

  it("asks for a stable release by name, and for others by their value", () => {
    expect(ciStartConfirmation(workflow(channel), { channel: "stable" })?.button).toBe(
      "Publish stable release",
    );
    expect(ciStartConfirmation(workflow(environment), { environment: "Production" })).toEqual({
      text: "This runs Desktop Release with Environment set to Production.",
      button: "Run with Production",
    });
    const tag = input("tag");
    expect(
      ciStartConfirmation(workflow(environment, tag), { environment: "Production", tag: "latest" }),
    ).toEqual({
      text: "This runs Desktop Release with Environment set to Production and Tag set to latest.",
      button: "Confirm and run",
    });
  });

  it.each([
    ["a nightly", workflow(channel), { channel: "nightly" }],
    ["a dry run", workflow(channel, dryRun), { channel: "stable", dry_run: "true" }],
    ["text that only mentions it", workflow(input("notes")), { notes: "Fix the live output" }],
  ])("does not ask for %s", (_name, form, values) => {
    expect(ciStartConfirmation(form, values)).toBeNull();
  });

  it("asks again when the dry run is taken off", () => {
    expect(
      ciStartConfirmation(workflow(channel, dryRun), { channel: "stable", dry_run: "false" }),
    ).not.toBeNull();
  });
});
