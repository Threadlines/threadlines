import {
  SOURCE_CONTROL_PROJECT_OVERRIDE_KEYS,
  EnvironmentId,
  ProjectId,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  CODE_TAB_OVERRIDE_KEYS,
  presentTabOverrideKeys,
  resolveCodeScopeSource,
} from "./codeSettingsScope";

describe("Code tabs scope", () => {
  it("splits every project override key between Commits and Worktrees, once each", () => {
    const split = [...CODE_TAB_OVERRIDE_KEYS.commits, ...CODE_TAB_OVERRIDE_KEYS.worktrees];
    expect(new Set(split).size).toBe(split.length);
    expect(split.toSorted()).toEqual([...SOURCE_CONTROL_PROJECT_OVERRIDE_KEYS].toSorted());
  });

  it("counts only the keys a project's override holds for that tab", () => {
    const override = { branchPrefix: "", newWorktreeBase: { from: "default", branch: "" } };
    expect(presentTabOverrideKeys(override as never, "commits")).toEqual(["branchPrefix"]);
    expect(presentTabOverrideKeys(override as never, "worktrees")).toEqual(["newWorktreeBase"]);
    expect(presentTabOverrideKeys(override as never, "sourceControl")).toEqual([]);
    expect(presentTabOverrideKeys(undefined, "commits")).toEqual([]);
  });

  it("prefers a new arrival, then the stored pick, then this computer", () => {
    const stored = {
      environmentId: EnvironmentId.make("environment-mac"),
      projectId: ProjectId.make("project-site"),
      arrivalKey: "a",
    };
    expect(resolveCodeScopeSource({ stored, arrivalKey: "b", urlHasArrival: true })).toBe(
      "arrival",
    );
    expect(resolveCodeScopeSource({ stored: null, arrivalKey: "b", urlHasArrival: true })).toBe(
      "arrival",
    );
    // The same arrival again (a tab switch kept the address) keeps the stored pick.
    expect(resolveCodeScopeSource({ stored, arrivalKey: "a", urlHasArrival: true })).toBe("stored");
    // A plain click on another Code tab carries no arrival.
    expect(resolveCodeScopeSource({ stored, arrivalKey: "", urlHasArrival: false })).toBe("stored");
    expect(resolveCodeScopeSource({ stored: null, arrivalKey: "", urlHasArrival: false })).toBe(
      "default",
    );
  });
});
