import type { ChatReadRequestChat } from "@threadlines/contracts";
import { ChevronRightIcon } from "lucide-react";
import { useMemo, useState } from "react";

import { useIsPhoneViewport } from "../../hooks/useMediaQuery";
import { cn } from "../../lib/utils";
import { RelativeTimeLabel } from "../RelativeTimeLabel";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import {
  type ChatTicks,
  GENERAL_CHATS,
  groupByProject,
  isTicked,
  tickedButHidden,
} from "./chatReadCard.logic";

/** The filter box shows when there are more chats than this. */
const FILTER_FROM = 12;
/** With this few chats, every project starts open. */
const OPEN_UP_TO = 6;
const MAX_HEIGHT = 256;
/** Rows kept above and below what shows, so Tab finds the next one. */
const OVERSCAN = 8;

/** One computer's chats, with the user's ticks on them. */
export interface ChatReadListGroup {
  readonly key: string;
  readonly computer: string;
  readonly chats: readonly ChatReadRequestChat[];
  readonly ticks: ChatTicks | undefined;
}

type Row =
  | {
      readonly kind: "group";
      readonly key: string;
      readonly name: string;
      readonly chats: readonly ChatReadRequestChat[];
      readonly listKey: string;
      /** Null: every chat of a computer, which doesn't fold. */
      readonly open: boolean | null;
    }
  | {
      readonly kind: "chat";
      readonly key: string;
      readonly chat: ChatReadRequestChat;
      readonly listKey: string;
    };

/**
 * The chats to tick, by project, and by computer when there are several. A
 * request can hold 5,000 chats, so only the rows in view are drawn: every row
 * is one line of the same height.
 */
export function ChatReadChatList({
  groups,
  disabled,
  onTick,
}: {
  readonly groups: readonly ChatReadListGroup[];
  readonly disabled: boolean;
  readonly onTick: (key: string, chats: readonly ChatReadRequestChat[], on: boolean) => void;
}) {
  const [typed, setTyped] = useState<{
    readonly text: string;
    readonly over: readonly ChatReadListGroup["chats"][];
  }>({ text: "", over: [] });
  const [toggled, setToggled] = useState<ReadonlySet<string>>(() => new Set());
  const [scrollTop, setScrollTop] = useState(0);
  const rowHeight = useIsPhoneViewport() ? 40 : 30;
  const total = groups.reduce((sum, group) => sum + group.chats.length, 0);
  const canFilter = total > FILTER_FROM;
  // It holds only over the chats it was typed for: one that joins later must
  // show before it can be allowed.
  const filter =
    canFilter && groups.every((group) => typed.over.includes(group.chats)) ? typed.text : "";
  const setFilter = (text: string) => setTyped({ text, over: groups.map((group) => group.chats) });
  // Decided once: chats that join later must not fold what the user is reading.
  const [startsOpen] = useState(() => total <= OPEN_UP_TO);
  const filtering = filter.trim() !== "";

  const byProject = useMemo(
    () =>
      groups.map(({ key, computer, chats }) => ({
        key,
        computer,
        projects: groupByProject(chats, filter),
      })),
    [groups, filter],
  );
  const rows = useMemo(() => {
    const result: Row[] = [];
    for (const { key: listKey, computer, projects } of byProject) {
      const several = byProject.length > 1;
      if (projects.length > 1 || (several && projects.length > 0)) {
        result.push({
          kind: "group",
          key: listKey,
          name: several ? computer : filtering ? "All matching chats" : "All chats",
          chats: projects.flatMap((project) => project.chats),
          listKey,
          open: null,
        });
      }
      for (const { name, chats } of projects) {
        const key = JSON.stringify([listKey, name]);
        const open = filtering || toggled.has(key) !== startsOpen;
        result.push({ kind: "group", key, name: name ?? GENERAL_CHATS, chats, listKey, open });
        if (!open) continue;
        for (const chat of chats) {
          result.push({ kind: "chat", key: `${key}${chat.threadId}`, chat, listKey });
        }
      }
    }
    return result;
  }, [byProject, filtering, startsOpen, toggled]);
  const ticksByList = new Map(groups.map((group) => [group.key, group.ticks]));
  const hidden = filtering
    ? groups.map(({ key, chats, ticks }, index) => ({
        key,
        chats: tickedButHidden(chats, ticks, byProject[index]!.projects),
      }))
    : [];
  const hiddenCount = hidden.reduce((sum, { chats }) => sum + chats.length, 0);

  const first = Math.max(0, Math.floor(scrollTop / rowHeight) - OVERSCAN);
  const shown = rows.slice(first, first + Math.ceil(MAX_HEIGHT / rowHeight) + 2 * OVERSCAN);

  return (
    <div className="space-y-2">
      {canFilter ? (
        <Input
          size="sm"
          type="search"
          value={filter}
          placeholder="Filter by title or project"
          aria-label="Filter chats"
          onChange={(event) => setFilter(event.target.value)}
          onKeyDown={(event) => {
            // The card sits in the message box's form.
            if (event.key === "Enter") event.preventDefault();
            if (event.key === "Escape" && filter !== "") {
              event.preventDefault();
              event.stopPropagation();
              setFilter("");
            }
          }}
        />
      ) : null}
      {rows.length === 0 ? (
        <p className="py-1 text-xs text-muted-foreground">
          {filtering ? "No chats match." : "No chats left to allow."}
        </p>
      ) : (
        <div
          role="group"
          aria-label="Chats to allow"
          className="-mx-2 overflow-y-auto overscroll-contain rounded-lg bg-foreground/[0.03]"
          style={{ maxHeight: MAX_HEIGHT }}
          onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
          data-testid="chat-read-list"
        >
          <div style={{ height: rows.length * rowHeight }}>
            <div style={{ transform: `translateY(${first * rowHeight}px)` }}>
              {shown.map((row) =>
                row.kind === "group" ? (
                  <GroupRow
                    key={row.key}
                    row={row}
                    height={rowHeight}
                    ticks={ticksByList.get(row.listKey)}
                    disabled={disabled}
                    onTick={onTick}
                    onToggle={() =>
                      setToggled((current) => {
                        const next = new Set(current);
                        if (!next.delete(row.key)) next.add(row.key);
                        return next;
                      })
                    }
                    foldable={!filtering}
                  />
                ) : (
                  // The checkbox names itself; the label only makes the whole row a target.
                  // oxlint-disable-next-line jsx-a11y/label-has-associated-control
                  <label
                    key={row.key}
                    className="flex min-w-0 cursor-pointer items-center gap-2 rounded-md ps-8 pe-2 text-sm hover:bg-foreground/[0.04]"
                    style={{ height: rowHeight }}
                  >
                    <Checkbox
                      checked={isTicked(ticksByList.get(row.listKey), row.chat)}
                      disabled={disabled}
                      aria-label={row.chat.title}
                      onCheckedChange={(on) => onTick(row.listKey, [row.chat], on)}
                    />
                    <bdi className="min-w-0 flex-1 truncate">{row.chat.title}</bdi>
                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                      {row.chat.archived === true ? "Archived · " : null}
                      <RelativeTimeLabel at={row.chat.lastActivityAt} compact />
                    </span>
                  </label>
                ),
              )}
            </div>
          </div>
        </div>
      )}
      {hiddenCount > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
          <p className="text-xs" role="status">
            {hiddenCount === 1
              ? "1 selected chat is hidden by this filter."
              : `${hiddenCount} selected chats are hidden by this filter.`}
          </p>
          <Button
            size="xs"
            variant="outline"
            disabled={disabled}
            aria-label="Unselect hidden chats"
            onClick={() => {
              for (const { key, chats } of hidden) if (chats.length > 0) onTick(key, chats, false);
            }}
          >
            Unselect
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function GroupRow({
  row,
  height,
  ticks,
  disabled,
  foldable,
  onTick,
  onToggle,
}: {
  readonly row: Extract<Row, { kind: "group" }>;
  readonly height: number;
  readonly ticks: ChatTicks | undefined;
  readonly disabled: boolean;
  readonly foldable: boolean;
  readonly onTick: (key: string, chats: readonly ChatReadRequestChat[], on: boolean) => void;
  readonly onToggle: () => void;
}) {
  const { chats, name, open } = row;
  const ticked = chats.reduce((sum, chat) => sum + (isTicked(ticks, chat) ? 1 : 0), 0);
  const count =
    ticked === chats.length || ticked === 0 ? `${chats.length}` : `${ticked} of ${chats.length}`;
  const label = (
    <>
      <bdi className={cn("min-w-0 truncate", open === null && "font-medium")}>{name}</bdi>
      <span
        className="ms-auto shrink-0 text-xs text-muted-foreground tabular-nums"
        aria-label={`${ticked} of ${chats.length} ticked`}
      >
        {count}
      </span>
    </>
  );
  return (
    <div className="flex min-w-0 items-center gap-2 px-2 text-sm" style={{ height }}>
      <Checkbox
        checked={ticked === chats.length}
        indeterminate={ticked > 0 && ticked < chats.length}
        disabled={disabled}
        aria-label={open === null ? name : `All of ${name}`}
        onCheckedChange={() => onTick(row.listKey, chats, ticked < chats.length)}
      />
      {open === null || !foldable ? (
        <span className="flex min-w-0 flex-1 items-center gap-1.5">{label}</span>
      ) : (
        <button
          type="button"
          className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md text-start focus-ring outline-none"
          aria-expanded={open}
          onClick={onToggle}
        >
          <ChevronRightIcon
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform",
              open && "rotate-90",
            )}
          />
          {label}
        </button>
      )}
    </div>
  );
}
