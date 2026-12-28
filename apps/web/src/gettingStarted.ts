/**
 * A new install's first weeks: what is offered after the first answer, the
 * short list in the sidebar, and the way back into its threads on a later day.
 *
 * Only an install whose first message is sent from this device gets any of it
 * (`startGettingStarted`), and it ends after `GETTING_STARTED_DAYS`. The record is in
 * this device's settings (ClientSettings.gettingStarted), where two windows'
 * changes are merged.
 *
 * @module gettingStarted
 */
import type {
  EnvironmentId,
  FirstChatSuggestion,
  GettingStartedStep,
  ScopedThreadRef,
  SetupTelemetryEvent,
} from "@threadlines/contracts";
import type { GettingStarted } from "@threadlines/contracts/settings";
import { useMemo } from "react";

import { readEnvironmentApi } from "./environmentApi";
import { readPrimaryEnvironmentDescriptor } from "./environments/primary";
import { useSavedEnvironmentRegistryStore } from "./environments/runtime";
import { useLocalDayStartMs } from "./hooks/useLocalDayStartMs";
import {
  getClientSettings,
  updateClientSettingsAndPersist,
  useClientSettingsHydrated,
  useSettings,
} from "./hooks/useSettings";
import { formatLocalCalendarDay } from "./lib/githubStarPrompt.logic";
import { readLocalApi } from "./localApi";
import { useStore } from "./store";
import type { SidebarThreadSummary } from "./types";

/** How long it lasts, the first day included. */
export const GETTING_STARTED_DAYS = 14;

/** What the user can close for good. */
export type GettingStartedPart = "next_steps" | "list" | "schedule_tip";

/** The short list, in order. */
export const GETTING_STARTED_STEPS: ReadonlyArray<GettingStartedStep> = [
  "answer",
  "second_agent",
  "another_thread",
  "phone",
];

/** A local calendar day as midnight UTC, so days subtract without a clock change in between. */
const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`) / 86_400_000;

export function isGettingStartedActive(record: GettingStarted, today: string): boolean {
  const age = dayNumber(today) - dayNumber(record.startedDay);
  return age >= 0 && age < GETTING_STARTED_DAYS;
}

/** Whether this launch is the first on a later day than the last one. */
export function isFirstLaunchOfLaterDay(
  record: GettingStarted | undefined,
  today: string,
): boolean {
  return record !== undefined && isGettingStartedActive(record, today) && record.lastDay < today;
}

export interface NextStepFollowUp {
  readonly label: string;
  readonly prompt: string;
}

/**
 * What to offer after the answer to a suggested first message. Null for a
 * message the user wrote: its answer could be about anything.
 */
export function followUpFor(input: {
  readonly suggestion: FirstChatSuggestion | null;
  readonly changedFiles: boolean;
}): NextStepFollowUp | null {
  if (input.suggestion === null) return null;
  if (input.changedFiles) {
    return {
      label: "Test the change",
      prompt: "Test the change and tell me what you checked.",
    };
  }
  switch (input.suggestion) {
    case "explain_project":
      return { label: "Find a small bug", prompt: "Find a small bug and show me the fix." };
    case "review_recent_changes":
      return { label: "Fix what you found", prompt: "Fix what you found." };
    case "find_small_bug":
      return { label: "Apply the fix", prompt: "Apply the fix." };
    case "what_can_you_help_with":
      return { label: "Suggest a coding project", prompt: "Suggest a coding project." };
    case "suggest_coding_project":
      return {
        label: "Plan the first step",
        prompt: "Plan the first step. Ask me anything you need to know.",
      };
    case "plan_new_project":
      return { label: "Build the first step", prompt: "Build the first step." };
    case "make_web_page":
      return { label: "Build it now", prompt: "Build it now." };
  }
}

/** What the second agent is asked. The last answer is already in the thread it joins. */
export const CHECK_ANSWER_PROMPT =
  "Check the last answer. Say if anything is wrong or missing. Don't change any files.";

type ThreadForSteps = Pick<
  SidebarThreadSummary,
  | "latestTurn"
  | "latestUserMessageAt"
  | "session"
  | "participants"
  | "parentThreadId"
  | "scheduledRun"
>;

/**
 * Whether an added agent finished the last turn. The thread is already the
 * agent's while it starts, and stays so when it fails to: the last turn is then
 * still the one before. A failed start leaves its error; a turn clears it.
 */
function addedAgentAnswered({ latestTurn, participants, session }: ThreadForSteps): boolean {
  const agent = participants?.find(({ id }) => id === session?.participantId);
  return (
    agent !== undefined &&
    session?.orchestrationStatus !== "starting" &&
    session?.lastError === undefined &&
    latestTurn?.state === "completed" &&
    latestTurn.requestedAt >= agent.joinedAt
  );
}

/** The steps the threads show are done. The phone's comes from the computer's devices. */
export function stepsDoneByThreads(
  threads: ReadonlyArray<ThreadForSteps>,
): ReadonlyArray<GettingStartedStep> {
  const own = threads.filter(
    (thread) =>
      thread.latestUserMessageAt !== null &&
      (thread.parentThreadId ?? null) === null &&
      (thread.scheduledRun ?? null) === null,
  );
  const steps: GettingStartedStep[] = [];
  const answered = own.filter((thread) => thread.latestTurn?.state === "completed");
  if (answered.length > 0) steps.push("answer");
  if (answered.some(addedAgentAnswered)) steps.push("second_agent");
  if (own.length > 1) steps.push("another_thread");
  return steps;
}

// ── The record ─────────────────────────────────────────────────

function update(change: (record: GettingStarted) => GettingStarted): void {
  const current = getClientSettings().gettingStarted;
  if (current === undefined) return;
  const next = change(current);
  if (next === current) return;
  // Not saved: it still holds until the app closes.
  void updateClientSettingsAndPersist({ gettingStarted: next }).catch(() => {});
}

export const today = (): string => formatLocalCalendarDay(new Date());

export function markStepsDone(steps: ReadonlyArray<GettingStartedStep>): void {
  update((record) => {
    const added = steps.filter((step) => !record.done.includes(step));
    if (added.length === 0) return record;
    for (const step of added) recordNextStep({ kind: "next_steps_list_step_done", step });
    return { ...record, done: [...record.done, ...added] };
  });
}

export function closeGettingStarted(part: GettingStartedPart): void {
  update((record) =>
    record.closed.includes(part) ? record : { ...record, closed: [...record.closed, part] },
  );
}

export function noteOpenedOn(day: string): void {
  update((record) => (record.lastDay >= day ? record : { ...record, lastDay: day }));
}

/**
 * Starts it, once the install's first message is on its way. It asks every
 * computer this app knows for its archived threads too: someone who archived
 * everything is not new. When one can't be read, nothing starts.
 */
export async function startGettingStarted(threadRef: ScopedThreadRef): Promise<void> {
  if (getClientSettings().gettingStarted !== undefined) return;
  try {
    const { environmentStateById } = useStore.getState();
    const savedComputers = useSavedEnvironmentRegistryStore.getState().byId;
    const threads = await Promise.all(
      [...new Set([...Object.keys(environmentStateById), ...Object.keys(savedComputers)])].map(
        async (id) => {
          const environment = environmentStateById[id as EnvironmentId];
          const api = readEnvironmentApi(id as EnvironmentId);
          if (!api || environment?.bootstrapComplete !== true) {
            throw new Error("A computer's threads aren't loaded.");
          }
          const archived = await api.orchestration.getArchivedShellSnapshot();
          return [...Object.values(environment.sidebarThreadSummaryById), ...archived.threads];
        },
      ),
    );
    const hasOlderMessage = threads
      .flat()
      .some((thread) => thread.id !== threadRef.threadId && thread.latestUserMessageAt !== null);
    if (hasOlderMessage) return;
    const day = today();
    await updateClientSettingsAndPersist({
      gettingStarted: {
        startedDay: day,
        lastDay: day,
        environmentId: threadRef.environmentId,
        threadId: threadRef.threadId,
        done: [],
        closed: [],
      },
    });
  } catch {
    // A new install without its first steps still works.
  }
}

/** The record while it lasts; null on every other install, and until settings are read. */
export function useGettingStarted(): GettingStarted | null {
  const hydrated = useClientSettingsHydrated();
  const record = useSettings((settings) => settings.gettingStarted);
  const dayStartMs = useLocalDayStartMs();
  return useMemo(
    () =>
      hydrated &&
      record !== undefined &&
      isGettingStartedActive(record, formatLocalCalendarDay(new Date(dayStartMs)))
        ? record
        : null,
    [dayStartMs, hydrated, record],
  );
}

// ── Anonymous counts (docs/telemetry.md) ───────────────────────

type NextStepEvent = Extract<
  SetupTelemetryEvent,
  { readonly kind: `next_steps_${string}` | `pick_up_${string}` }
>;

/** Each thing shown counts once while the app is open. */
const shownKinds = new Set<NextStepEvent["kind"]>();

export function resetGettingStartedForTests(): void {
  shownKinds.clear();
}

export function recordNextStep(event: NextStepEvent): void {
  if (readPrimaryEnvironmentDescriptor()?.capabilities.nextStepsTelemetry !== true) return;
  if (event.kind === "next_steps_shown" || event.kind === "pick_up_shown") {
    if (shownKinds.has(event.kind)) return;
    shownKinds.add(event.kind);
  }
  void readLocalApi()
    ?.server.recordSetupEvent(event)
    .catch(() => {});
}
