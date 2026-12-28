/**
 * All of a message that waits above the message box, opened from its line
 * there: who queued it, its words, what was attached, and when it goes.
 */
import type { EnvironmentId, ScopedThreadRef, ServerProviderSkill } from "@threadlines/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { ImageIcon } from "lucide-react";

import { visiblePluginMentions } from "~/composerMentionPath";
import { loadStoredPicture, useStoredPicture } from "~/hooks/useStoredPicture";
import { groupPickedElementContexts } from "~/lib/pickedElementContext";
import { deriveDisplayedUserMessageState } from "~/lib/terminalContext";
import type { QuestionReply } from "../../questionReply";
import type { ChatAttachment, ChatImageAttachment } from "../../types";
import ChatMarkdown from "../ChatMarkdown";
import { PopoverDescription, PopoverTitle } from "../ui/popover";
import {
  PickedElementContextChip,
  PickedElementContextGroupChip,
} from "./ComposerPendingPickedElementContexts";
import { buildExpandedImagePreview, openExpandedImagePreview } from "./ExpandedImagePreview";
import type { FilePreviewRequest } from "./FilePreviewDialog";
import { QuestionReplyItems } from "./QuestionReply";
import {
  MessageFileChips,
  UserMessageBody,
  UserMessageDrawingInlineLabel,
} from "./UserMessageBody";

/** The chat the message waits in: where its files, links and skills are looked up. */
export interface QueuedMessageChat {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef | null;
  readonly cwd: string | undefined;
  readonly skills: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
  readonly onPreviewFile: (request: FilePreviewRequest) => void;
}

export function QueuedMessageDetail({
  title,
  note,
  chat,
  id,
  text,
  attachments,
  questionReply,
  writtenBy,
}: {
  readonly title: string;
  /** When it goes, and what takes it back. */
  readonly note: string;
  readonly chat: QueuedMessageChat;
  readonly id: string;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly questionReply?: QuestionReply | undefined;
  /**
   * Whose words they are, drawn as the chat draws them. An agent's (and
   * Threadlines') are markdown. Another thread's paths are not this thread's files.
   */
  readonly writtenBy: "user" | "agent" | "otherThread";
}) {
  const { environmentId, threadRef, skills } = chat;
  const pictures = attachments.filter((attachment) => attachment.type === "image");
  return (
    <div className="flex flex-col gap-2">
      <PopoverTitle className="font-normal text-xs leading-4 text-muted-foreground select-none wrap-anywhere">
        {title}
      </PopoverTitle>
      <div
        // Focus lands here on open, so the arrow keys scroll a long message.
        tabIndex={0}
        className="-mx-3.5 flex max-h-[clamp(6rem,calc(var(--available-height)-7rem),20rem)] flex-col gap-2 overflow-y-auto overscroll-contain px-3.5 text-sm outline-none"
        data-queued-message-detail={id}
      >
        {pictures.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {pictures.map((picture) => (
              <QueuedPicture
                key={picture.id}
                picture={picture}
                pictures={pictures}
                environmentId={environmentId}
              />
            ))}
          </div>
        ) : null}
        <MessageFileChips
          attachments={attachments}
          environmentId={environmentId}
          onPreviewFile={chat.onPreviewFile}
        />
        {questionReply ? (
          <QuestionReplyItems
            reply={questionReply}
            opened
            transcriptMessageId={undefined}
            skills={skills}
            threadRef={threadRef}
            searchHighlightQuery={undefined}
          />
        ) : null}
        {writtenBy === "user" ? (
          <UsersWords
            id={id}
            text={questionReply ? (questionReply.chatReply ?? "") : text}
            hasAttachments={attachments.length > 0}
            chat={chat}
          />
        ) : (
          <ChatMarkdown
            text={text}
            cwd={writtenBy === "agent" ? chat.cwd : undefined}
            environmentId={writtenBy === "agent" ? environmentId : undefined}
            skills={skills}
          />
        )}
      </div>
      <PopoverDescription className="text-xs leading-4 select-none">{note}</PopoverDescription>
    </div>
  );
}

function UsersWords({
  id,
  text,
  hasAttachments,
  chat,
}: {
  readonly id: string;
  readonly text: string;
  readonly hasAttachments: boolean;
  readonly chat: QueuedMessageChat;
}) {
  const displayed = deriveDisplayedUserMessageState(text, { hasAttachments });
  const elements = groupPickedElementContexts(displayed.pickedElements);
  return (
    <>
      <UserMessageBody
        text={visiblePluginMentions(displayed.visibleText.trim())}
        environmentId={chat.environmentId}
        threadRef={chat.threadRef}
        terminalContexts={displayed.contexts}
        transcriptHighlights={displayed.transcriptHighlights}
        skills={chat.skills}
      />
      {/* A snippet's chip shows its output on hover only, which a phone can't do. */}
      {displayed.contexts.map((context, index) =>
        context.body.length > 0 ? (
          <pre
            key={`${id}:terminal:${index}`}
            aria-label={context.header}
            className="whitespace-pre-wrap wrap-anywhere rounded-md border border-border/60 bg-muted/40 px-2.5 py-1.5 font-mono text-[11px] leading-snug text-muted-foreground"
          >
            {context.body}
          </pre>
        ) : null,
      )}
      {elements.length > 0 || displayed.drawings.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {elements.map((group, index) => {
            const chipId = `${id}:element:${index}`;
            return group.length === 1 ? (
              <PickedElementContextChip key={chipId} chipId={chipId} context={group[0]!} />
            ) : (
              <PickedElementContextGroupChip key={chipId} chipId={chipId} contexts={group} />
            );
          })}
          {displayed.drawings.map((entry, index) => (
            <UserMessageDrawingInlineLabel key={`${id}:drawing:${index}`} entry={entry} />
          ))}
        </div>
      ) : null}
    </>
  );
}

/** A picture sent with the message, small; pressing it opens the full-screen viewer. */
function QueuedPicture({
  picture,
  pictures,
  environmentId,
}: {
  readonly picture: ChatImageAttachment;
  readonly pictures: ReadonlyArray<ChatImageAttachment>;
  readonly environmentId: EnvironmentId;
}) {
  const queryClient = useQueryClient();
  // One still on its way has a preview of its own, and nothing stored yet.
  const stored = useStoredPicture({
    environmentId,
    picture: picture.previewUrl ? undefined : picture,
  });
  const src = picture.previewUrl ?? stored.src;
  if (!src) {
    return (
      <span className="flex h-20 min-w-20 max-w-40 items-center justify-center gap-1.5 rounded-md border border-border bg-muted px-2 text-xs text-muted-foreground">
        <ImageIcon className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="truncate">{picture.name}</span>
      </span>
    );
  }
  return (
    <button
      type="button"
      aria-label={`Preview ${picture.name}`}
      className="h-20 max-w-40 cursor-zoom-in overflow-hidden rounded-md border border-border bg-muted focus-ring"
      onClick={() => {
        const preview = buildExpandedImagePreview(
          pictures.map((candidate) =>
            candidate.previewUrl
              ? candidate
              : {
                  ...candidate,
                  load: () => loadStoredPicture({ queryClient, environmentId, picture: candidate }),
                },
          ),
          picture.id,
        );
        if (preview) openExpandedImagePreview(preview);
      }}
    >
      <img
        src={src}
        alt={picture.name}
        className="h-full w-full object-cover"
        onError={stored.onError}
      />
    </button>
  );
}
