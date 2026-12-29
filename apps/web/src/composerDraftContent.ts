import { scopedThreadKey } from "@threadlines/client-runtime";
import type { ScopedThreadRef } from "@threadlines/contracts";
import {
  collectDraftAttachmentBlobKeys,
  composerDraftHasUserContent,
  removeDraftThreadReferences,
  deleteAttachmentBlobs,
  draftAttachmentBlobKey,
  flushDraftSend,
  resolveComposerDraftKey,
  revokeObjectPreviewUrl,
  sendingKey,
  shouldRemoveDraft,
  submittedContent,
  useComposerDraftStore,
  type ComposerThreadDraftState,
  type ComposerThreadTarget,
  type DraftSend,
} from "./composerDraftStore";

export interface StashableComposerSnapshot {
  readonly prompt: string;
  readonly attachmentIds: ReadonlyArray<string>;
  readonly terminalContextIds: ReadonlyArray<string>;
  readonly transcriptHighlightContextIds: ReadonlyArray<string>;
  readonly fileSelectionContextIds: ReadonlyArray<string>;
  readonly pickedElementContextIds: ReadonlyArray<string>;
}

export function clearComposerContent(threadRef: ComposerThreadTarget, send?: DraftSend) {
  clearDraftContent(threadRef, { includeDrawingContexts: true, ...(send ? { send } : {}) });
  if (send) flushDraftSend();
}

export function clearStashableComposerContent(
  threadRef: ComposerThreadTarget,
  snapshot: StashableComposerSnapshot,
) {
  clearDraftContent(threadRef, { includeDrawingContexts: false, snapshot });
}

/**
 * Empties the composer's content for a target. Sending clears
 * everything; stashing keeps drawings, and when given a `snapshot`,
 * removes only the captured prompt, attachments, and chips so edits made
 * while saving blobs stay intact.
 */
function clearDraftContent(
  threadRef: ComposerThreadTarget,
  options: {
    includeDrawingContexts: boolean;
    send?: DraftSend;
    snapshot?: StashableComposerSnapshot;
  },
): void {
  const threadKey = resolveComposerDraftKey(useComposerDraftStore.getState(), threadRef) ?? "";
  if (threadKey.length === 0) return;
  const { snapshot } = options;
  let removedBlobKeys: string[] = [];
  useComposerDraftStore.setState((state) => {
    const current = state.draftsByThreadKey[threadKey];
    if (!current) return state;
    const removedAttIds = snapshot ? new Set(snapshot.attachmentIds) : null;
    if (removedAttIds) {
      for (const att of current.attachments) {
        if (removedAttIds.has(att.id)) revokeObjectPreviewUrl(att.previewUrl);
      }
      removedBlobKeys = Array.from(removedAttIds, draftAttachmentBlobKey);
    } else {
      removedBlobKeys = collectDraftAttachmentBlobKeys(current);
    }
    const keepById = <T extends { id: string }>(
      items: ReadonlyArray<T>,
      dropIds?: ReadonlyArray<string>,
    ): T[] => {
      if (!dropIds) return [];
      const drop = new Set(dropIds);
      return items.filter((item) => !drop.has(item.id));
    };
    const { pastedTexts, send: _send, submitted: _submitted, ...rest } = current;
    const promptStays = snapshot !== undefined && current.prompt !== snapshot.prompt;
    const nextDraft: ComposerThreadDraftState = {
      ...rest,
      prompt: promptStays ? current.prompt : "",
      ...(promptStays && pastedTexts !== undefined ? { pastedTexts } : {}),
      attachments: removedAttIds ? current.attachments.filter((a) => !removedAttIds.has(a.id)) : [],
      nonPersistedAttachmentIds: removedAttIds
        ? current.nonPersistedAttachmentIds.filter((id) => !removedAttIds.has(id))
        : [],
      persistedAttachments: removedAttIds
        ? current.persistedAttachments.filter((a) => !removedAttIds.has(a.id))
        : [],
      hydratingAttachmentIds: removedAttIds
        ? current.hydratingAttachmentIds.filter((id) => !removedAttIds.has(id))
        : [],
      failedHydrationAttachmentIds: removedAttIds
        ? current.failedHydrationAttachmentIds.filter((id) => !removedAttIds.has(id))
        : [],
      terminalContexts: keepById(current.terminalContexts, snapshot?.terminalContextIds),
      transcriptHighlightContexts: keepById(
        current.transcriptHighlightContexts,
        snapshot?.transcriptHighlightContextIds,
      ),
      fileSelectionContexts: keepById(
        current.fileSelectionContexts,
        snapshot?.fileSelectionContextIds,
      ),
      pickedElementContexts: keepById(
        current.pickedElementContexts,
        snapshot?.pickedElementContextIds,
      ),
      ...(options.includeDrawingContexts
        ? {
            drawingContexts: [],
            persistedDrawingContexts: [],
            nonPersistedDrawingContextIds: [],
            hydratingDrawingContextIds: [],
            failedHydrationDrawingContextIds: [],
          }
        : {}),
    };
    const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
    if (options.send) {
      nextDraftsByThreadKey[sendingKey(options.send)] = {
        ...current,
        send: options.send,
        submitted: submittedContent(current),
      };
      removedBlobKeys = [];
    }
    if (shouldRemoveDraft(nextDraft)) {
      delete nextDraftsByThreadKey[threadKey];
    } else {
      nextDraftsByThreadKey[threadKey] = nextDraft;
    }
    return { draftsByThreadKey: nextDraftsByThreadKey };
  });
  if (removedBlobKeys.length > 0) {
    deleteAttachmentBlobs(removedBlobKeys);
  }
}

// The new chat takes over anything typed after its first send.
export function finalizePromotedDraftThreadByRef(threadRef: ScopedThreadRef): void {
  const threadKey = scopedThreadKey(threadRef);
  const { draftThreadsByThreadKey } = useComposerDraftStore.getState();
  for (const [draftId, { promotedTo }] of Object.entries(draftThreadsByThreadKey)) {
    if (!promotedTo || scopedThreadKey(promotedTo) !== threadKey) continue;
    useComposerDraftStore.setState((state) => {
      const { [draftId]: content, ...rest } = state.draftsByThreadKey;
      if (!content || !composerDraftHasUserContent(content)) {
        return removeDraftThreadReferences(state, draftId);
      }
      rest[threadKey] = content;
      return removeDraftThreadReferences({ ...state, draftsByThreadKey: rest }, draftId);
    });
  }
}
