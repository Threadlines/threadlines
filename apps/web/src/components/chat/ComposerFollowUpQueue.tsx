import { renderPeerDestinations } from "./PeerDestination";
import type { OrchestrationQueuedFollowUp, RuntimeMode } from "@threadlines/contracts";
import { isChatReadAnswerMessage } from "@threadlines/shared/chatReads";
import { mayRaiseAccessWhenSent } from "@threadlines/shared/queuedFollowUps";
import { isAgentOrigin } from "@threadlines/shared/roomAgentRequests";
import { exceedsRuntimeMode } from "@threadlines/shared/runtimeMode";
import { ArrowUpIcon, CornerDownRightIcon, ListEndIcon, PencilIcon, XIcon } from "lucide-react";
import { memo, type ReactNode } from "react";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { QueuedFollowUpSendNowMode } from "../ChatView.logic";

import { visiblePluginMentions } from "~/composerMentionPath";
import { unnamedThreadOrigin, useThreadTitle } from "~/childThreads";
import { formatParsedDrawingDescriptor } from "~/lib/drawingContext";
import {
  formatPickedElementDescriptor,
  groupPickedElementContexts,
} from "~/lib/pickedElementContext";
import { deriveDisplayedUserMessageState } from "~/lib/terminalContext";
import { formatTranscriptHighlightContextLabel } from "~/lib/transcriptHighlightContext";
import { cn } from "~/lib/utils";
import type { QuestionReply } from "../../questionReply";
import { type AgentModelLabeler, type RoomAgentLabel, roomAgentKey } from "../../rooms";
import type { ChatAttachment } from "../../types";
import { LazyQueuedMessageDetail } from "./chatLazyParts";
import type { QueuedMessageChat } from "./QueuedMessageDetail";
import { QuestionReplyLine } from "./QuestionReply";

/** A steer on its way into the running turn, shown until the turn takes it. */
export interface ComposerPendingSteer {
  readonly id: string;
  readonly text: string;
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
}

/**
 * Count attachments the user added themselves, excluding the synthetic
 * `drawing-N` images appended at the tail for attached drawings.
 */
function countUserAttachments(
  attachments: ReadonlyArray<Pick<ChatAttachment, "type" | "name">>,
  drawingCount: number,
): number {
  if (drawingCount === 0 || attachments.length < drawingCount) {
    return attachments.length;
  }
  const tailStart = attachments.length - drawingCount;
  const tailIsDrawingImages = attachments
    .slice(tailStart)
    .every(
      (attachment, index) =>
        attachment.type === "image" &&
        (attachment.name === `drawing-${index + 1}.png` ||
          attachment.name === `drawing-${index + 1}.jpg`),
    );
  return tailIsDrawingImages ? tailStart : attachments.length;
}

/**
 * The line a queued or steering message shows: its first line of visible text,
 * or a plain summary of its attached contexts and files when there is no text.
 */
export function describeQueuedFollowUp(followUp: {
  readonly text: string;
  readonly attachments?: ReadonlyArray<Pick<ChatAttachment, "type" | "name">> | undefined;
}): string {
  const attachments = followUp.attachments ?? [];
  const displayed = deriveDisplayedUserMessageState(followUp.text, {
    hasAttachments: attachments.length > 0,
  });
  const firstLine = displayed.visibleText
    .trim()
    .split("\n")
    .find((line) => line.trim().length > 0);
  if (firstLine) {
    return visiblePluginMentions(firstLine);
  }

  const parts: string[] = [];
  if (displayed.drawings.length === 1) {
    parts.push(formatParsedDrawingDescriptor(displayed.drawings[0]!));
  } else if (displayed.drawings.length > 1) {
    parts.push(`${displayed.drawings.length} drawings`);
  }

  if (displayed.pickedElements.length > 0) {
    const groups = groupPickedElementContexts(displayed.pickedElements);
    if (groups.length === 1 && groups[0]!.length === 1) {
      parts.push(formatPickedElementDescriptor(groups[0]![0]!));
    } else {
      parts.push(`${displayed.pickedElements.length} elements`);
    }
  }

  if (displayed.contexts.length === 1) {
    parts.push(displayed.contexts[0]!.header);
  } else if (displayed.contexts.length > 1) {
    parts.push(`${displayed.contexts.length} terminal snippets`);
  }

  if (displayed.transcriptHighlights.length === 1) {
    parts.push(formatTranscriptHighlightContextLabel(displayed.transcriptHighlights[0]!));
  } else if (displayed.transcriptHighlights.length > 1) {
    parts.push(`${displayed.transcriptHighlights.length} highlights`);
  }

  const attachmentCount = countUserAttachments(attachments, displayed.drawings.length);
  if (attachmentCount === 1) {
    parts.push("1 attachment");
  } else if (attachmentCount > 1) {
    parts.push(`${attachmentCount} attachments`);
  }

  return parts.join(" · ");
}

const ACTION_CLASS =
  "flex size-5 shrink-0 cursor-pointer select-none items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground active:bg-muted focus-visible:bg-muted/70 focus-visible:text-foreground focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40";

const SEND_NOW_ACTION_CLASS =
  "inline-flex h-5 shrink-0 cursor-pointer select-none items-center gap-1 rounded px-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground active:bg-muted focus-visible:bg-muted/70 focus-visible:text-foreground focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40";

/**
 * The line itself, up to its buttons: pressing it opens all of the message in
 * a panel over the chat, so nothing below it moves. Its backing starts a
 * little before the icon, which stays in line with the message box's text.
 */
function MessageLine({
  children,
  detail,
}: {
  readonly children: ReactNode;
  readonly detail: ReactNode;
}) {
  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            className="-ms-1.5 flex min-h-6 min-w-0 flex-1 cursor-pointer select-none items-center gap-2 rounded px-1.5 text-start outline-none transition-colors hover:bg-muted/50 data-popup-open:bg-muted focus-ring"
          />
        }
      >
        {children}
      </PopoverTrigger>
      <PopoverPopup
        side="top"
        align="start"
        className="w-fit min-w-56 max-w-[min(28rem,calc(100vw-1.5rem))]"
        viewportClassName="py-3 [--viewport-inline-padding:--spacing(3.5)]"
      >
        {detail}
      </PopoverPopup>
    </Popover>
  );
}

/**
 * Messages sent while a turn runs, listed just above the composer: steers
 * still on their way into the running turn, then messages waiting for it to
 * finish. Pressing one shows all of it. A waiting message can be sent or
 * steered immediately, moved back into the box to edit, or removed.
 * One an agent queued (a hand-off, or the reply to one) names that agent and
 * can't be edited or removed: Stop is the way to cancel it.
 * `paused` means nothing is running to wait on (no turn, no background work
 * the agent will wake up for): the last turn was stopped or failed, so the
 * queue holds until the next turn finishes.
 */
export const ComposerFollowUpQueue = memo(function ComposerFollowUpQueue({
  steering,
  queued,
  questionReplies,
  paused,
  roomAgents = null,
  modelLabeler,
  chat,
  sendNowMode,
  accessCeiling = null,
  sendingMessageIds,
  onSendNow,
  onEdit,
  onRemove,
}: {
  readonly steering: ReadonlyArray<ComposerPendingSteer>;
  readonly queued: ReadonlyArray<OrchestrationQueuedFollowUp>;
  /** What the queued answers to an agent's questions say, by message id. */
  readonly questionReplies?: ReadonlyMap<string, QuestionReply> | undefined;
  readonly paused: boolean;
  /** In a room, who each queued message is for. */
  readonly roomAgents?: ReadonlyMap<string, RoomAgentLabel> | null;
  readonly modelLabeler?: AgentModelLabeler;
  readonly chat: QueuedMessageChat;
  readonly sendNowMode?:
    | ((followUp: OrchestrationQueuedFollowUp) => QueuedFollowUpSendNowMode | null)
    | undefined;
  /** The most access this app may give the chat (useMayAllowRequests). Null: any. */
  readonly accessCeiling?: RuntimeMode | null;
  readonly sendingMessageIds?: ReadonlySet<string> | undefined;
  readonly onSendNow?:
    | ((followUp: OrchestrationQueuedFollowUp, mode: QueuedFollowUpSendNowMode) => void)
    | undefined;
  readonly onEdit: (followUp: OrchestrationQueuedFollowUp) => void;
  readonly onRemove: (followUp: OrchestrationQueuedFollowUp) => void;
}) {
  if (steering.length === 0 && queued.length === 0) {
    return null;
  }
  const anySending = (sendingMessageIds?.size ?? 0) > 0;
  return (
    <ul className="mx-auto mb-1.5 flex max-w-4xl flex-col px-3" data-chat-follow-up-queue="true">
      {steering.map((message) => (
        <li key={message.id} className="flex min-w-0 items-center text-xs">
          <MessageLine
            detail={
              <LazyQueuedMessageDetail
                title="Steering"
                note="On its way into the reply in progress."
                chat={chat}
                id={message.id}
                text={message.text}
                attachments={message.attachments ?? []}
                writtenBy="user"
              />
            }
          >
            <CornerDownRightIcon className="size-3 shrink-0 text-muted-foreground/70" />
            <span className="shrink-0 text-muted-foreground">Steering</span>
            <span className="min-w-0 truncate text-foreground/80">
              {describeQueuedFollowUp(message)}
            </span>
          </MessageLine>
        </li>
      ))}
      {queued.map((followUp) => (
        <QueuedFollowUpLine
          key={followUp.messageId}
          followUp={followUp}
          questionReply={questionReplies?.get(followUp.messageId)}
          paused={paused}
          roomAgents={roomAgents}
          modelLabeler={modelLabeler}
          chat={chat}
          immediateMode={onSendNow ? (sendNowMode?.(followUp) ?? null) : null}
          raisesAccess={
            accessCeiling !== null &&
            mayRaiseAccessWhenSent(followUp) &&
            exceedsRuntimeMode(followUp.runtimeMode, accessCeiling)
          }
          isSending={sendingMessageIds?.has(followUp.messageId) === true}
          anySending={anySending}
          onSendNow={onSendNow}
          onEdit={onEdit}
          onRemove={onRemove}
        />
      ))}
    </ul>
  );
});

/**
 * One queued message. The user's own can be sent or steered right away, moved
 * back to the box, or removed.
 * One an agent queued (a room hand-off, a reply, or another thread's request
 * or answer) names who queued it and stays as it is: Stop cancels it. Another
 * thread's can still be sent or steered right away. An outside agent's names it
 * too and can be removed, but not edited: the words are its, not the user's. So
 * is one Threadlines wrote for the agent, after a move (`afterMove`) or once
 * the user let it read chats.
 */
function QueuedFollowUpLine({
  followUp,
  questionReply,
  paused,
  roomAgents,
  modelLabeler,
  chat,
  immediateMode,
  raisesAccess,
  isSending,
  anySending,
  onSendNow,
  onEdit,
  onRemove,
}: {
  readonly followUp: OrchestrationQueuedFollowUp;
  readonly questionReply: QuestionReply | undefined;
  readonly paused: boolean;
  readonly roomAgents: ReadonlyMap<string, RoomAgentLabel> | null;
  readonly modelLabeler: AgentModelLabeler | undefined;
  readonly chat: QueuedMessageChat;
  readonly immediateMode: QueuedFollowUpSendNowMode | null;
  /** Sending it now would raise the chat's access, which this app may not do. */
  readonly raisesAccess: boolean;
  readonly isSending: boolean;
  readonly anySending: boolean;
  readonly onSendNow:
    | ((followUp: OrchestrationQueuedFollowUp, mode: QueuedFollowUpSendNowMode) => void)
    | undefined;
  readonly onEdit: (followUp: OrchestrationQueuedFollowUp) => void;
  readonly onRemove: (followUp: OrchestrationQueuedFollowUp) => void;
}) {
  const nameOf = (participantId: OrchestrationQueuedFollowUp["participantId"]) =>
    roomAgents?.get(roomAgentKey(participantId))?.name ?? "an agent";
  const fromAgent = followUp.fromAgent;
  const fromThread = followUp.fromThread;
  const fromOutside = followUp.fromOutside;
  const fromThreadTitle = useThreadTitle(chat.environmentId, fromThread?.threadId);
  const senderProject = fromThread?.crossProject?.senderProjectTitle;
  const byAgent = isAgentOrigin(followUp);
  const afterMove = followUp.afterMove === true;
  const readsAllowed = isChatReadAnswerMessage(followUp.messageId);
  const byThreadlines = afterMove || readsAllowed;
  // Words that aren't the user's: removable at most, never edited.
  const notUsers = byAgent || byThreadlines;
  const canRemove = !byAgent || fromOutside !== undefined;
  const canSendNow = immediateMode !== null && onSendNow !== undefined;
  // A message to the original agent keeps the model selected at send time.
  // Other agents use their current model when the message leaves the queue.
  const destination =
    roomAgents &&
    followUp.modelSelection &&
    modelLabeler &&
    (followUp.participantId == null || followUp.scheduledTaskId !== undefined)
      ? modelLabeler(followUp.participantId ?? null, {
          modelSelection: followUp.modelSelection,
          nameIndex: 1,
        })
      : roomAgents?.get(roomAgentKey(followUp.participantId));
  const addressedTo = destination
    ? [
        destination.role ?? (followUp.participantId == null ? "Original agent" : null),
        destination.modelName,
        destination.reasoning,
      ]
        .filter(Boolean)
        .join(" · ")
    : nameOf(followUp.participantId);
  const queuedBy = byThreadlines
    ? " from Threadlines"
    : fromAgent
      ? ` from ${nameOf(fromAgent.participantId)} for ${nameOf(followUp.participantId)}`
      : fromThread
        ? ` from ${senderProject ? `${senderProject} / ` : ""}${fromThreadTitle ?? unnamedThreadOrigin(fromThread)}`
        : fromOutside
          ? ` from ${fromOutside.name}`
          : roomAgents !== null
            ? ` for ${addressedTo}`
            : null;
  const label = `${paused ? "Paused" : "Queued"}${queuedBy ?? ""}`;
  const note = paused
    ? "The last reply stopped, so this waits until the next reply finishes."
    : followUp.steer
      ? "This joins the reply in progress as soon as it can; Stop cancels it."
      : fromOutside
        ? `${fromOutside.name} sent this from outside Threadlines. It sends when the current work finishes; Stop or Remove cancels it.`
        : afterMove
          ? "Threadlines wrote this for the agent about the move. It sends when the current work finishes; Remove cancels it."
          : readsAllowed
            ? "Threadlines wrote this to tell the agent it can read the chats you allowed. It sends when the current work finishes; Remove cancels it."
            : byAgent
              ? "An agent queued this. It sends when the current work finishes; Stop cancels it."
              : "Sends when the current work finishes.";
  return (
    <li
      className="flex min-w-0 items-center gap-2 text-xs"
      data-chat-follow-up-queued={followUp.messageId}
      data-chat-follow-up-from-agent={byAgent ? "true" : undefined}
    >
      <MessageLine
        detail={
          <LazyQueuedMessageDetail
            title={label}
            note={note}
            chat={chat}
            id={followUp.messageId}
            text={followUp.text}
            attachments={followUp.attachments}
            questionReply={questionReply}
            writtenBy={fromThread ? "otherThread" : notUsers ? "agent" : "user"}
          />
        }
      >
        <ListEndIcon className="size-3 shrink-0 text-muted-foreground/70" />
        <span
          className={cn(
            "min-w-0 max-w-[50%] shrink-0 text-muted-foreground",
            !notUsers && roomAgents ? "wrap-anywhere" : "truncate",
          )}
        >
          {label}
        </span>
        <span
          className={cn(
            "min-w-0 flex-1 truncate",
            notUsers ? "text-muted-foreground" : "text-foreground/80",
          )}
        >
          {questionReply ? (
            <QuestionReplyLine reply={questionReply} />
          ) : (
            renderPeerDestinations(
              describeQueuedFollowUp(followUp),
              chat.environmentId,
              (text) => text,
            )
          )}
        </span>
      </MessageLine>
      {canSendNow || canRemove ? (
        <div className="flex shrink-0 items-center gap-0.5">
          {canSendNow ? (
            <Tooltip>
              <TooltipTrigger
                closeOnClick={!raisesAccess}
                render={
                  // `aria-disabled` where it may not raise access: a disabled
                  // button drops the pointer, and so the tooltip saying why.
                  <button
                    type="button"
                    className={cn(
                      SEND_NOW_ACTION_CLASS,
                      raisesAccess &&
                        "cursor-default opacity-64 hover:bg-transparent hover:text-muted-foreground active:bg-transparent",
                    )}
                    aria-label={immediateMode === "steer" ? "Steer now" : "Send now"}
                    aria-disabled={raisesAccess || undefined}
                    data-chat-follow-up-send-now={immediateMode}
                    disabled={isSending || (immediateMode === "send" && anySending)}
                    onClick={raisesAccess ? undefined : () => onSendNow(followUp, immediateMode)}
                  >
                    {immediateMode === "steer" ? (
                      <CornerDownRightIcon className="size-3 shrink-0" aria-hidden="true" />
                    ) : (
                      <ArrowUpIcon className="size-3 shrink-0" aria-hidden="true" />
                    )}
                    <span>
                      {immediateMode === "steer" ? "Steer" : "Send"}
                      <span className="hidden sm:inline"> now</span>
                    </span>
                  </button>
                }
              />
              <TooltipPopup side="top">
                {raisesAccess
                  ? "This would raise the chat's access. Send it from the desktop app or a paired phone."
                  : immediateMode === "steer"
                    ? "Add to the reply in progress"
                    : "Send this message now"}
              </TooltipPopup>
            </Tooltip>
          ) : null}
          {notUsers ? null : (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    className={ACTION_CLASS}
                    aria-label="Edit queued message"
                    disabled={isSending}
                    onClick={() => onEdit(followUp)}
                  >
                    <PencilIcon className="size-3" aria-hidden="true" />
                  </button>
                }
              />
              <TooltipPopup side="top">Move back to the message box</TooltipPopup>
            </Tooltip>
          )}
          {canRemove ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    className={ACTION_CLASS}
                    aria-label="Remove queued message"
                    disabled={isSending}
                    onClick={() => onRemove(followUp)}
                  >
                    <XIcon className="size-3" aria-hidden="true" />
                  </button>
                }
              />
              <TooltipPopup side="top">Remove</TooltipPopup>
            </Tooltip>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
