/** Turns files into draft attachments, by the same rules wherever they were picked or dropped. */
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@threadlines/contracts";
import { resolveFileAttachmentType } from "@threadlines/shared/fileAttachments";

import { type ComposerAttachment, composerAttachmentFromFile } from "../../composerDraftStore";
import { randomUUID } from "../../lib/utils";

const ATTACHMENT_SIZE_LIMIT_LABEL = `${Math.round(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES / (1024 * 1024))}MB`;

/** The files that fit in one draft, and why any others don't. */
export function composerAttachmentsFromFiles(
  files: readonly File[],
  draft: { readonly attachmentCount: number; readonly acceptsImages: boolean },
): { readonly attachments: ComposerAttachment[]; readonly problems: string[] } {
  const attachments: ComposerAttachment[] = [];
  let problem: string | null = null;
  let refusedImage = false;
  for (const file of files) {
    const isImage = file.type.startsWith("image/");
    if (isImage && !draft.acceptsImages) {
      refusedImage = true;
      continue;
    }
    if (
      file.size > (isImage ? PROVIDER_SEND_TURN_MAX_IMAGE_BYTES : PROVIDER_SEND_TURN_MAX_FILE_BYTES)
    ) {
      problem = `'${file.name}' exceeds the ${ATTACHMENT_SIZE_LIMIT_LABEL} attachment limit.`;
      continue;
    }
    if (draft.attachmentCount + attachments.length >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
      problem = `You can attach up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} files per message.`;
      break;
    }
    const fileType = isImage
      ? null
      : resolveFileAttachmentType({ mimeType: file.type, fileName: file.name });
    attachments.push(
      composerAttachmentFromFile({
        id: randomUUID(),
        name: file.name || (fileType ? `file${fileType.extension}` : "image"),
        mimeType: fileType?.mimeType ?? file.type,
        sizeBytes: file.size,
        file,
      }),
    );
  }
  return {
    attachments,
    problems: [
      ...(refusedImage ? ["Selected model doesn't accept images"] : []),
      ...(problem === null ? [] : [problem]),
    ],
  };
}
