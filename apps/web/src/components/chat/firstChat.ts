/**
 * The chat a new install opens after setup, before anyone has sent a message:
 * the suggested first messages, and the anonymous steps that say how far
 * people get (docs/telemetry.md). A step is a name, never the words.
 *
 * @module firstChat
 */
import type {
  EnvironmentId,
  FirstChatSuggestion,
  ServerProvider,
  SetupTelemetryEvent,
} from "@threadlines/contracts";
import { useEffect } from "react";

import { type ComposerThreadTarget, useComposerDraftStore } from "../../composerDraftStore";
import {
  readPrimaryEnvironmentDescriptor,
  usePrimaryEnvironmentDescriptor,
} from "../../environments/primary";
import { readLocalApi } from "../../localApi";
import { type AppState, useStore } from "../../store";
import { isProviderReady } from "../settings/agentStatus";
import { useFirstRunSetupGate, useSetupEnvironmentId } from "../setup/firstRunGateState";

export interface StarterPrompt {
  readonly id: FirstChatSuggestion;
  readonly text: string;
}

const GENERAL_CHAT_PROMPTS: ReadonlyArray<StarterPrompt> = [
  { id: "what_can_you_help_with", text: "What can you help me with?" },
  { id: "suggest_coding_project", text: "Suggest a coding project" },
];
const PROJECT_PROMPTS: ReadonlyArray<StarterPrompt> = [
  { id: "explain_project", text: "Explain this project" },
  { id: "review_recent_changes", text: "Review recent changes" },
];

export function starterPrompts(isGeneralChat: boolean): ReadonlyArray<StarterPrompt> {
  return isGeneralChat ? GENERAL_CHAT_PROMPTS : PROJECT_PROMPTS;
}

/**
 * True once `environmentId` has loaded and no thread on any computer has a
 * message from the user. Threads alone don't count: starting Threadlines from
 * a folder opens an empty one there.
 */
export function selectIsFirstChat(state: AppState, environmentId: EnvironmentId | null): boolean {
  return (
    environmentId !== null &&
    state.environmentStateById[environmentId]?.bootstrapComplete === true &&
    Object.values(state.environmentStateById).every((environment) =>
      environment.threadIds.every(
        (threadId) => environment.sidebarThreadSummaryById[threadId]?.latestUserMessageAt == null,
      ),
    )
  );
}

type FirstChatStep = Extract<SetupTelemetryEvent, { readonly kind: `first_chat_${string}` }>;

/** Each step counts once while the app is open, however often it happens. */
const recordedSteps = new Set<string>();

export function resetFirstChatStepsForTests(): void {
  recordedSteps.clear();
}

/** Records a step of the first chat; nothing once a message has been sent. */
export function recordFirstChatStep(environmentId: EnvironmentId, step: FirstChatStep): void {
  if (readPrimaryEnvironmentDescriptor()?.capabilities.firstChatTelemetry !== true) return;
  if (!selectIsFirstChat(useStore.getState(), environmentId)) return;
  const key = step.kind === "first_chat_message_held" ? `${step.kind}:${step.reason}` : step.kind;
  if (recordedSteps.has(key)) return;
  recordedSteps.add(key);
  void readLocalApi()
    ?.server.recordSetupEvent(step)
    .catch(() => {});
}

function agentsState(providers: ReadonlyArray<ServerProvider>): "ready" | "checking" | "none" {
  if (providers.some(isProviderReady)) return "ready";
  return providers.length === 0 ||
    providers.some(
      (provider) => provider.enabled && provider.statusReason === "provider_probe_pending",
    )
    ? "checking"
    : "none";
}

/** Records that the first chat is on screen, and that someone began to write in it. */
export function useFirstChatSteps(input: {
  readonly environmentId: EnvironmentId;
  /** The chat on screen has no messages yet. */
  readonly isEmptyChat: boolean;
  readonly isGeneralChat: boolean;
  readonly composerTarget: ComposerThreadTarget;
  readonly providers: ReadonlyArray<ServerProvider>;
}): void {
  const { environmentId, isEmptyChat, isGeneralChat, composerTarget, providers } = input;
  const canRecord =
    usePrimaryEnvironmentDescriptor()?.capabilities.firstChatTelemetry === true && isEmptyChat;
  // A chat that is about to give way to setup was never seen.
  const setupDone = useFirstRunSetupGate(useSetupEnvironmentId()) === "done";
  const isFirstChat = useStore(
    (state) => canRecord && setupDone && selectIsFirstChat(state, environmentId),
  );
  // A clicked suggestion passes through the box too, and is its own step.
  const hasTyped = useComposerDraftStore((store) => {
    if (!isFirstChat) return false;
    const prompt = store.getComposerDraft(composerTarget)?.prompt.trim() ?? "";
    return prompt !== "" && !starterPrompts(isGeneralChat).some(({ text }) => text === prompt);
  });
  const agents = agentsState(providers);

  useEffect(() => {
    if (!isFirstChat) return;
    recordFirstChatStep(environmentId, {
      kind: "first_chat_shown",
      destination: isGeneralChat ? "general_chat" : "folder",
      agents,
    });
  }, [agents, environmentId, isFirstChat, isGeneralChat]);
  useEffect(() => {
    if (hasTyped) recordFirstChatStep(environmentId, { kind: "first_chat_typing_started" });
  }, [environmentId, hasTyped]);
}
