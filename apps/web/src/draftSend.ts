import { parseScopedThreadKey, scopedThreadKey } from "@threadlines/client-runtime";
import type {
  EnvironmentId,
  MessageId,
  OrchestrationThread,
  ScopedThreadRef,
  ThreadId,
} from "@threadlines/contracts";
import { clearComposerContent } from "./composerDraftContent";
import {
  adoptStoredComposerDrafts,
  composerDraftHasUserContent,
  collectDraftAttachmentBlobKeys,
  deleteAttachmentBlobs,
  ensureDraftAttachmentsHydrated,
  flushDraftSend,
  resolveComposerDraftKey,
  submittedContent,
  type ComposerThreadDraftState,
  sendingKey,
  unchangedDraftSend,
  useComposerDraftStore,
  type DraftSend,
} from "./composerDraftStore";

// The browser releases the sender's lock even when the tab disappears without unloading.
const active = new Set<string>();
export function holdDraftSend({ commandId }: DraftSend) {
  active.add(commandId);
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  void navigator.locks?.request(commandId, () => promise).catch(() => {});
  return () => {
    active.delete(commandId);
    release();
  };
}

// A send that may have arrived stays in the chat until its text goes back in the box.
const shown = new Map<string, () => void>();
export function keepDraftSendShown({ commandId }: DraftSend, hide: () => void) {
  shown.set(commandId, hide);
}

type RefreshThread = (environmentId: EnvironmentId, threadId: ThreadId) => void;

// The snapshot taken while another tab was sending can be stale when its lock is released.
function waitForDraftSend(send: DraftSend, refresh: RefreshThread) {
  void navigator.locks
    .request(send.commandId, () => {
      const ref = parseScopedThreadKey(send.threadKey);
      if (ref && useComposerDraftStore.getState().draftsByThreadKey[sendingKey(send)])
        refresh(ref.environmentId, ref.threadId);
    })
    .catch(() => {});
}

function recover(send: DraftSend, refresh?: RefreshThread) {
  if (active.has(send.commandId)) return;
  const restore = () => {
    adoptStoredComposerDrafts();
    finishDraftSend(send, "missing");
  };
  if (!navigator.locks) return restore();
  void navigator.locks
    .request(send.commandId, { ifAvailable: true }, (lock) => {
      if (lock) restore();
      else waitForDraftSend(send, refresh ?? restore);
    })
    .catch(restore);
}

export function checkDraftSendThreads(
  environmentId: EnvironmentId,
  threads: readonly { id: ThreadId }[],
) {
  const store = useComposerDraftStore.getState();
  for (const { send } of Object.values(store.draftsByThreadKey)) {
    const ref = send && parseScopedThreadKey(send.threadKey);
    if (!ref || !send || ref.environmentId !== environmentId) continue;
    // A worktree can still be starting on the server before its thread exists.
    if (
      store.getDraftThreadByRef(ref) &&
      !threads.some((thread) => thread.id === ref.threadId) &&
      !(send.creatingWorktree && composerDraftHasUserContent(store.getComposerDraft(ref)))
    )
      recover(send);
  }
}

export function reconcileDraftSends(
  ref: ScopedThreadRef,
  thread: Pick<OrchestrationThread, "messages" | "queuedFollowUps"> | MessageId,
  refresh?: RefreshThread,
) {
  // Prepend the newest first so two interrupted sends retain their order.
  const drafts = useComposerDraftStore.getState().draftsByThreadKey;
  for (const draft of Object.values(drafts).toReversed()) {
    const send = unchangedDraftSend(draft);
    if (!send || send.threadKey !== scopedThreadKey(ref)) continue;
    if (typeof thread === "string") {
      if (thread === send.messageId) finishDraftSend(send, "accepted");
    } else if (
      thread.messages.some((message) => message.id === send.messageId) ||
      thread.queuedFollowUps?.some((item) => item.messageId === send.messageId)
    ) {
      finishDraftSend(send, "accepted");
    } else recover(send, refresh);
  }
}

export function watchDraftSends(oldValue: string | null, refresh: RefreshThread) {
  const drafts = useComposerDraftStore.getState().draftsByThreadKey;
  for (const [key, { send }] of Object.entries(drafts)) {
    if (!send || !key.startsWith("sending/") || oldValue?.includes(JSON.stringify(key))) continue;
    waitForDraftSend(send, refresh);
  }
}

function joinDrafts(older: ComposerThreadDraftState, newer: ComposerThreadDraftState) {
  const { send: _send, submitted: _submitted, ...joined } = newer;
  joined.prompt = [older.prompt, newer.prompt].filter(Boolean).join("\n\n");
  // Each list belongs to the message, including the IDs of files still loading.
  for (const [field, items] of Object.entries(older)) {
    if (!Array.isArray(items)) continue;
    const later = newer[field as keyof ComposerThreadDraftState];
    Object.assign(joined, { [field]: items.concat(later ?? []) });
  }
  return joined;
}

export function finishDraftSend(
  send: DraftSend,
  outcome: "accepted" | "missing" | "refused",
  restored = false,
) {
  const hide = shown.get(send.commandId);
  shown.delete(send.commandId);
  if (outcome === "missing") hide?.();
  const state = useComposerDraftStore.getState();
  const ref = parseScopedThreadKey(send.threadKey);
  const key = ref && resolveComposerDraftKey(state, ref);
  if (!ref || !key) return;
  const { [sendingKey(send)]: saved, ...drafts } = state.draftsByThreadKey;
  const current = drafts[key];
  if (!saved) {
    if (
      outcome === "accepted" &&
      unchangedDraftSend(current ?? null)?.commandId === send.commandId
    ) {
      clearComposerContent(ref);
      flushDraftSend();
    }
    return;
  }
  if (outcome === "accepted" || (outcome === "refused" && !restored)) {
    deleteAttachmentBlobs(collectDraftAttachmentBlobKeys(saved));
  } else if (restored && current) {
    // The normal failure path already put back the text and cloned the previews.
    drafts[key] = {
      ...current,
      persistedAttachments: [...saved.persistedAttachments, ...current.persistedAttachments],
      persistedDrawingContexts: [
        ...saved.persistedDrawingContexts,
        ...current.persistedDrawingContexts,
      ],
      ...(outcome === "missing" ? { send, submitted: submittedContent(current) } : {}),
    };
  } else {
    drafts[key] =
      current && composerDraftHasUserContent(current) ? joinDrafts(saved, current) : saved;
  }
  useComposerDraftStore.setState({ draftsByThreadKey: drafts });
  flushDraftSend();
  if (outcome === "missing") void ensureDraftAttachmentsHydrated(ref);
}
