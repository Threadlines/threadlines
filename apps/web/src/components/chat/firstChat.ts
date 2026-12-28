/**
 * The chat a new install opens after setup, before anyone has sent a message:
 * the suggested first messages, and the anonymous steps that say how far
 * people get (docs/telemetry.md). A step is a name, never the words, and the
 * steps end for good with the first message.
 *
 * @module firstChat
 */
import type {
  EnvironmentId,
  FirstChatSuggestion,
  ServerProvider,
  SetupTelemetryEvent,
} from "@threadlines/contracts";
import { useQuery } from "@tanstack/react-query";
import * as Schema from "effect/Schema";
import { useEffect } from "react";

import { type ComposerThreadTarget, useComposerDraftStore } from "../../composerDraftStore";
import {
  readPrimaryEnvironmentDescriptor,
  usePrimaryEnvironmentDescriptor,
} from "../../environments/primary";
import { getLocalStorageItem, setLocalStorageItem } from "../../hooks/useLocalStorage";
import { projectSearchEntriesQueryOptions } from "../../lib/projectReactQuery";
import { readLocalApi } from "../../localApi";
import { selectHasUserMessage, selectIsFirstChat, useStore } from "../../store";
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
  { id: "find_small_bug", text: "Find a small bug and show me the fix" },
];
/** For a folder with nothing in it yet: there is no code to explain or fix. */
const EMPTY_PROJECT_PROMPTS: ReadonlyArray<StarterPrompt> = [
  { id: "plan_new_project", text: "Help me plan a new project" },
  { id: "make_web_page", text: "Make a simple web page" },
  { id: "suggest_coding_project", text: "Suggest a coding project" },
];

export function starterPrompts(
  isGeneralChat: boolean,
  /** False once the project's folder is known to hold no repository, so no changes to review. */
  hasRepository = true,
  /** True once the project's folder is known to hold no files. */
  isEmpty = false,
): ReadonlyArray<StarterPrompt> {
  if (isGeneralChat) return GENERAL_CHAT_PROMPTS;
  if (isEmpty) return EMPTY_PROJECT_PROMPTS;
  return hasRepository
    ? PROJECT_PROMPTS
    : PROJECT_PROMPTS.filter((prompt) => prompt.id !== "review_recent_changes");
}

/** Whether a project's folder is known to hold no files. No folder to read: false. */
export function useIsEmptyProject(environmentId: EnvironmentId | null, cwd: string | null) {
  const { data, isPlaceholderData } = useQuery(
    projectSearchEntriesQueryOptions({
      environmentId,
      cwd,
      query: "",
      allowEmptyQuery: true,
      limit: 1,
    }),
  );
  return !isPlaceholderData && data?.entries.length === 0;
}

/** Which suggestion a message was, if it was one. */
export function suggestionOf(text: string): FirstChatSuggestion | null {
  const sent = text.trim();
  return (
    [...PROJECT_PROMPTS, ...EMPTY_PROJECT_PROMPTS, ...GENERAL_CHAT_PROMPTS].find(
      (prompt) => prompt.text === sent,
    )?.id ?? null
  );
}

const FIRST_MESSAGE_SENT_STORAGE_KEY = "threadlines:first-message-sent:v1";

/**
 * Remembered, because the threads alone forget: archive the only conversation
 * and none of them has a message. Null until storage has been read.
 */
let firstMessageSent: boolean | null = null;

function isFirstMessageSent(): boolean {
  if (firstMessageSent === null) {
    try {
      firstMessageSent =
        getLocalStorageItem(FIRST_MESSAGE_SENT_STORAGE_KEY, Schema.Boolean) === true;
    } catch {
      firstMessageSent = false;
    }
  }
  return firstMessageSent;
}

function markFirstMessageSent(): void {
  firstMessageSent = true;
  try {
    setLocalStorageItem(FIRST_MESSAGE_SENT_STORAGE_KEY, true, Schema.Boolean);
  } catch {
    // Remembered until the app closes, then.
  }
}

/** Whether a message sent now is the first anyone sent from this app, on any computer. */
export function isInstallsFirstMessage(environmentId: EnvironmentId): boolean {
  return !isFirstMessageSent() && selectIsFirstChat(useStore.getState(), environmentId);
}

type FirstChatStep = Extract<SetupTelemetryEvent, { readonly kind: `first_chat_${string}` }>;

/** Each step counts once while the app is open, however often it happens. */
const recordedSteps = new Set<FirstChatStep["kind"]>();

export function resetFirstChatStepsForTests(): void {
  recordedSteps.clear();
  firstMessageSent = null;
}

/** Records a step of the first chat; nothing once a message has been sent. */
export function recordFirstChatStep(environmentId: EnvironmentId, step: FirstChatStep): void {
  if (recordedSteps.has(step.kind) || isFirstMessageSent()) return;
  if (readPrimaryEnvironmentDescriptor()?.capabilities.firstChatTelemetry !== true) return;
  if (!selectIsFirstChat(useStore.getState(), environmentId)) return;
  recordedSteps.add(step.kind);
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
    usePrimaryEnvironmentDescriptor()?.capabilities.firstChatTelemetry === true &&
    !isFirstMessageSent();
  // A chat that is about to give way to setup was never seen.
  const setupDone = useFirstRunSetupGate(useSetupEnvironmentId()) === "done";
  const isFirstChat = useStore(
    (state) => canRecord && isEmptyChat && setupDone && selectIsFirstChat(state, environmentId),
  );
  const hasUserMessage = useStore((state) => canRecord && selectHasUserMessage(state));
  const agents = agentsState(providers);

  useEffect(() => {
    if (hasUserMessage) markFirstMessageSent();
  }, [hasUserMessage]);
  useEffect(() => {
    if (!isFirstChat) return;
    recordFirstChatStep(environmentId, {
      kind: "first_chat_shown",
      destination: isGeneralChat ? "general_chat" : "folder",
      agents,
    });
  }, [agents, environmentId, isFirstChat, isGeneralChat]);
  // Watched here rather than selected, so writing doesn't redraw the chat.
  useEffect(() => {
    if (!isFirstChat) return;
    const readPrompt = () =>
      useComposerDraftStore.getState().getComposerDraft(composerTarget)?.prompt.trim() ?? "";
    // Not typed: words the draft opened with (an issue's text), and a clicked
    // suggestion, which passes through the box and is its own step.
    const untyped = new Set(["", readPrompt()]);
    return useComposerDraftStore.subscribe(() => {
      const prompt = readPrompt();
      if (!untyped.has(prompt) && suggestionOf(prompt) === null) {
        recordFirstChatStep(environmentId, { kind: "first_chat_typing_started" });
      }
    });
  }, [composerTarget, environmentId, isFirstChat]);
}
