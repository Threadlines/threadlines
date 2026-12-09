import {
  SOURCE_CONTROL_PROJECT_OVERRIDE_KEYS,
  EnvironmentId,
  ProjectId,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  CODE_TAB_OVERRIDE_KEYS,
  isCodeScopeArrivalSettled,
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

  it("waits for a requested computer to load before settling an arrival", () => {
    const fallbackEnv = EnvironmentId.make("environment-local");
    const requestedEnv = EnvironmentId.make("environment-remote");

    // Empty machine list: requestedEnvironmentMissing is false, but the
    // requested computer has not resolved yet, so do not store the fallback.
    expect(
      isCodeScopeArrivalSettled({
        scopeSource: "arrival",
        selectedEnvironmentId: fallbackEnv,
        arrivalTargetsDeviceOnly: false,
        requestedEnvironmentId: requestedEnv,
        requestedEnvironmentFound: false,
        requestedEnvironmentMissing: false,
        isWaitingForRequestedProject: false,
        requestedProjectMissing: false,
      }),
    ).toBe(false);

    // Once the requested computer loads, the arrival settles on it.
    expect(
      isCodeScopeArrivalSettled({
        scopeSource: "arrival",
        selectedEnvironmentId: requestedEnv,
        arrivalTargetsDeviceOnly: false,
        requestedEnvironmentId: requestedEnv,
        requestedEnvironmentFound: true,
        requestedEnvironmentMissing: false,
        isWaitingForRequestedProject: false,
        requestedProjectMissing: false,
      }),
    ).toBe(true);

    // Never settle while even the fallback computer is unknown.
    expect(
      isCodeScopeArrivalSettled({
        scopeSource: "arrival",
        selectedEnvironmentId: null,
        arrivalTargetsDeviceOnly: false,
        requestedEnvironmentId: null,
        requestedEnvironmentFound: false,
        requestedEnvironmentMissing: false,
        isWaitingForRequestedProject: false,
        requestedProjectMissing: false,
      }),
    ).toBe(false);
  });
});
