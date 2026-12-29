import { parseScopedThreadKey, scopedThreadKey } from "@threadlines/client-runtime";
import type {
  EnvironmentId,
  MessageId,
  OrchestrationThread,
  ScopedThreadRef,
  ThreadId,
} from "@threadlines/contracts";
import {
  adoptStoredComposerDrafts,
  composerDraftHasUserContent,
  finishDraftSend,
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

type RefreshThread = (environmentId: EnvironmentId, threadId: ThreadId) => void;

// The snapshot taken while another tab was sending can be stale when its lock is released.
export function waitForDraftSend(send: DraftSend, refresh: RefreshThread) {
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
