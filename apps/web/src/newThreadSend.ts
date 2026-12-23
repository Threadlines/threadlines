import { useEffect, useEffectEvent } from "react";
import { create } from "zustand";

import { type DraftId, useComposerDraftStore } from "./composerDraftStore";

/**
 * A first message sent from outside the chat (the start screen).
 *
 * The words go into the new thread's draft, and the ChatView that opens on it
 * sends them the way its own Send button does, so sign-in, titles and errors
 * work as in any other chat. If it can't send, the words are still in the box.
 * Words changed there before the chat could send wait for its own Send button.
 *
 * A request is answered once. Whoever takes it removes it in the same step, so
 * a second mount (React's Strict Mode, a route that remounts) finds nothing.
 */
interface NewThreadSendState {
  readonly request: {
    readonly draftId: DraftId;
    readonly prompt: string;
    readonly askedAt: number;
  } | null;
}

const useNewThreadSendStore = create<NewThreadSendState>()(() => ({ request: null }));

/**
 * A request nobody could answer in this time is dropped: someone who left and
 * comes back to the draft later must find their words, not send them. Longer
 * than the first Git status of a slow repository can take.
 */
export const NEW_THREAD_SEND_TIMEOUT_MS = 60_000;

/** Asks the chat of `draftId` to send `prompt`, which its draft holds, once it is on screen. */
export function requestNewThreadSend(draftId: DraftId, prompt: string): void {
  useNewThreadSendStore.setState({ request: { draftId, prompt, askedAt: Date.now() } });
}

/** The words to send, or null when there is nothing (left) to send. */
function takeRequest(draftId: DraftId): string | null {
  const { request } = useNewThreadSendStore.getState();
  if (request?.draftId !== draftId) return null;
  useNewThreadSendStore.setState({ request: null });
  if (Date.now() - request.askedAt >= NEW_THREAD_SEND_TIMEOUT_MS) return null;
  const held = useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt;
  return held?.trim() === request.prompt.trim() ? request.prompt : null;
}

/** Runs `send` once for a request naming `draftId`, as soon as the chat is `ready` to. */
export function useNewThreadSend(input: {
  readonly draftId: DraftId | null;
  readonly ready: boolean;
  readonly send: (prompt: string) => void;
}): void {
  const { draftId, ready } = input;
  const isAsked = useNewThreadSendStore(
    (state) => draftId !== null && state.request?.draftId === draftId,
  );
  const answer = useEffectEvent(() => {
    const prompt = draftId === null ? null : takeRequest(draftId);
    if (prompt !== null) input.send(prompt);
  });
  useEffect(() => {
    if (isAsked && ready) answer();
  }, [isAsked, ready]);
}
