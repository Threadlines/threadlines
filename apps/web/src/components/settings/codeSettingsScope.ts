/**
 * The computer and project the three Code tabs of Settings (Source Control,
 * Commits & pull requests, Worktrees) show. One pick serves all three, so
 * moving between them keeps it; Settings forgets it when it closes.
 */
import {
  SOURCE_CONTROL_PROJECT_OVERRIDE_KEYS,
  type EnvironmentId,
  type ProjectId,
  type SourceControlProjectOverride,
  type SourceControlProjectOverrideKey,
} from "@threadlines/contracts";
import { create } from "zustand";

export type CodeSettingsTab = "sourceControl" | "commits" | "worktrees";

/** The project override keys each project-scoped Code tab edits, in no particular order. */
export const CODE_TAB_OVERRIDE_KEYS = {
  commits: [
    "defaultCommitAction",
    "defaultBranchPushPolicy",
    "branchPrefix",
    "writingStyle",
    "writerModelSelection",
    "reviewModelSelection",
    "pullRequestAutoFixDefault",
    "pullRequestAutoFixMaxRounds",
    "followPrTemplates",
    "removeAgentCreditsOnMerge",
    "agentGitBlockCommitsIn",
    "agentGitBlockPushIn",
    "agentGitBlockPullRequestsIn",
    "agentGitBlockForcePushIn",
    "agentGitBlockAiTrailers",
  ],
  worktrees: ["autoNameWorktreeBranches", "newWorktreeBase", "worktreeSubmodules"],
} as const satisfies Record<
  Exclude<CodeSettingsTab, "sourceControl">,
  ReadonlyArray<SourceControlProjectOverrideKey>
>;

/** The keys of this tab the project's override actually holds (an explicit null or "" counts). */
export function presentTabOverrideKeys(
  override: SourceControlProjectOverride | undefined,
  tab: CodeSettingsTab,
): ReadonlyArray<SourceControlProjectOverrideKey> {
  if (override === undefined || tab === "sourceControl") return [];
  return CODE_TAB_OVERRIDE_KEYS[tab].filter(
    (key) => Object.hasOwn(override, key) && override[key] !== undefined,
  );
}

/** Every override key, for a check that the tabs split them all between them. */
export const ALL_SOURCE_CONTROL_PROJECT_OVERRIDE_KEYS: ReadonlyArray<SourceControlProjectOverrideKey> =
  SOURCE_CONTROL_PROJECT_OVERRIDE_KEYS;

/** The pick the Code tabs share, and the arrival (URL scope and `#place=` hash) it was made on. */
export interface StoredCodeSettingsScope {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly arrivalKey: string;
}

interface CodeSettingsScopeState {
  readonly choice: StoredCodeSettingsScope | null;
  setChoice: (choice: StoredCodeSettingsScope) => void;
  clear: () => void;
}

export const useCodeSettingsScopeStore = create<CodeSettingsScopeState>()((set) => ({
  choice: null,
  setChoice: (choice) =>
    set((state) =>
      state.choice !== null &&
      state.choice.environmentId === choice.environmentId &&
      state.choice.projectId === choice.projectId &&
      state.choice.arrivalKey === choice.arrivalKey
        ? state
        : { choice },
    ),
  clear: () => set({ choice: null }),
}));

/**
 * Which pick a Code tab shows. A new arrival (the address names a computer,
 * a project or a place, and that is not what the stored pick was made on)
 * wins; then the stored pick; then this computer. An address with none of
 * those (a click on another Code tab) never replaces the stored pick.
 */
export function resolveCodeScopeSource(input: {
  readonly stored: StoredCodeSettingsScope | null;
  readonly arrivalKey: string;
  readonly urlHasArrival: boolean;
}): "arrival" | "stored" | "default" {
  if (input.urlHasArrival && input.stored?.arrivalKey !== input.arrivalKey) return "arrival";
  if (input.stored !== null) return "stored";
  return "default";
}

/**
 * Whether an arrival's computer and project have resolved and can be stored as
 * the shared Code-tab pick. Waits while a requested computer or project has not
 * loaded yet, so a slow computer list never persists a fallback computer.
 */
export function isCodeScopeArrivalSettled(input: {
  readonly scopeSource: "arrival" | "stored" | "default";
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly arrivalTargetsDeviceOnly: boolean;
  readonly requestedEnvironmentId: string | null;
  readonly requestedEnvironmentFound: boolean;
  readonly requestedEnvironmentMissing: boolean;
  readonly isWaitingForRequestedProject: boolean;
  readonly requestedProjectMissing: boolean;
}): boolean {
  if (input.scopeSource !== "arrival") return false;
  if (input.selectedEnvironmentId === null) return false;
  if (
    !input.arrivalTargetsDeviceOnly &&
    input.requestedEnvironmentId !== null &&
    !input.requestedEnvironmentFound
  ) {
    return false;
  }
  return (
    !input.requestedEnvironmentMissing &&
    !input.isWaitingForRequestedProject &&
    !input.requestedProjectMissing
  );
}

/** The line beside the picker while a project is picked, counting this tab's overrides. */
export function describeProjectScopeOverrides(input: {
  readonly tabCount: number;
  readonly totalCount: number;
  readonly computerLabel: string | null;
}): string {
  if (input.totalCount === 0) {
    return input.computerLabel === null
      ? "Inheriting all settings from this computer."
      : `Inheriting all settings from ${input.computerLabel}.`;
  }
  if (input.tabCount === 0) return "No overrides on this page.";
  return input.tabCount === 1
    ? "1 override on this page."
    : `${input.tabCount} overrides on this page.`;
}
