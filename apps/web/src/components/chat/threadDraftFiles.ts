/** Adding files to a thread's draft from outside its message box: a drop on its row, or a menu. */
import { scopedThreadKey } from "@threadlines/client-runtime";
import type { ScopedThreadRef } from "@threadlines/contracts";

import { saveComposerDraftAttachments } from "../../composerDraftAttachmentSave";
import {
  adoptStoredComposerDrafts,
  type ComposerThreadTarget,
  composerDraftAttachmentCount,
  ensureDraftAttachmentsHydrated,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { type DroppedFiles, loadDroppedFiles } from "../../lib/pictureDrag";
import { readComputerConfig } from "../../newThreadDefaults";
import { providerModelSupportsInputModality } from "../../providerModels";
import { selectEnvironmentState, useStore } from "../../store";
import { failureNotice, toastManager } from "../ui/toast";
import { composerAttachmentsFromFiles } from "./composerAttachmentFiles";
import { composerImageSupport } from "./composerImageSupport";

/** A save finds its list out of date when the draft changes under it, and is tried again. */
const SAVE_ATTEMPTS = 5;

/** Names a draft's message box, so its own picture dropped back on it adds nothing. */
export const draftKeyOf = (target: ComposerThreadTarget): string =>
  typeof target === "string" ? target : scopedThreadKey(target);

/** Whether the thread's model takes pictures, also for one whose message box was never open here. */
function threadAcceptsImages(threadRef: ScopedThreadRef): boolean {
  const known = composerImageSupport(scopedThreadKey(threadRef));
  if (known !== undefined) return known;
  const draft = useComposerDraftStore.getState().getComposerDraft(threadRef);
  const model =
    (draft?.activeProvider ? draft.modelSelectionByProvider[draft.activeProvider] : undefined) ??
    selectEnvironmentState(useStore.getState(), threadRef.environmentId).threadShellById[
      threadRef.threadId
    ]?.modelSelection;
  const provider = readComputerConfig(threadRef.environmentId)?.providers.find(
    ({ instanceId }) => instanceId === model?.instanceId,
  );
  return (
    provider === undefined ||
    providerModelSupportsInputModality(provider.models, model?.model, provider.driver, "image")
  );
}

/**
 * Adds files to a thread's draft, next to whatever it holds, and saves them.
 * Nothing is sent. Says why when one can't go in; answers whether any did.
 */
export async function addFilesToThreadDraft(
  threadRef: ScopedThreadRef,
  files: readonly File[],
): Promise<boolean> {
  adoptStoredComposerDrafts();
  await ensureDraftAttachmentsHydrated(threadRef);
  const draft = () => useComposerDraftStore.getState().getComposerDraft(threadRef);
  const { attachments, problems } = composerAttachmentsFromFiles(files, {
    attachmentCount: composerDraftAttachmentCount(draft()),
    acceptsImages: threadAcceptsImages(threadRef),
  });
  for (const title of problems) toastManager.add({ type: "error", title });
  if (attachments.length === 0) return false;
  useComposerDraftStore.getState().addAttachments(threadRef, attachments);
  // The draft keeps one of each file, so one it already holds adds nothing.
  if (!draft()?.attachments.some((held) => attachments.some(({ id }) => id === held.id))) {
    toastManager.add({ type: "info", title: "Already in that draft" });
    return false;
  }
  for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt += 1) {
    if ((await saveComposerDraftAttachments(threadRef).catch(() => "saved")) === "saved") break;
  }
  const unsaved = new Set(draft()?.nonPersistedAttachmentIds);
  if (attachments.some(({ id }) => unsaved.has(id))) {
    toastManager.add({
      type: "warning",
      title: "Added, but it won't survive a reload",
      description: "Local storage couldn't save it. Send the message before reloading.",
    });
  }
  return true;
}

/** Adds what a drop brought; says so when the picture can't be read. */
export async function addDropToThreadDraft(
  threadRef: ScopedThreadRef,
  dropped: DroppedFiles,
): Promise<boolean> {
  if (dropped.picture?.draftKey === scopedThreadKey(threadRef)) return false;
  let files: readonly File[];
  try {
    files = await loadDroppedFiles(dropped);
  } catch (error) {
    toastManager.add(failureNotice({ title: "Couldn't read the picture", error }));
    return false;
  }
  return addFilesToThreadDraft(threadRef, files);
}

/** Says where the files went, for a thread that isn't on screen. */
export function announceAddedToDraft(title: string, open: () => void): void {
  const noteId = toastManager.add({
    type: "success",
    title: `Added to the draft in ${title}`,
    actionProps: {
      children: "Open",
      onClick: () => {
        toastManager.close(noteId);
        open();
      },
    },
  });
}
