/**
 * What the "Your turn" thread list (the experimental sidebar) draws in place of
 * the inbox: its section headers, and the lines inside a thread's row.
 * `InboxThreadRow` keeps everything a row does and hands its parts to
 * {@link TurnRowLines}.
 */
import { ActivityIcon, ChevronDownIcon, HandIcon, type LucideIcon, MoonIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "../../lib/utils";
import { NEEDS_USER_STATUS_TONE, type ThreadStatusPill } from "../Sidebar.logic";
import { INBOX_TURN_LABELS, type InboxTurn, turnReasonWord } from "./yourTurn.logic";

/** Each section's icon, over the projects' marks, in the colour its state has everywhere else. */
const TURN_ICONS: Readonly<
  Record<InboxTurn, { readonly Icon: LucideIcon; readonly className?: string }>
> = {
  yours: { Icon: HandIcon, className: NEEDS_USER_STATUS_TONE },
  working: { Icon: ActivityIcon, className: "text-primary-readable" },
  idle: { Icon: MoonIcon },
};

/** A section's header: its icon and name, how many rows it holds, and the fold chevron. */
export function TurnSectionHeader({
  turn,
  count,
  collapsed,
  onToggleCollapsed,
}: {
  readonly turn: InboxTurn;
  readonly count: number;
  readonly collapsed: boolean;
  readonly onToggleCollapsed: (turn: InboxTurn) => void;
}) {
  const { Icon, className: iconClassName } = TURN_ICONS[turn];
  return (
    <li
      // "Your turn" is always first, so a line above the others parts each two.
      className={cn("list-none", turn !== "yours" && "mt-1.5 border-t border-border")}
      data-inbox-group-header
    >
      <button
        type="button"
        data-thread-selection-safe
        data-testid={`inbox-turn-${turn}`}
        aria-expanded={!collapsed}
        className="group/turn-header flex h-[34px] w-full cursor-pointer items-center gap-2 px-3 pt-1 text-left text-xs font-medium text-muted-foreground transition-colors select-none hover:text-foreground focus-ring focus-visible:ring-inset pointer-coarse:h-10"
        onClick={() => onToggleCollapsed(turn)}
      >
        <Icon aria-hidden="true" className={cn("size-3.5 shrink-0", iconClassName)} />
        <span className={cn("shrink-0", turn === "yours" && "font-semibold text-foreground")}>
          {INBOX_TURN_LABELS[turn]}
        </span>
        <span className="font-mono text-[10.5px] tabular-nums">{count}</span>
        <ChevronDownIcon
          aria-hidden="true"
          className={cn(
            "ms-auto size-3.5 shrink-0 text-muted-foreground opacity-60 transition-transform duration-150 group-hover/turn-header:text-foreground group-hover/turn-header:opacity-100",
            collapsed && "-rotate-90",
          )}
        />
      </button>
    </li>
  );
}

/** In the first header's place while no thread waits. */
export function NothingWaitingLine() {
  return (
    <li
      data-inbox-group-header
      data-testid="inbox-turn-none"
      className="flex h-[34px] list-none items-center gap-2 px-3 pt-1 text-xs text-muted-foreground select-none pointer-coarse:h-10"
    >
      <HandIcon aria-hidden="true" className="size-3.5 shrink-0 opacity-60" />
      Nothing is waiting on you.
    </li>
  );
}

/** Under "Idle": shows the rows it folds away, or folds them again. */
export function IdleFoldLine({
  foldedCount,
  expanded,
  onToggle,
}: {
  readonly foldedCount: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  return (
    <button
      type="button"
      data-thread-selection-safe
      data-testid="inbox-idle-fold"
      aria-expanded={expanded}
      // Under the titles, past the projects' marks.
      className="flex h-[27px] w-full cursor-pointer items-center pr-3 pl-[34px] text-left text-[11px] font-medium text-muted-foreground transition-colors select-none hover:text-foreground focus-ring focus-visible:ring-inset pointer-coarse:h-9"
      onClick={onToggle}
    >
      {expanded ? "Show fewer" : `Show ${foldedCount} more…`}
    </button>
  );
}

/**
 * The lines of a row. One waiting on the user takes two: the thread, then why
 * it waits, its project and what it produced. The others need nothing from
 * the user and take one.
 */
export function TurnRowLines(props: {
  readonly turn: InboxTurn;
  readonly threadId: string;
  readonly favicon: ReactNode;
  readonly title: ReactNode;
  /** The small glyphs, then the time or the word, and the action that floats in beside them. */
  readonly meta: ReactNode;
  /** Why it waits; only a row in "Your turn" has one. */
  readonly reason: ThreadStatusPill | null;
  /** The project, or the thread that started this one. */
  readonly place: ReactNode;
  /** The pull request or the changed lines, and the agent. */
  readonly result: ReactNode;
}) {
  const { turn, threadId, favicon, title, meta, reason, place, result } = props;
  if (turn !== "yours") {
    return (
      <div className="flex h-[27px] min-w-0 items-center gap-2 pointer-coarse:h-9">
        {favicon}
        {title}
        {meta}
      </div>
    );
  }
  return (
    <>
      <div className="flex min-h-[17px] min-w-0 items-center gap-2">
        {favicon}
        {title}
        {meta}
      </div>
      <div
        data-testid={`thread-detail-${threadId}`}
        className="mt-px flex h-[17px] min-w-0 items-center gap-2 text-[11px]"
      >
        {/* The dot sits under the middle of the project's mark. */}
        <span className="flex w-3.5 shrink-0 justify-center">
          {reason ? (
            <span aria-hidden="true" className={cn("size-[7px] rounded-full", reason.dotClass)} />
          ) : null}
        </span>
        {reason ? (
          <span
            data-testid={`thread-reason-${threadId}`}
            className={cn(
              "shrink-0 font-medium",
              // Its agent works on, so its own colour is the working one.
              reason.hasPendingInput === true ? NEEDS_USER_STATUS_TONE : reason.colorClass,
            )}
          >
            {turnReasonWord(reason)}
          </span>
        ) : null}
        <span className="flex min-w-0 flex-1 items-center text-muted-foreground">{place}</span>
        <span className="flex shrink-0 items-center gap-1.5">{result}</span>
      </div>
    </>
  );
}
