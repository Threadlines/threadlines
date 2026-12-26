import type { CSSProperties } from "react";

import { cn } from "~/lib/utils";

/**
 * The shape of a conversation, newest at the bottom like the chat it stands
 * in for: replies as lines of text, the user's messages as bubbles. Widths are
 * representative, not a prediction of the thread's content. They hold still,
 * unlike the shimmering `Skeleton`: a slow load can last seconds, and a
 * shimmer repaints every frame for all of them.
 */
const CONVERSATION_SHAPE = [
  { id: "reply-1", kind: "reply", lines: ["w-[92%]", "w-[86%]", "w-[58%]"] },
  { id: "bubble-1", kind: "bubble", width: "w-[38%]" },
  { id: "reply-2", kind: "reply", lines: ["w-full", "w-[94%]", "w-[88%]", "w-[46%]"] },
  { id: "bubble-2", kind: "bubble", width: "w-[26%]" },
  { id: "reply-3", kind: "reply", lines: ["w-[90%]", "w-[64%]"] },
] as const;

export function ConversationSkeleton({
  className,
  style,
}: {
  readonly className?: string;
  readonly style?: CSSProperties;
}) {
  return (
    <div
      className={cn(
        "page-gutters h-full overflow-hidden [--side-gutter:--spacing(3)] sm:[--side-gutter:--spacing(5)]",
        className,
      )}
      style={style}
      role="status"
      aria-label="Loading conversation"
      data-testid="thread-loading-skeleton"
    >
      <div className="mx-auto flex h-full w-full max-w-4xl flex-col justify-end gap-6 px-2 pb-5">
        {CONVERSATION_SHAPE.map((block) =>
          block.kind === "bubble" ? (
            <div key={block.id} className="flex justify-end">
              <div className={cn("h-10 rounded-4xl bg-muted", block.width)} />
            </div>
          ) : (
            <div key={block.id} className="flex flex-col gap-2.5">
              {block.lines.map((width) => (
                <div key={width} className={cn("h-3 rounded-full bg-muted", width)} />
              ))}
            </div>
          ),
        )}
      </div>
    </div>
  );
}
