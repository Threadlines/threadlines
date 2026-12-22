import type { ReactNode } from "react";

/** A line above a tab's output about the tab itself, with what to do about it. */
export function TerminalNotice({
  message,
  title,
  actions,
}: {
  message: ReactNode;
  title?: string;
  actions: ReactNode;
}) {
  return (
    <div
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-2 py-1 text-xs text-muted-foreground"
      data-terminal-notice="true"
    >
      <span className="min-w-0 flex-1 basis-48 truncate" title={title}>
        {message}
      </span>
      {/* Together, so they move below the message where it would be cut to a few words. */}
      <div className="ms-auto flex items-center gap-2">{actions}</div>
    </div>
  );
}
