import {
  stableWindowsAppId,
  type AgentGitScope,
  type AgentInvitesMode,
  type AgentThreadsMode,
  type ChatReadAccess,
  DEFAULT_CHAT_READ_ACCESS,
  type ModelSelection,
  type NewWorktreeBaseSettings,
  type ProjectId,
  type PullRequestAutoFixDefaultMode,
  SOURCE_CONTROL_PROJECT_OVERRIDE_KEYS,
  type SourceControlDefaultBranchPushPolicy,
  type SourceControlDefaultCommitAction,
  type SourceControlProjectOverride,
  type SourceControlProjectOverrideKey,
  type SourceControlProjectOverridePatch,
  type SourceControlWritingStyleSettings,
  type WorktreeSubmodulesMode,
  ServerSettings,
  type ServerSettingsPatch,
} from "@threadlines/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { deepMerge } from "./Struct.ts";
import { normalizeAgentGitBlockedScopes } from "./agentGitScopes.ts";
import { fromLenientJson } from "./schemaJson.ts";
import { createModelSelection } from "./model.ts";

const ServerSettingsJson = fromLenientJson(ServerSettings);
const decodeServerSettingsJson = Schema.decodeUnknownOption(ServerSettingsJson);

export interface PersistedServerObservabilitySettings {
  readonly otlpTracesUrl: string | undefined;
  readonly otlpMetricsUrl: string | undefined;
}

export function normalizePersistedServerSettingString(
  value: string | null | undefined,
): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function extractPersistedServerObservabilitySettings(input: {
  readonly observability?: {
    readonly otlpTracesUrl?: string;
    readonly otlpMetricsUrl?: string;
  };
}): PersistedServerObservabilitySettings {
  return {
    otlpTracesUrl: normalizePersistedServerSettingString(input.observability?.otlpTracesUrl),
    otlpMetricsUrl: normalizePersistedServerSettingString(input.observability?.otlpMetricsUrl),
  };
}

export function parsePersistedServerObservabilitySettings(
  raw: string,
): PersistedServerObservabilitySettings {
  const decoded = decodeServerSettingsJson(raw);
  if (Option.isSome(decoded)) {
    return extractPersistedServerObservabilitySettings(decoded.value);
  }
  return { otlpTracesUrl: undefined, otlpMetricsUrl: undefined };
}

type ModelSelectionPatch = NonNullable<ServerSettingsPatch["textGenerationModelSelection"]>;
type NullableModelSelectionPatch = ModelSelectionPatch | null | undefined;
type ModelSelectionValue = ServerSettings["textGenerationModelSelection"];

function shouldReplaceTextGenerationModelSelection(
  patch: ModelSelectionPatch | undefined,
): boolean {
  return Boolean(patch && (patch.instanceId !== undefined || patch.model !== undefined));
}

function mergeModelSelectionOptionsById(input: {
  current: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined;
  patch: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined;
}): Array<{ id: string; value: string | boolean }> | undefined {
  if (input.patch === undefined) {
    return input.current ? [...input.current] : undefined;
  }
  if (input.patch.length === 0) {
    return undefined;
  }

  const merged = new Map((input.current ?? []).map((selection) => [selection.id, selection.value]));
  for (const selection of input.patch) {
    merged.set(selection.id, selection.value);
  }
  return [...merged.entries()].map(([id, value]) => ({ id, value }));
}

function mergeSourceControlProjectOverrides(
  current: ServerSettings["sourceControlProjectOverrides"],
  patch: NonNullable<ServerSettingsPatch["sourceControlProjectOverrides"]>,
): ServerSettings["sourceControlProjectOverrides"] {
  const next: Record<string, SourceControlProjectOverride> = { ...current };
  for (const [projectId, entryPatch] of Object.entries(patch)) {
    if (entryPatch === null) {
      delete next[projectId];
      continue;
    }
    const merged: Record<string, unknown> = { ...next[projectId] };
    if (entryPatch.clear) {
      for (const key of entryPatch.clear) {
        delete merged[key];
      }
    }
    for (const key of SOURCE_CONTROL_PROJECT_OVERRIDE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(entryPatch, key) && entryPatch[key] !== undefined) {
        const value = entryPatch[key];
        merged[key] =
          key === "agentGitBlockCommitsIn" ||
          key === "agentGitBlockPushIn" ||
          key === "agentGitBlockPullRequestsIn" ||
          key === "agentGitBlockForcePushIn"
            ? normalizeAgentGitBlockedScopes(value as ReadonlyArray<AgentGitScope>)
            : value;
      }
    }
    if (Object.keys(merged).length === 0) {
      delete next[projectId];
    } else {
      next[projectId] = merged as SourceControlProjectOverride;
    }
  }
  return next as ServerSettings["sourceControlProjectOverrides"];
}

/**
 * Applies a server settings patch while treating textGenerationModelSelection as
 * replace-on-provider/model updates. This prevents stale nested options from
 * surviving a reset patch that intentionally omits options.
 */
export function applyServerSettingsPatch(
  current: ServerSettings,
  patch: ServerSettingsPatch,
): ServerSettings {
  const selectionPatch = patch.textGenerationModelSelection;
  const backupSelectionPatch = patch.textGenerationBackupModelSelection;
  const writerSelectionPatch = patch.sourceControlWriterModelSelection;
  const {
    automaticGitFetchInterval,
    computerAlwaysAllowedApps,
    windowsAllowedApps,
    removeWindowsAllowedApp,
    windowsBlockedApps,
    computerBlockedApps,
    newThreadModelSelection,
    newThreadRoomAgents,
    sourceControlReviewModelSelection,
    sourceControlProjectOverrides: projectOverridesPatch,
    agentGitBlockCommitsIn,
    agentGitBlockPushIn,
    agentGitBlockPullRequestsIn,
    agentGitBlockForcePushIn,
    ...patchForMerge
  } = patch;
  const next = deepMerge(current, patchForMerge);
  const blocked = new Map(
    (windowsBlockedApps ?? current.windowsBlockedApps).map((app) => [app.bundleId, app]),
  );
  const allowed = new Map(
    (windowsAllowedApps ?? current.windowsAllowedApps)
      .filter(
        (app) =>
          app.bundleId !== removeWindowsAllowedApp &&
          stableWindowsAppId(app.bundleId) &&
          app.publisher?.trim() &&
          !blocked.has(app.bundleId),
      )
      .map((app) => [app.bundleId, app]),
  );
  // Whole values: merging would keep an old default's options in a new one,
  // and blocked scope arrays are deduplicated and canonically ordered.
  let nextWithReplacements = {
    ...next,
    enableWindowsAppLaunch: next.enableWindowsAppInspection && next.enableWindowsAppLaunch,
    enableWindowsForegroundControl:
      next.enableWindowsAppInspection &&
      next.enableWindowsAppInteraction &&
      next.enableWindowsForegroundControl,
    enableWindowsAppInteraction:
      next.enableWindowsAppInspection && next.enableWindowsAppInteraction,
    ...(patch.providerInstances !== undefined
      ? { providerInstances: patch.providerInstances }
      : {}),
    ...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
    ...(computerAlwaysAllowedApps !== undefined ? { computerAlwaysAllowedApps } : {}),
    windowsBlockedApps: [...blocked.values()],
    windowsAllowedApps: [...allowed.values()],
    ...(computerBlockedApps !== undefined ? { computerBlockedApps } : {}),
    ...(newThreadModelSelection !== undefined ? { newThreadModelSelection } : {}),
    ...(newThreadRoomAgents !== undefined ? { newThreadRoomAgents } : {}),
    ...(sourceControlReviewModelSelection !== undefined
      ? { sourceControlReviewModelSelection }
      : {}),
    ...(agentGitBlockCommitsIn !== undefined
      ? { agentGitBlockCommitsIn: normalizeAgentGitBlockedScopes(agentGitBlockCommitsIn) }
      : {}),
    ...(agentGitBlockPushIn !== undefined
      ? { agentGitBlockPushIn: normalizeAgentGitBlockedScopes(agentGitBlockPushIn) }
      : {}),
    ...(agentGitBlockPullRequestsIn !== undefined
      ? {
          agentGitBlockPullRequestsIn: normalizeAgentGitBlockedScopes(agentGitBlockPullRequestsIn),
        }
      : {}),
    ...(agentGitBlockForcePushIn !== undefined
      ? { agentGitBlockForcePushIn: normalizeAgentGitBlockedScopes(agentGitBlockForcePushIn) }
      : {}),
    ...(projectOverridesPatch !== undefined
      ? {
          sourceControlProjectOverrides: mergeSourceControlProjectOverrides(
            current.sourceControlProjectOverrides,
            projectOverridesPatch,
          ),
        }
      : {}),
  };

  const applyModelSelectionPatch = (
    currentSelection: ModelSelectionValue,
    modelSelectionPatch: ModelSelectionPatch,
  ): ModelSelectionValue => {
    const instanceId = modelSelectionPatch.instanceId ?? currentSelection.instanceId;
    const model = modelSelectionPatch.model ?? currentSelection.model;
    const options = shouldReplaceTextGenerationModelSelection(modelSelectionPatch)
      ? modelSelectionPatch.options
      : mergeModelSelectionOptionsById({
          current: currentSelection.options,
          patch: modelSelectionPatch.options,
        });

    return createModelSelection(instanceId, model, options);
  };

  const applyNullableModelSelectionPatch = (
    currentSelection: ModelSelectionValue | null,
    modelSelectionPatch: NullableModelSelectionPatch,
  ): ModelSelectionValue | null | undefined => {
    if (modelSelectionPatch === undefined) {
      return undefined;
    }
    if (modelSelectionPatch === null) {
      return null;
    }
    return applyModelSelectionPatch(
      currentSelection ?? current.textGenerationModelSelection,
      modelSelectionPatch,
    );
  };

  if (selectionPatch) {
    nextWithReplacements = {
      ...nextWithReplacements,
      textGenerationModelSelection: applyModelSelectionPatch(
        current.textGenerationModelSelection,
        selectionPatch,
      ),
    };
  }

  const backupSelection = applyNullableModelSelectionPatch(
    current.textGenerationBackupModelSelection,
    backupSelectionPatch,
  );
  if (backupSelection !== undefined) {
    nextWithReplacements = {
      ...nextWithReplacements,
      textGenerationBackupModelSelection: backupSelection,
    };
  }

  const writerSelection = applyNullableModelSelectionPatch(
    current.sourceControlWriterModelSelection,
    writerSelectionPatch,
  );
  if (writerSelection !== undefined) {
    nextWithReplacements = {
      ...nextWithReplacements,
      sourceControlWriterModelSelection: writerSelection,
    };
  }

  return nextWithReplacements;
}

type RoomsSettings =
  | Pick<Partial<ServerSettings>, "enableRooms" | "agentInvites">
  | null
  | undefined;

/** Whether Rooms is on for a computer. Never chosen: on. */
export const roomsEnabled = (settings: RoomsSettings): boolean => settings?.enableRooms !== false;

/** What the user chose for agents bringing in other agents. Never chosen: ask first. */
export const agentInvitesChoice = (settings: RoomsSettings): AgentInvitesMode =>
  settings?.agentInvites ?? "ask";

/**
 * Whether the thread's agents may bring in other agents right now: the
 * user's choice while Rooms is on, and never with Rooms off. The server's
 * tools, the answer check and the settings page all read this one rule.
 */
export const agentInvitesMode = (settings: RoomsSettings): AgentInvitesMode =>
  roomsEnabled(settings) ? agentInvitesChoice(settings) : "off";

/**
 * Whether the thread's agents may start threads of their own (child threads):
 * the user's choice, never chosen meaning ask first. Unlike invites it does
 * not depend on Rooms. The server's tools, the approval check and the
 * settings page all read this one rule.
 */
export const agentThreadsMode = (
  settings: Pick<Partial<ServerSettings>, "agentThreads"> | null | undefined,
): AgentThreadsMode => settings?.agentThreads ?? "ask";

/**
 * Whether agents here may read chats outside their own project: the user's
 * choice, never chosen meaning ask first (docs/design/reading-chats.md). Its
 * own project's chats follow `agentThreadsMode`. A linked computer's agents
 * go by their link instead.
 */
export const agentChatReadingMode = (
  settings: Pick<Partial<ServerSettings>, "agentChatReading"> | null | undefined,
): ChatReadAccess => settings?.agentChatReading ?? DEFAULT_CHAT_READ_ACCESS;

/**
 * Whether a thread an agent starts or messages may work in another thread's
 * worktree (child threads, "Workspaces"): the user's choice, never chosen
 * meaning no. The thread tools, a child's setup and the settings page all
 * read this one rule.
 */
export const agentThreadsShareWorktrees = (
  settings: Pick<Partial<ServerSettings>, "agentThreadsShareWorktrees"> | null | undefined,
): boolean => settings?.agentThreadsShareWorktrees === true;

/** Effective repo-specific Source Control settings after applying any project override. */
export interface EffectiveSourceControlSettings {
  readonly defaultCommitAction: SourceControlDefaultCommitAction;
  readonly defaultBranchPushPolicy: SourceControlDefaultBranchPushPolicy;
  readonly branchPrefix: string;
  readonly autoNameWorktreeBranches: boolean;
  readonly newWorktreeBase: NewWorktreeBaseSettings;
  readonly worktreeSubmodules: WorktreeSubmodulesMode;
  readonly reviewModelSelection: ModelSelection | null;
  readonly pullRequestAutoFixDefault: PullRequestAutoFixDefaultMode;
  readonly pullRequestAutoFixMaxRounds: number;
  readonly removeAgentCreditsOnMerge: boolean;
  readonly writingStyle: SourceControlWritingStyleSettings;
  readonly writerModelSelection: ModelSelection | null;
  readonly agentGitBlockCommitsIn: ReadonlyArray<AgentGitScope>;
  readonly agentGitBlockPushIn: ReadonlyArray<AgentGitScope>;
  readonly agentGitBlockPullRequestsIn: ReadonlyArray<AgentGitScope>;
  readonly agentGitBlockForcePushIn: ReadonlyArray<AgentGitScope>;
  readonly agentGitBlockAiTrailers: boolean;
}

export function getSourceControlProjectOverride(
  settings: Partial<Pick<ServerSettings, "sourceControlProjectOverrides">> | null | undefined,
  projectId: ProjectId | null | undefined,
): SourceControlProjectOverride | undefined {
  if (!settings || !projectId) {
    return undefined;
  }
  return settings.sourceControlProjectOverrides?.[projectId];
}

export function isSourceControlProjectOverrideFieldSet(
  override: SourceControlProjectOverride | undefined,
  key: SourceControlProjectOverrideKey,
): boolean {
  return (
    override !== undefined &&
    Object.prototype.hasOwnProperty.call(override, key) &&
    override[key] !== undefined
  );
}

export function countSourceControlProjectOverrides(
  override: SourceControlProjectOverride | undefined,
): number {
  if (!override) {
    return 0;
  }
  let count = 0;
  for (const key of SOURCE_CONTROL_PROJECT_OVERRIDE_KEYS) {
    if (isSourceControlProjectOverrideFieldSet(override, key)) {
      count += 1;
    }
  }
  return count;
}

export function resolveEffectiveSourceControlSettings(
  settings: Pick<
    ServerSettings,
    | "sourceControlDefaultCommitAction"
    | "sourceControlDefaultBranchPushPolicy"
    | "sourceControlBranchPrefix"
    | "sourceControlAutoNameWorktreeBranches"
    | "newWorktreeBase"
    | "worktreeSubmodules"
    | "sourceControlReviewModelSelection"
    | "pullRequestAutoFixDefault"
    | "pullRequestAutoFixMaxRounds"
    | "removeAgentCreditsOnMerge"
    | "sourceControlWritingStyle"
    | "sourceControlWriterModelSelection"
    | "agentGitBlockCommitsIn"
    | "agentGitBlockPushIn"
    | "agentGitBlockPullRequestsIn"
    | "agentGitBlockForcePushIn"
    | "agentGitBlockAiTrailers"
    | "sourceControlProjectOverrides"
  >,
  projectId: ProjectId | null | undefined,
): EffectiveSourceControlSettings {
  const override = getSourceControlProjectOverride(settings, projectId);
  return {
    defaultCommitAction: override?.defaultCommitAction ?? settings.sourceControlDefaultCommitAction,
    defaultBranchPushPolicy:
      override?.defaultBranchPushPolicy ?? settings.sourceControlDefaultBranchPushPolicy,
    branchPrefix: override?.branchPrefix ?? settings.sourceControlBranchPrefix,
    autoNameWorktreeBranches:
      override?.autoNameWorktreeBranches ?? settings.sourceControlAutoNameWorktreeBranches,
    newWorktreeBase: override?.newWorktreeBase ?? settings.newWorktreeBase,
    worktreeSubmodules: override?.worktreeSubmodules ?? settings.worktreeSubmodules,
    reviewModelSelection:
      override && isSourceControlProjectOverrideFieldSet(override, "reviewModelSelection")
        ? (override.reviewModelSelection ?? null)
        : settings.sourceControlReviewModelSelection,
    pullRequestAutoFixDefault:
      override?.pullRequestAutoFixDefault ?? settings.pullRequestAutoFixDefault,
    pullRequestAutoFixMaxRounds:
      override?.pullRequestAutoFixMaxRounds ?? settings.pullRequestAutoFixMaxRounds,
    removeAgentCreditsOnMerge:
      override?.removeAgentCreditsOnMerge ?? settings.removeAgentCreditsOnMerge,
    writingStyle: {
      mode: override?.writingStyle?.mode ?? settings.sourceControlWritingStyle.mode,
      customInstructions:
        override?.writingStyle !== undefined
          ? override.writingStyle.customInstructions
          : settings.sourceControlWritingStyle.customInstructions,
      followPrTemplates:
        override?.followPrTemplates ?? settings.sourceControlWritingStyle.followPrTemplates,
    },
    writerModelSelection:
      override && isSourceControlProjectOverrideFieldSet(override, "writerModelSelection")
        ? (override.writerModelSelection ?? null)
        : settings.sourceControlWriterModelSelection,
    agentGitBlockCommitsIn: normalizeAgentGitBlockedScopes(
      override && isSourceControlProjectOverrideFieldSet(override, "agentGitBlockCommitsIn")
        ? override.agentGitBlockCommitsIn
        : settings.agentGitBlockCommitsIn,
    ),
    agentGitBlockPushIn: normalizeAgentGitBlockedScopes(
      override && isSourceControlProjectOverrideFieldSet(override, "agentGitBlockPushIn")
        ? override.agentGitBlockPushIn
        : settings.agentGitBlockPushIn,
    ),
    agentGitBlockPullRequestsIn: normalizeAgentGitBlockedScopes(
      override && isSourceControlProjectOverrideFieldSet(override, "agentGitBlockPullRequestsIn")
        ? override.agentGitBlockPullRequestsIn
        : settings.agentGitBlockPullRequestsIn,
    ),
    agentGitBlockForcePushIn: normalizeAgentGitBlockedScopes(
      override && isSourceControlProjectOverrideFieldSet(override, "agentGitBlockForcePushIn")
        ? override.agentGitBlockForcePushIn
        : settings.agentGitBlockForcePushIn,
    ),
    agentGitBlockAiTrailers:
      override && isSourceControlProjectOverrideFieldSet(override, "agentGitBlockAiTrailers")
        ? override.agentGitBlockAiTrailers === true
        : settings.agentGitBlockAiTrailers,
  };
}

export function buildSourceControlProjectOverridePatch(
  projectId: ProjectId,
  patch: SourceControlProjectOverridePatch | null,
): Pick<ServerSettingsPatch, "sourceControlProjectOverrides"> {
  return {
    sourceControlProjectOverrides: {
      [projectId]: patch,
    },
  };
}
