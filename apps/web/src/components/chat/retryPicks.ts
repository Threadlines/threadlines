/**
 * The account picked for each chat's Retry, kept on this device until Retry has used it. The
 * message box's draft comes back after a reload too, but it can predate the failure or Stop, or
 * follow an automatic switch, so it can't say that its account was picked for the Retry.
 *
 * @module retryPicks
 */
import {
  type MessageId,
  type ModelSelection,
  type OrchestrationSession,
  RetryAccountPick,
} from "@threadlines/contracts";
import { isRetryPickCurrent } from "@threadlines/shared/usageAccountSelection";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

import { getLocalStorageItem, setLocalStorageItem } from "../../hooks/useLocalStorage";

export const RETRY_PICKS_STORAGE_KEY = "threadlines:retry-picks:v1";
/** A pick stays behind when its chat goes on without Retry. The oldest go first. */
const MAX_SAVED_PICKS = 100;

const RetryPicks = Schema.Record(Schema.String, RetryAccountPick);

/** This tab's picks. They count even if storage is full or another tab saved a different one. */
const ownPicks = new Map<string, RetryAccountPick>();

function readSaved(): typeof RetryPicks.Type {
  try {
    return getLocalStorageItem(RETRY_PICKS_STORAGE_KEY, RetryPicks) ?? {};
  } catch {
    return {};
  }
}

function writeSaved(threadKey: string, pick?: RetryAccountPick): void {
  const others = Object.entries(readSaved()).filter(([key]) => key !== threadKey);
  const picks = pick ? [...others, [threadKey, pick] as const] : others;
  try {
    setLocalStorageItem(
      RETRY_PICKS_STORAGE_KEY,
      Object.fromEntries(picks.slice(-MAX_SAVED_PICKS)),
      RetryPicks,
    );
  } catch {
    // The pick then lasts until a reload.
  }
}

/** The pick behind what the message box shows, if it was made for the message Retry sends again. */
export function currentRetryPick(
  threadKey: string,
  shown: ModelSelection | null | undefined,
  session: Partial<Pick<OrchestrationSession, "lastError" | "lastErrorAt">> | null | undefined,
  messageId: MessageId | null,
): RetryAccountPick | null {
  return (
    [ownPicks.get(threadKey), readSaved()[threadKey]].find(
      (pick) =>
        pick &&
        pick.instanceId === shown?.instanceId &&
        pick.model === shown.model &&
        isRetryPickCurrent(pick, session, messageId),
    ) ?? null
  );
}

export function saveRetryPick(threadKey: string, pick: RetryAccountPick): void {
  ownPicks.set(threadKey, pick);
  writeSaved(threadKey, pick);
}

/** Forgets the chat's pick. With `used`, a different one made since then stays. */
export function forgetRetryPick(threadKey: string, used?: RetryAccountPick): void {
  const goes = (pick: RetryAccountPick | undefined) =>
    pick !== undefined && (used === undefined || Equal.equals(pick, used));
  if (goes(ownPicks.get(threadKey))) ownPicks.delete(threadKey);
  if (goes(readSaved()[threadKey])) writeSaved(threadKey);
}
