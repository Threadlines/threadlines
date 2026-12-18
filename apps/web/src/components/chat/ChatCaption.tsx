/**
 * The small line above a message in the chat that says who wrote it and to
 * whom: "Opus 5.5 to GPT-6.3-Astra · handed off". Every such caption is drawn
 * from these pieces so they keep one look: the body font at text-xs in the
 * muted grey, names in medium weight, a room agent's provider mark before its
 * name, and parts joined with " · ". Numbers that tick and code keep the
 * monospace font; captions never do.
 */
import type { ComponentProps, ReactNode } from "react";

import type { ProviderInstanceEntry } from "../../providerInstances";
import { cn } from "~/lib/utils";
import { RoomAgentIcon } from "./SideBox";

/** A caption's type and colour, for a caption that is not a ChatCaption row. */
export const CHAT_CAPTION_TEXT_CLASS = "text-xs leading-4 text-muted-foreground";

/**
 * A caption row: one line (20px) that wraps its parts on a narrow screen.
 * Its parts carry their own spaces (CaptionSeparator), so a part that
 * truncates keeps the rest in place.
 */
export function ChatCaption({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-chat-caption=""
      className={cn(
        "mb-1 flex min-h-5 min-w-0 flex-wrap items-center gap-y-0.5 select-none",
        CHAT_CAPTION_TEXT_CLASS,
        className,
      )}
      {...props}
    />
  );
}

/** " · " between two parts of a caption, in the caption's own grey. */
export function CaptionSeparator() {
  return <span className="shrink-0 whitespace-pre">{" · "}</span>;
}

/** A name in a caption: medium weight, in the foreground colour. */
export function CaptionName({
  className,
  ...props
}: ComponentProps<"span"> & { children: ReactNode }) {
  return <span className={cn("font-medium text-foreground", className)} {...props} />;
}

/**
 * A room agent's name in a caption, after its provider's mark when the room
 * knows its provider. No provider, no mark.
 */
export function CaptionAgentName({
  agent,
}: {
  agent: { readonly name: string; readonly entry?: ProviderInstanceEntry | undefined };
}) {
  return (
    <span data-chat-caption-agent={agent.name}>
      {agent.entry ? (
        <RoomAgentIcon
          entry={agent.entry}
          className="mr-1 inline-flex size-3 align-[-2px]"
          iconClassName="size-3"
        />
      ) : null}
      <CaptionName>{agent.name}</CaptionName>
    </span>
  );
}
