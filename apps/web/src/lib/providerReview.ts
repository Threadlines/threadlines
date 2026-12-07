import {
  DEFAULT_MODEL_BY_PROVIDER,
  defaultInstanceIdForDriver,
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  type ServerProvider,
  type ThreadBootstrapCreateThread,
} from "@threadlines/contracts";
import type { UnifiedSettings } from "@threadlines/contracts/settings";
import { createModelSelection } from "@threadlines/shared/model";
import { areFilesystemPathsEqual } from "@threadlines/shared/path";

import { type ComposerThreadDraftState, type DraftSessionState } from "../composerDraftStore";
import { getComposerProviderState } from "../components/chat/composerProviderState";
import {
  getAppModelOptionsForInstance,
  resolveAppModelSelectionForInstance,
} from "../modelSelection";
import { deriveProviderInstanceEntries, type ProviderInstanceEntry } from "../providerInstances";
import type { Project, Thread } from "../types";
import { ownAgentSession } from "../rooms";

const CODEX_DRIVER = ProviderDriverKind.make("codex");

export type ProviderReviewThreadBootstrap = Omit<
  ThreadBootstrapCreateThread,
  "createdAt" | "title"
>;

export interface ProviderReviewContext {
  readonly modelSelection: ModelSelection;
  /**
   * Non-null only when the computer's configured default review agent matches
   * an exact ready, selectable provider instance and model on this computer.
   * When set, starting a review can skip the picker dialog safely.
   */
  readonly defaultReviewModelSelection: ModelSelection | null;
  readonly runtimeMode: ThreadBootstrapCreateThread["runtimeMode"];
  readonly providerDriver: ProviderDriverKind | null;
  readonly providerLabel: string;
  readonly unavailableReason: string | null;
  readonly bootstrap: ProviderReviewThreadBootstrap | null;
  readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
}

export type ProviderReviewThread = Pick<
  Thread,
  | "projectId"
  | "modelSelection"
  | "runtimeMode"
  | "interactionMode"
  | "branch"
  | "worktreePath"
  | "session"
>;

export function resolveProviderReviewContext(input: {
  readonly thread: ProviderReviewThread | null | undefined;
  readonly draftSession: DraftSessionState | null | undefined;
  readonly composerDraft:
    | Pick<
        ComposerThreadDraftState,
        "activeProvider" | "modelSelectionByProvider" | "runtimeMode" | "interactionMode"
      >
    | null
    | undefined;
  readonly project: Pick<Project, "defaultModelSelection"> | null | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: UnifiedSettings;
  /** True when the target server advertises `multiProviderReview` and accepts prompt-backed reviews. */
  readonly allowAllProviders?: boolean;
  /**
   * True when the target server understands `worktreeOrigin: { kind: "existing" }`
   * (`worktreePickup` or `multiProviderReview`). Older servers reject that value.
   */
  readonly allowExistingWorktreeOrigin?: boolean;
  /** Resolved working directory shown in Source Control (including observed `effectiveCwd`). */
  readonly targetCwd?: string | null;
  /** Project workspace root for distinguishing main checkout from a reused worktree. */
  readonly projectCwd?: string | null;
  /** Configured default code review agent on the target computer, or null for "Ask each time". */
  readonly preferredReviewModelSelection?: ModelSelection | null;
}): ProviderReviewContext {
  const allowAllProviders = input.allowAllProviders === true;
  const allowExistingWorktreeOrigin = input.allowExistingWorktreeOrigin ?? allowAllProviders;
  // A review runs on the thread's own agent.
  const session = ownAgentSession(input.thread);
  const allProviderInstanceEntries = deriveProviderInstanceEntries(input.providers);
  const providerInstanceEntries = allowAllProviders
    ? allProviderInstanceEntries
    : allProviderInstanceEntries.filter((entry) => entry.driverKind === CODEX_DRIVER);
  const readyProviderEntries = providerInstanceEntries.filter(
    (entry) => entry.enabled && entry.installed && entry.isAvailable && entry.status === "ready",
  );
  const selectableProviderEntries = allowAllProviders
    ? readyProviderEntries.filter((entry) => entry.models.length > 0)
    : readyProviderEntries;
  const preferredReview = input.preferredReviewModelSelection ?? null;
  const exactPreferredEntry =
    preferredReview !== null
      ? selectableProviderEntries.find((entry) => entry.instanceId === preferredReview.instanceId)
      : undefined;
  const exactPreferredModelAvailable =
    preferredReview !== null &&
    exactPreferredEntry !== undefined &&
    getAppModelOptionsForInstance(input.settings, exactPreferredEntry).some(
      (option) => option.slug === preferredReview.model,
    );
  const defaultReviewModelSelection =
    preferredReview !== null && exactPreferredEntry !== undefined && exactPreferredModelAvailable
      ? createModelSelection(
          exactPreferredEntry.instanceId,
          preferredReview.model,
          getComposerProviderState({
            provider: exactPreferredEntry.driverKind,
            model: preferredReview.model,
            models: exactPreferredEntry.models,
            prompt: "",
            modelOptions: preferredReview.options,
          }).modelOptionsForDispatch,
        )
      : null;

  const sessionInstanceId = session
    ? allowAllProviders || session.provider === CODEX_DRIVER
      ? (session.providerInstanceId ??
        (session.provider !== null ? defaultInstanceIdForDriver(session.provider) : null))
      : null
    : null;
  const selectedInstanceIdCandidates = [
    defaultReviewModelSelection?.instanceId,
    input.composerDraft?.activeProvider,
    sessionInstanceId,
    input.thread?.modelSelection.instanceId,
    input.project?.defaultModelSelection?.instanceId,
    defaultInstanceIdForDriver(CODEX_DRIVER),
  ];
  const providerEntry =
    selectedInstanceIdCandidates
      .map((instanceId) =>
        selectableProviderEntries.find((entry) => entry.instanceId === instanceId),
      )
      .find((entry) => entry !== undefined) ??
    selectableProviderEntries[0] ??
    readyProviderEntries[0];
  const resolvedDriverKind = providerEntry?.driverKind ?? CODEX_DRIVER;
  const selectedInstanceId =
    providerEntry?.instanceId ?? defaultInstanceIdForDriver(resolvedDriverKind);
  const legacyInstanceId = ProviderInstanceId.make(resolvedDriverKind);
  const optionSource =
    (defaultReviewModelSelection?.instanceId === selectedInstanceId
      ? defaultReviewModelSelection
      : undefined) ??
    input.composerDraft?.modelSelectionByProvider[selectedInstanceId] ??
    input.composerDraft?.modelSelectionByProvider[legacyInstanceId] ??
    (input.thread?.modelSelection.instanceId === selectedInstanceId
      ? input.thread.modelSelection
      : undefined) ??
    (input.project?.defaultModelSelection?.instanceId === selectedInstanceId
      ? input.project.defaultModelSelection
      : undefined);
  const selectedModel =
    resolveAppModelSelectionForInstance(
      selectedInstanceId,
      input.settings,
      input.providers,
      optionSource?.model,
    ) ??
    optionSource?.model ??
    DEFAULT_MODEL_BY_PROVIDER[resolvedDriverKind] ??
    providerEntry?.models[0]?.slug ??
    "gpt-5.4";
  const selectedProviderState = getComposerProviderState({
    provider: resolvedDriverKind,
    model: selectedModel,
    models: providerEntry?.models ?? [],
    prompt: "",
    modelOptions: optionSource?.options,
  });
  const modelSelection = createModelSelection(
    selectedInstanceId,
    selectedModel,
    selectedProviderState.modelOptionsForDispatch,
  );
  const inheritedRuntimeMode =
    input.composerDraft?.runtimeMode ??
    input.draftSession?.runtimeMode ??
    input.thread?.runtimeMode ??
    "full-access";
  // Non-Codex prompt-backed reviews always start supervised so a review turn
  // never edits the checkout without approval.
  const runtimeMode =
    resolvedDriverKind === CODEX_DRIVER ? inheritedRuntimeMode : ("approval-required" as const);
  const inheritedInteractionMode =
    input.composerDraft?.interactionMode ??
    input.draftSession?.interactionMode ??
    input.thread?.interactionMode ??
    "default";
  // Prompt-backed reviews always run in default mode so a plan-mode source
  // thread produces findings rather than a proposed plan.
  const interactionMode =
    resolvedDriverKind === CODEX_DRIVER ? inheritedInteractionMode : ("default" as const);
  const providerLabel =
    providerEntry?.displayName ??
    PROVIDER_DISPLAY_NAMES[resolvedDriverKind] ??
    String(selectedInstanceId);

  const unavailableReason = (() => {
    if (input.thread == null && input.draftSession == null) {
      return "Open a thread before starting a code review.";
    }
    if (input.project == null) {
      return "The current thread's project is unavailable.";
    }
    if (providerInstanceEntries.length === 0) {
      return allowAllProviders
        ? "No coding provider is configured."
        : "No Codex provider is configured.";
    }
    if (!providerEntry) {
      return allowAllProviders
        ? "No ready provider is available. Enable or sign in to a provider in Settings before starting a review."
        : "Codex is unavailable. Enable or install it before starting a review.";
    }
    if (providerEntry.models.length === 0) {
      return `${providerLabel} has no available models.`;
    }
    return null;
  })();

  const threadContext = input.thread ?? input.draftSession;
  const effectiveWorktreePath = (() => {
    if (!threadContext) {
      return null;
    }
    const targetCwd = input.targetCwd?.trim() || null;
    const projectCwd = input.projectCwd?.trim() || null;
    if (targetCwd !== null && projectCwd !== null) {
      return areFilesystemPathsEqual(targetCwd, projectCwd) ? null : targetCwd;
    }
    return threadContext.worktreePath;
  })();
  const bootstrap: ProviderReviewThreadBootstrap | null =
    threadContext && input.project
      ? {
          projectId: threadContext.projectId,
          modelSelection,
          runtimeMode,
          interactionMode,
          branch: threadContext.branch,
          worktreePath: effectiveWorktreePath,
          ...(effectiveWorktreePath !== null && allowExistingWorktreeOrigin
            ? { worktreeOrigin: { kind: "existing" as const } }
            : {}),
        }
      : null;

  return {
    modelSelection,
    defaultReviewModelSelection,
    runtimeMode,
    providerDriver: providerEntry?.driverKind ?? null,
    providerLabel,
    unavailableReason,
    bootstrap,
    providerInstanceEntries: selectableProviderEntries,
  };
}
