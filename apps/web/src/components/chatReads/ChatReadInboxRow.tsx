import { useState } from "react";

import { type OpenChatRead } from "../../environments/chatReads/chatReads.logic";
import { cn } from "../../lib/utils";
import { RelativeTimeLabel } from "../RelativeTimeLabel";
import { NEEDS_USER_STATUS_TONE, THREAD_STATUS_DOT_CLASSES } from "../Sidebar.logic";
import { ROW_ITEM_CLASS_NAME } from "../sidebar/InboxRows";
import { useComputerLabel } from "../sidebar/linkedComputers";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { ChatReadAsks } from "./ChatReadCard";

/**
 * A request to read this app's chats from a chat it doesn't list, on a
 * computer it isn't connected to: there is no row to go to, so this one opens
 * the card itself.
 */
export default function ChatReadInboxRow({
  requests,
}: {
  readonly requests: readonly OpenChatRead[];
}) {
  const [open, setOpen] = useState(false);
  const computerLabel = useComputerLabel();
  const { environmentId, request } = requests[0]!;
  const { from } = request;
  const computer =
    from === null
      ? computerLabel(environmentId, "this computer")
      : from.environmentId === null
        ? from.label
        : computerLabel(from.environmentId, from.label);
  const where = `"${request.askerThreadTitle}" on ${computer}`;
  return (
    <>
      <li
        role="button"
        tabIndex={0}
        className={cn(
          ROW_ITEM_CLASS_NAME,
          "cursor-pointer px-3 pt-1.5 pb-1 hover:bg-sidebar-accent/60 focus-ring",
        )}
        data-testid={`chat-read-request-${request.requestId}`}
        onClick={() => setOpen(true)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          setOpen(true);
        }}
      >
        <div className="flex min-w-0 items-start gap-1.5">
          <span
            aria-label="Needs you"
            className={cn(
              "mt-[5px] size-[7px] shrink-0 rounded-full",
              THREAD_STATUS_DOT_CLASSES.amber,
            )}
          />
          <span className="line-clamp-2 min-w-0 flex-1 text-xs leading-4 font-medium text-foreground">
            {request.agentName} wants to read your chats
          </span>
          <span
            className={cn(
              "mt-0.5 shrink-0 font-mono text-[11px] leading-none",
              NEEDS_USER_STATUS_TONE,
            )}
          >
            request
          </span>
        </div>
        <div className="mt-0.5 flex min-w-0 items-center gap-2 ps-[13px] text-[11px] text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">Asked in {where}</span>
          <span className="shrink-0 font-mono tabular-nums">
            <RelativeTimeLabel at={request.createdAt} compact />
          </span>
        </div>
      </li>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>Agent request</DialogTitle>
            <DialogDescription>Asked in {where}</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <ChatReadAsks requests={requests} inDialog />
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}
