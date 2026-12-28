/**
 * The parts of a user's message that the chat and the queue above the message
 * box draw alike: its text, the files it carries, and the chips for what was
 * attached to it.
 */
import type { EnvironmentId, ScopedThreadRef, ServerProviderSkill } from "@threadlines/contracts";
import { FileIcon, FileTextIcon, PencilIcon, SquarePenIcon } from "lucide-react";
import { memo, type ReactNode } from "react";

import {
  formatDrawingSource,
  formatParsedDrawingDescriptor,
  type ParsedDrawingContextEntry,
} from "~/lib/drawingContext";
import type { ParsedTerminalContextEntry } from "~/lib/terminalContext";
import {
  formatTranscriptHighlightContextPreview,
  type ParsedTranscriptHighlightContextEntry,
  transcriptHighlightRoleWord,
} from "~/lib/transcriptHighlightContext";
import { cn } from "~/lib/utils";
import { loadChatAttachmentBlob } from "../../lib/attachmentPreviewQuery";
import type { ChatAttachment } from "../../types";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import type { FilePreviewRequest } from "./FilePreviewDialog";
import { renderPeerDestinations } from "./PeerDestination";
import { SkillInlineText } from "./SkillInlineText";
import { TerminalContextInlineChip } from "./TerminalContextInlineChip";
import {
  TRANSCRIPT_HIGHLIGHT_CARD_LABEL_CLASS_NAME,
  TranscriptHighlightContextCard,
} from "./TranscriptHighlightContextCard";
import {
  buildInlineTerminalContextText,
  splitUserMessageText,
} from "./userMessageTerminalContexts";

/** The files a message carries, by name; a PDF or a text file opens from its chip. */
export function MessageFileChips(props: {
  attachments: ReadonlyArray<ChatAttachment>;
  environmentId: EnvironmentId;
  onPreviewFile: (request: FilePreviewRequest) => void;
  className?: string | undefined;
}) {
  const files = props.attachments.filter((attachment) => attachment.type === "file");
  if (files.length === 0) {
    return null;
  }
  const { environmentId } = props;
  return (
    <div className={cn("flex flex-wrap gap-1.5", props.className)}>
      {files.map((file) => {
        const kind = file.kind;
        // Nothing to preview for any other file: the agent opens it from disk.
        if (kind === "other") {
          return (
            <span
              key={file.id}
              title={file.name}
              className="inline-flex max-w-[260px] items-center gap-1.5 rounded-md border border-border/80 bg-background/70 px-2 py-1 text-xs text-muted-foreground"
            >
              <FileIcon className="size-3.5 shrink-0" />
              <span className="truncate">{file.name}</span>
            </span>
          );
        }
        return (
          <button
            key={file.id}
            type="button"
            title={file.name}
            aria-label={`Preview ${file.name}`}
            className="inline-flex max-w-[260px] cursor-zoom-in items-center gap-1.5 rounded-md border border-border/80 bg-background/70 px-2 py-1 text-xs text-muted-foreground hover:text-foreground/80"
            onClick={() =>
              props.onPreviewFile({
                name: file.name,
                kind,
                loadBlob: () =>
                  file.localFile
                    ? Promise.resolve(file.localFile)
                    : loadChatAttachmentBlob({ environmentId, attachmentId: file.id }),
              })
            }
          >
            <FileTextIcon className="size-3.5 shrink-0" />
            <span className="truncate">{file.name}</span>
          </button>
        );
      })}
    </div>
  );
}

const UserMessageTerminalContextInlineLabel = memo(
  function UserMessageTerminalContextInlineLabel(props: { context: ParsedTerminalContextEntry }) {
    const tooltipText =
      props.context.body.length > 0
        ? `${props.context.header}\n${props.context.body}`
        : props.context.header;

    return <TerminalContextInlineChip label={props.context.header} tooltipText={tooltipText} />;
  },
);

const UserMessageTranscriptHighlightInlineLabel = memo(
  function UserMessageTranscriptHighlightInlineLabel(props: {
    context: ParsedTranscriptHighlightContextEntry;
  }) {
    const preview = formatTranscriptHighlightContextPreview(props.context);
    const roleWord = transcriptHighlightRoleWord(props.context.sourceRole);

    return (
      <Popover>
        <PopoverTrigger
          openOnHover
          delay={200}
          closeDelay={0}
          render={
            <button
              type="button"
              aria-label={`View note on highlighted ${roleWord} text`}
              className="inline-flex max-w-56 cursor-pointer items-center gap-1 rounded-md border border-border/70 bg-background/55 px-2 py-0.5 text-[11px] leading-5 text-muted-foreground/85 outline-none transition-colors hover:text-foreground focus-ring"
            >
              <SquarePenIcon className="size-3.5 shrink-0 opacity-70" />
              <span className="min-w-0 truncate">{`"${preview}"`}</span>
            </button>
          }
        />
        <PopoverPopup align="start" sideOffset={6} className="w-72 max-w-[calc(100vw-2rem)]">
          <TranscriptHighlightContextCard context={props.context}>
            <div className="flex flex-col gap-1.5">
              <span className={TRANSCRIPT_HIGHLIGHT_CARD_LABEL_CLASS_NAME}>Your note</span>
              <p className="max-h-32 overflow-y-auto whitespace-pre-wrap text-xs leading-snug text-foreground">
                {props.context.note}
              </p>
            </div>
          </TranscriptHighlightContextCard>
        </PopoverPopup>
      </Popover>
    );
  },
);

export const UserMessageDrawingInlineLabel = memo(function UserMessageDrawingInlineLabel(props: {
  entry: ParsedDrawingContextEntry;
}) {
  const descriptor = formatParsedDrawingDescriptor(props.entry);
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={200}
        closeDelay={0}
        render={
          <button
            type="button"
            aria-label={`View ${descriptor}`}
            className="inline-flex max-w-56 cursor-pointer items-center gap-1.5 rounded-md border border-border/70 bg-accent/40 py-1 px-2 text-[12px] font-medium leading-tight text-foreground outline-none transition-colors hover:bg-accent/60 focus-visible:ring-1 focus-visible:ring-ring"
          >
            <PencilIcon className="size-3 shrink-0 text-muted-foreground/70" />
            <span className="min-w-0 truncate">{descriptor}</span>
            {props.entry.note === null ? null : (
              <span
                aria-label="Has a note"
                className="size-1 shrink-0 rounded-full bg-primary-readable"
              />
            )}
          </button>
        }
      />
      <PopoverPopup
        className="w-72"
        viewportClassName="p-2 [--viewport-inline-padding:--spacing(2)]"
        side="top"
        align="start"
      >
        <p className="truncate text-xs font-medium text-foreground">{descriptor}</p>
        {props.entry.url.length === 0 ? null : (
          <p className="mb-1.5 truncate font-mono text-[10px] text-muted-foreground/70">
            {formatDrawingSource(props.entry.url)}
          </p>
        )}
        {props.entry.circled.length === 0 ? null : (
          <ul className="mb-1.5 flex flex-col gap-0.5">
            {props.entry.circled.map((label) => (
              <li key={label} className="truncate font-mono text-[10px] text-muted-foreground">
                {label}
              </li>
            ))}
          </ul>
        )}
        {props.entry.note === null ? null : (
          <p className="max-h-32 overflow-y-auto whitespace-pre-wrap text-xs leading-snug text-foreground">
            {props.entry.note}
          </p>
        )}
      </PopoverPopup>
    </Popover>
  );
});

function UserMessageText({
  environmentId,
  ...props
}: React.ComponentProps<typeof SkillInlineText> & { readonly environmentId: EnvironmentId }) {
  return renderPeerDestinations(props.text, environmentId, (text, key) => (
    <SkillInlineText key={key} {...props} text={text} />
  ));
}

/**
 * What the user wrote, with the terminal snippets and highlights it carries as
 * chips. Drawn the same in the chat and in the queue above the message box.
 */
export const UserMessageBody = memo(function UserMessageBody(props: {
  text: string;
  environmentId: EnvironmentId;
  /** The thread a dev-server address in the text opens in. */
  threadRef: ScopedThreadRef | null;
  terminalContexts: ParsedTerminalContextEntry[];
  transcriptHighlights: ParsedTranscriptHighlightContextEntry[];
  skills: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
  searchHighlightQuery?: string | undefined;
}) {
  const textClassName =
    "whitespace-pre-wrap wrap-break-word text-sm leading-relaxed text-foreground";
  // Quoted context the message carries, not the message's own words: find in
  // chat reads past it.
  const transcriptHighlightNodes =
    props.transcriptHighlights.length > 0 ? (
      <div className="mb-1.5 flex flex-wrap gap-1.5" data-chat-find-ignore>
        {props.transcriptHighlights.map((context) => (
          <UserMessageTranscriptHighlightInlineLabel
            key={`user-transcript-highlight:${context.sourceRole}:${context.sourceMessageId}:${context.selectedText}:${context.note}`}
            context={context}
          />
        ))}
      </div>
    ) : null;

  if (props.terminalContexts.length > 0) {
    const { embedded, pieces } = splitUserMessageText(props.text, props.terminalContexts);
    if (
      !embedded &&
      props.text.length === 0 &&
      buildInlineTerminalContextText(props.terminalContexts).length === 0
    ) {
      return null;
    }
    const inlineNodes = pieces.flatMap((piece): ReactNode[] =>
      piece.kind === "text"
        ? [
            <span key={`user-message-text:${piece.start}`}>
              <UserMessageText
                text={piece.text}
                environmentId={props.environmentId}
                threadRef={props.threadRef}
                skills={props.skills}
                searchHighlightQuery={props.searchHighlightQuery}
              />
            </span>,
          ]
        : [
            <UserMessageTerminalContextInlineLabel
              key={`user-terminal-context-inline:${piece.context.header}`}
              context={piece.context}
            />,
            ...(embedded
              ? []
              : [
                  <span
                    key={`user-terminal-context-inline-space:${piece.context.header}`}
                    aria-hidden="true"
                  >
                    {" "}
                  </span>,
                ]),
          ],
    );
    return (
      <>
        {transcriptHighlightNodes}
        <div className={textClassName}>{inlineNodes}</div>
      </>
    );
  }

  if (props.text.length === 0 && transcriptHighlightNodes === null) {
    return null;
  }

  return (
    <>
      {transcriptHighlightNodes}
      {props.text.length > 0 ? (
        <div className={textClassName}>
          <UserMessageText
            text={props.text}
            environmentId={props.environmentId}
            threadRef={props.threadRef}
            skills={props.skills}
            searchHighlightQuery={props.searchHighlightQuery}
          />
        </div>
      ) : null}
    </>
  );
});
