/**
 * Unsent messages to spawned agents, one per agent, and the sends still in
 * flight.
 *
 * The agents panel keys its inspector by agent, so switching to a sibling
 * remounts the composer. Keeping the text and the pending send here, outside
 * the component, means a message half-typed to one agent is still there after
 * a look at another, a send that is still going stays disabled when you come
 * back to it, and a send that lands only clears the text it sent. Drafts live
 * for the session only.
 */

const drafts = new Map<string, string>();
const pending = new Map<string, string>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

/** For `useSyncExternalStore`. */
export function subscribeSubagentDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** One agent's draft slot. `agentId` is the id its transcript and sends use. */
export function subagentDraftKey(environmentId: string, threadId: string, agentId: string): string {
  return `${environmentId}:${threadId}:${agentId}`;
}

export function getSubagentDraft(key: string): string {
  return drafts.get(key) ?? "";
}

/** Stores the draft, or forgets it once the field is empty. */
export function setSubagentDraft(key: string, text: string): void {
  if (text.length === 0) {
    drafts.delete(key);
  } else {
    drafts.set(key, text);
  }
  notify();
}

export function isSubagentSendPending(key: string): boolean {
  return pending.has(key);
}

/** Marks `text` as on its way to the agent. */
export function beginSubagentSend(key: string, text: string): void {
  pending.set(key, text);
  notify();
}

/**
 * Settles the send. When it went through, the draft is cleared only if it
 * still holds what was sent: anything typed since is a new message.
 */
export function finishSubagentSend(key: string, delivered: boolean): void {
  const sent = pending.get(key);
  pending.delete(key);
  if (delivered && sent !== undefined && getSubagentDraft(key) === sent) {
    drafts.delete(key);
  }
  notify();
}

export function resetSubagentDraftsForTests(): void {
  drafts.clear();
  pending.clear();
  notify();
}
