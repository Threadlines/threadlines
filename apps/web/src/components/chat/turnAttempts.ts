/** What a turn that failed, and the Retry after it, leave in the chat. */
import type { TurnId } from "@threadlines/contracts";

import type { TimelineEntry, WorkLogEntry } from "../../session-logic";
import { isBackgroundCommandEnd, showsPanel } from "./activitySteps";
import { feedStep, isRestartStop } from "./feedSteps";

/** An error of the agent's own, as opposed to a step of its that failed. */
export function isAgentError(entry: WorkLogEntry): boolean {
  return (
    entry.tone === "error" &&
    entry.itemType === undefined &&
    entry.command === undefined &&
    !isBackgroundCommandEnd(entry)
  );
}

/** Whether a step is work, and not only a way to show a panel. */
export function isOwnWork(entry: WorkLogEntry): boolean {
  return feedStep(entry) !== null && !isBackgroundCommandEnd(entry) && !showsPanel(entry);
}

/** Counts the times the agent's model had changed by `at`. */
export type ModelChanges = (at: string | null) => number;

const NO_MODEL_CHANGES: ModelChanges = () => 0;

/** Without a message of yours in between, only a Retry changes the model, and
 *  what it did goes under a name of its own. */
export function readModelChanges(entries: ReadonlyArray<TimelineEntry>): ModelChanges {
  const changedAt: number[] = [];
  let latest: string | null = null;
  for (const entry of entries) {
    if (entry.kind !== "work" || entry.entry.providerLifecyclePhase !== "preparing") continue;
    const model = entry.entry.sentTo?.modelSelection.model;
    if (model === undefined) continue;
    if (latest !== null && model !== latest) changedAt.push(Date.parse(entry.createdAt));
    latest = model;
  }
  if (changedAt.length === 0) return NO_MODEL_CHANGES;
  return (at) => {
    if (at === null) return changedAt.length;
    const time = Date.parse(at);
    return changedAt.filter((changed) => changed <= time).length;
  };
}

/** Errors a Retry on the same model ran into again. Only the newest shows. Once
 *  other agents have spoken, a send no longer says which model it went to
 *  (collectErrorSends), so from there every error stays. */
export function repeatedErrorIds(
  entries: ReadonlyArray<TimelineEntry>,
  modelChanges: ModelChanges,
): ReadonlySet<string> {
  const repeated = new Set<string>();
  /** Errors below the Retry being passed, and those since. */
  let retried = new Set<string>();
  let since = new Set<string>();
  const joined = entries.findIndex(
    (entry) => entry.kind === "message" && entry.message.participantId !== undefined,
  );
  for (let index = (joined === -1 ? entries.length : joined) - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.kind === "message" && entry.message.role === "user") {
      retried = new Set();
      since = new Set();
    } else if (entry.kind === "work" && entry.entry.providerLifecyclePhase === "preparing") {
      for (const error of since) retried.add(error);
      since = new Set();
    } else if (entry.kind === "work" && isAgentError(entry.entry)) {
      const { label, detail } = entry.entry;
      const error = JSON.stringify([modelChanges(entry.createdAt), label, detail]);
      if (retried.has(error)) repeated.add(entry.id);
      else since.add(error);
    }
  }
  return repeated;
}

/** Turns that worked on after their last words and then stopped on an error,
 *  so those words introduce the work and are no answer. */
export function readCutShortTurns(entries: ReadonlyArray<TimelineEntry>): ReadonlySet<TurnId> {
  const cutShort = new Set<TurnId>();
  let spoke: TurnId | null = null;
  let workedOn = false;
  for (const entry of entries) {
    if (entry.kind === "message") {
      if (entry.message.sideTurnId !== undefined) continue;
      spoke = entry.message.role === "assistant" ? (entry.message.turnId ?? null) : null;
      workedOn = false;
      if (spoke !== null) cutShort.delete(spoke);
    } else if (entry.kind === "work" && spoke !== null) {
      const { entry: step } = entry;
      if (step.activityKind === "runtime.error" || isRestartStop(step)) {
        if (workedOn) cutShort.add(spoke);
      } else if (step.turnId === spoke && isOwnWork(step)) {
        workedOn = true;
      }
    }
  }
  return cutShort;
}
