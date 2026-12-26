/**
 * What a Feed draws (feed.ts): the bars, the line of words under them, the
 * lists those words open, and an update shortened to a line of its own.
 */
import { ChevronRightIcon, SquarePenIcon } from "lucide-react";
import {
  Fragment,
  type ReactNode,
  type RefObject,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";

import { cn, pluralize } from "~/lib/utils";
import { plainMarkdownLine } from "@threadlines/shared/sideTurns";
import type { WorkLogEntry } from "../../session-logic";
import {
  type ActivityIcon,
  type ActivityStep,
  activityStepFromWorkLogEntry,
  type StretchPart,
  summarizeStretch,
} from "./activitySteps";
import { capitalize } from "./activityWording";
import { DiffStatLabel } from "./DiffStatLabel";
import { feedStep, type FeedFacts, type FeedFile } from "./feedSteps";
import type { FeedList } from "./feedView";
import { formatWorkingDuration } from "./SideBox";
import { barEntranceRef } from "./timelineEntrance";

/** Narrower than this, a Feed draws thinner bars and shorter words. */
export const COMPACT_FEED_PX = 430;

/** How wide `ref`'s element is; null until it is drawn. */
export function useFeedWidth(ref: RefObject<HTMLElement | null>): number | null {
  const [width, setWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element === null) return;
    setWidth(element.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

/** A bar's height by what its step did, so work that changes something stands
 *  out from looking around. */
const BAR_PX: Partial<Record<ActivityIcon, number>> = {
  read: 7,
  search: 7,
  list: 7,
  git: 7,
  command: 10,
  tool: 10,
  browser: 10,
  warning: 10,
  image: 13,
  agent: 13,
  edit: 16,
  check: 16,
};
const OTHER_BAR_PX = 8;
const RUNNING_BAR_PX = 16;
/** Slots a running group holds from its first step, so it does not start as
 *  a lone dash. */
const RUNNING_SLOTS = 6;
const LOGO_PX = 18;
/** Room for "12 earlier". */
const EARLIER_PX = 64;

const WIDE = { bar: 3, gap: 10, bars: 24 } as const;
const COMPACT = { bar: 2, gap: 8, bars: 16 } as const;

export interface FeedBarGroup {
  readonly id: string;
  /** What a screen reader calls it. */
  readonly label: string;
  /** Whose bars they are: its logo stands before the first group of each run. */
  readonly agentKey: string;
  readonly logo: ReactNode;
  readonly entries: ReadonlyArray<WorkLogEntry>;
  /** Another agent's. What failed there is for that agent to say. */
  readonly review: boolean;
  /** A step of it runs right now. */
  readonly running: boolean;
  readonly open: boolean;
}

interface Bar {
  readonly id: string;
  readonly height: number;
  readonly className: string;
}

function barsOf(group: FeedBarGroup, limit: number): { bars: Bar[]; sampled: boolean } {
  const steps = group.entries.flatMap((entry) => {
    const step = feedStep(entry);
    return step === null || step.running ? [] : [step];
  });
  const room = group.running ? limit - 1 : limit;
  const sampled = steps.length > room;
  const shown = sampled
    ? Array.from({ length: room }, (_, index) => {
        const bucket = steps.slice(
          Math.floor((index * steps.length) / room),
          Math.floor(((index + 1) * steps.length) / room),
        );
        return (
          bucket.find(({ tone }) => tone === "fail") ??
          bucket.find(({ tone }) => tone === "warning") ??
          bucket.find(({ icon }) => icon === "edit") ??
          bucket[0]!
        );
      })
    : steps;
  return {
    sampled,
    bars: shown.map((step) => ({
      id: step.id,
      height: BAR_PX[step.icon] ?? OTHER_BAR_PX,
      className:
        step.tone === "fail" && !group.review
          ? "bg-destructive"
          : step.tone === "warning" && !group.review
            ? "bg-warning"
            : step.icon === "edit" && step.tone !== "fail"
              ? "bg-foreground"
              : "bg-muted-foreground/65",
    })),
  };
}

/** A bar per step, grouped by update. The newest groups that fit show, and
 *  "N earlier" stands for the rest. */
export function FeedBars({
  groups,
  width,
  onOpenGroup,
  onOpenList,
}: {
  groups: ReadonlyArray<FeedBarGroup>;
  width: number | null;
  onOpenGroup: (id: string) => void;
  onOpenList: () => void;
}) {
  const size = width !== null && width < COMPACT_FEED_PX ? COMPACT : WIDE;
  const drawn = groups.flatMap((group) => {
    const { bars, sampled } = barsOf(group, size.bars);
    // Nothing of it to draw yet: the agent asked for something and waits.
    return bars.length === 0 && !group.running ? [] : [{ group, bars, sampled }];
  });
  // Bars already there when the Feed first draws stay put; one that lands
  // later rises.
  const [atMount] = useState<ReadonlySet<string>>(
    () => new Set(drawn.flatMap(({ bars }) => bars.map(({ id }) => id))),
  );

  const widthOf = ({ group, bars }: (typeof drawn)[number]) => {
    const slots = bars.length + (group.running ? 1 : 0);
    return Math.max(14, Math.max(group.running ? RUNNING_SLOTS : 0, slots) * (size.bar + 1) - 1);
  };
  const changesAgent = (index: number) =>
    index === 0 || drawn[index - 1]!.group.agentKey !== drawn[index]!.group.agentKey;
  let first = drawn.length;
  let used = 0;
  while (first > 0) {
    const index = first - 1;
    const next = widthOf(drawn[index]!) + (changesAgent(index) ? LOGO_PX : 0);
    // A group that starts the row carries its logo whether or not the agent changes.
    const lead = index > 0 ? EARLIER_PX + (changesAgent(index) ? 0 : LOGO_PX) : 0;
    if (used + next + lead > (width ?? Number.POSITIVE_INFINITY) && first < drawn.length) break;
    used += next + size.gap;
    first = index;
  }
  if (drawn.length === 0) return null;
  const shown = drawn.slice(first);
  const earlier = drawn.slice(0, first).filter(({ group }) => !group.review).length;

  return (
    <div
      className={cn(
        "mb-2 flex h-[38px] min-w-0 items-end overflow-hidden",
        size === COMPACT ? "gap-2" : "gap-2.5",
      )}
      data-feed-bars="true"
    >
      {earlier > 0 ? (
        <button
          type="button"
          className="flex h-9 shrink-0 items-end pb-1 text-[11px] leading-[14px] whitespace-nowrap text-muted-foreground tabular-nums transition-colors duration-150 select-none hover:text-foreground"
          onClick={onOpenList}
          data-feed-earlier="true"
        >
          {earlier} earlier
        </button>
      ) : null}
      {shown.map(({ group, bars, sampled }, index) => {
        const free = group.running ? Math.max(0, RUNNING_SLOTS - bars.length - 1) : 0;
        const barWidth = size === COMPACT ? "w-0.5" : "w-[3px]";
        return (
          <button
            key={group.id}
            type="button"
            className="group/bars flex h-9 shrink-0 items-end gap-[5px]"
            aria-label={group.label}
            {...(group.review ? {} : { "aria-expanded": group.open })}
            onClick={() => onOpenGroup(group.id)}
            data-feed-group={group.id}
          >
            {index === 0 || changesAgent(first + index) ? (
              <span className="mb-1.5 flex size-[13px] shrink-0 items-center justify-center">
                {group.logo}
              </span>
            ) : null}
            <span
              className={cn(
                "flex h-full min-w-3.5 items-end gap-px border-b pb-[5px] transition-colors duration-150",
                group.open
                  ? "border-foreground"
                  : group.running
                    ? "border-transparent group-hover/bars:border-muted-foreground"
                    : "border-muted-foreground/40 group-hover/bars:border-muted-foreground",
              )}
            >
              {bars.map((bar) => (
                <span
                  key={bar.id}
                  ref={sampled || atMount.has(bar.id) ? undefined : barEntranceRef}
                  className={cn("shrink-0 origin-bottom rounded-[1px]", barWidth, bar.className)}
                  style={{ height: bar.height }}
                />
              ))}
              {group.running ? (
                <span
                  key="running"
                  className={cn("feed-bar-running shrink-0 rounded-[1px] bg-foreground", barWidth)}
                  style={{ height: RUNNING_BAR_PX }}
                  data-feed-running="true"
                />
              ) : null}
              {Array.from({ length: free }, (_, slot) => (
                <span
                  key={`free-${slot}`}
                  className={cn("h-[3px] shrink-0 rounded-[1px] bg-muted-foreground/40", barWidth)}
                />
              ))}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * What the bars add up to. The parts that list something open it. Steps fail
 * all the time while an agent works, and it goes on from them, so the red and
 * amber stay on the bars. Failed checks are red once the agent has stopped on
 * them, until somebody writes back.
 */
export function FeedWords({
  facts,
  live,
  endsChat,
  compact,
  open,
  onOpen,
}: {
  facts: FeedFacts;
  live: boolean;
  endsChat: boolean;
  compact: boolean;
  open: FeedList | null;
  onOpen: (list: FeedList) => void;
}) {
  const { files, failed, warnings, checks, others, total } = facts;
  const onlySteps =
    files.length === 0 && failed.length === 0 && warnings.length === 0 && checks === null;
  const list = (part: FeedList, text: string, bar: string) => (
    <button
      type="button"
      className="group/fact relative inline-flex items-center whitespace-nowrap transition-colors duration-150 hover:text-foreground pointer-coarse:after:absolute pointer-coarse:after:-inset-x-1 pointer-coarse:after:-inset-y-1"
      aria-expanded={open === part}
      onClick={() => onOpen(part)}
      data-feed-fact={part}
    >
      <FactBar className={bar} compact={compact} />
      <span className="group-hover/fact:underline group-hover/fact:underline-offset-3">{text}</span>
      <ChevronRightIcon
        className={cn(
          "ml-[3px] size-3 shrink-0 text-muted-foreground transition-transform duration-150",
          open === part && "rotate-90",
        )}
        aria-hidden="true"
      />
    </button>
  );
  const word = (id: string, text: string, bar: string, tone?: string) => (
    <span className={cn("inline-flex items-center whitespace-nowrap", tone)} data-feed-fact={id}>
      <FactBar className={bar} compact={compact} />
      {text}
    </span>
  );
  return (
    <div
      className={cn(
        "-mt-[3px] flex min-w-0 flex-wrap pb-[7px] text-xs leading-5 text-muted-foreground tabular-nums select-none",
        compact ? "gap-x-3" : "gap-x-4",
      )}
      data-feed-words="true"
    >
      {files.length > 0
        ? list(
            "files",
            compact ? pluralize(files.length, "file") : `Edited ${pluralize(files.length, "file")}`,
            "bg-foreground",
          )
        : word("no-files", live ? "No changes yet" : "No files changed", "bg-muted-foreground/30")}
      {failed.length > 0
        ? list(
            "failed",
            compact || total === 1
              ? `${pluralize(failed.length, "step")} failed`
              : `${failed.length} of ${total} steps failed`,
            "bg-destructive",
          )
        : null}
      {warnings.length > 0
        ? list("warnings", pluralize(warnings.length, "warning"), "bg-warning")
        : null}
      {checks === null
        ? null
        : word(
            "checks",
            checks === "stale"
              ? compact
                ? "Edited since checks"
                : "Edited since last checks"
              : checks === "earlier"
                ? "Earlier checks failed"
                : `${compact ? "Checks" : "Last checks"} ${checks}`,
            checks === "failed" ? "bg-destructive" : "bg-muted-foreground/65",
            checks === "failed" && endsChat ? "text-destructive-foreground" : undefined,
          )}
      {others > 0 && failed.length === 0 && !compact
        ? word(
            "others",
            pluralize(others, onlySteps ? "step" : "other step"),
            "h-1.5 self-end mb-[5px] bg-muted-foreground/65",
          )
        : null}
    </div>
  );
}

function FactBar({ className, compact }: { className: string; compact: boolean }) {
  return (
    <span
      className={cn(
        "block h-[11px] w-[3px] shrink-0 rounded-[1px]",
        compact ? "mr-[5px]" : "mr-1.5",
        className,
      )}
      aria-hidden="true"
    />
  );
}

/** The files the agent changed. Once the turn is done each opens its diff. */
export function FeedFiles({
  files,
  onOpenFile,
}: {
  files: ReadonlyArray<FeedFile>;
  onOpenFile: ((path: string) => void) | null;
}) {
  return (
    <ul>
      {files.map((file) => {
        const slash = file.path.lastIndexOf("/");
        const line = (
          <>
            <SquarePenIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 truncate">{file.path.slice(slash + 1)}</span>
            {file.additions !== null && file.deletions !== null ? (
              <span className="shrink-0 font-mono text-[11px]">
                <DiffStatLabel additions={file.additions} deletions={file.deletions} />
              </span>
            ) : null}
            {slash > 0 ? (
              <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">
                {file.path.slice(0, slash)}
              </span>
            ) : null}
          </>
        );
        const className =
          "flex w-full min-w-0 items-center gap-[7px] text-left text-xs leading-5 text-muted-foreground";
        return (
          <li key={file.path}>
            {onOpenFile === null ? (
              <div className={className}>{line}</div>
            ) : (
              <button
                type="button"
                className={cn(className, "transition-colors duration-150 hover:text-foreground")}
                onClick={() => onOpenFile(file.path)}
              >
                {line}
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** Looking around says little next to what an update changed or ran. */
function resultParts(steps: ReadonlyArray<ActivityStep>): ReadonlyArray<StretchPart> {
  const settled = steps.filter((step) => !step.running);
  if (settled.length === 0) return [];
  const parts = summarizeStretch(settled);
  const telling = parts.filter(({ id }) => id !== "looked");
  return (telling.length > 0 ? telling : parts)
    .slice(0, 3)
    .map((part, index) => (index === 0 ? { ...part, text: capitalize(part.text) } : part));
}

/** A note as one run of plain text, for two lines of it. */
function plainNote(text: string): string {
  return text
    .split("\n")
    .map(plainMarkdownLine)
    .filter((line) => line.length > 0)
    .join(" ");
}

/**
 * An update as a line of its own: two lines of its note, what came of it and
 * how long it took. All of it opens the update. Open, its note is above it in
 * full, and `children` lists its steps.
 */
export function FeedUpdate({
  noteText,
  entries,
  workspaceRoot,
  durationMs,
  open,
  under,
  thumbnails,
  onToggle,
  children,
}: {
  noteText: string | null;
  entries: ReadonlyArray<WorkLogEntry>;
  workspaceRoot: string | undefined;
  durationMs: number | null;
  open: boolean;
  under: "update" | "words" | "note";
  thumbnails: ReactNode;
  onToggle: () => void;
  children?: ReactNode;
}) {
  const note = useMemo(() => (noteText === null ? null : plainNote(noteText)), [noteText]);
  const parts = useMemo(
    () =>
      resultParts(
        entries.flatMap((entry) => {
          const step = activityStepFromWorkLogEntry(entry, { workspaceRoot });
          return step === null || feedStep(entry) === null ? [] : [step];
        }),
      ),
    [entries, workspaceRoot],
  );
  const opens = entries.some((entry) => feedStep(entry) !== null) || note !== null;
  const result = parts.map((part, index) => (
    <Fragment key={part.id}>
      {index > 0 ? " · " : null}
      <span
        className={part.tone === "fail" || part.tone === "warning" ? "text-foreground" : undefined}
      >
        {part.text}
      </span>
      {part.diff ? (
        <span className="ml-1.5 font-mono text-[11px]">
          <DiffStatLabel additions={part.diff.additions} deletions={part.diff.deletions} />
        </span>
      ) : null}
    </Fragment>
  ));
  const time =
    durationMs !== null && durationMs >= 1_000 ? formatWorkingDuration(durationMs) : null;
  return (
    <div
      className={cn(
        "@container",
        under !== "note" && "pt-[9px]",
        under === "update" && "border-t border-border",
      )}
      data-open-fold={open ? "header" : undefined}
    >
      <div className="relative">
        {opens ? (
          <button
            type="button"
            className="absolute -inset-x-1.5 -inset-y-1.5 rounded-[7px] transition-colors duration-150 hover:bg-muted/60"
            aria-label={note ?? parts.map(({ text }) => text).join(", ")}
            aria-expanded={open}
            onClick={onToggle}
          />
        ) : null}
        <div
          className={cn(
            "pointer-events-none relative grid select-none",
            "grid-cols-[minmax(0,1fr)_auto_auto_auto]",
          )}
        >
          {note === null ? null : (
            <div
              className={cn(
                "col-start-1 row-start-1 line-clamp-2 text-[13.5px] leading-[21px] text-muted-foreground",
                // On a narrow chat the time and the arrow are on the line below.
                !thumbnails && parts.length > 0 && "@max-[429px]:col-end-5",
              )}
              data-feed-note="true"
            >
              {note}
            </div>
          )}
          {thumbnails ? (
            <div
              className={cn(
                "pointer-events-auto flex gap-1 pt-[3px] @min-[430px]:col-start-2 @min-[430px]:row-span-2 @min-[430px]:row-start-1 @min-[430px]:pl-3.5",
                // Beside the words, or under what came of them when the note
                // is above.
                note === null
                  ? "@max-[429px]:col-span-full @max-[429px]:row-start-2"
                  : "@max-[429px]:col-start-2 @max-[429px]:col-end-5 @max-[429px]:row-start-1 @max-[429px]:justify-self-end @max-[429px]:pl-3.5 @max-[429px]:[&>*:nth-child(n+2)]:hidden",
              )}
            >
              {thumbnails}
            </div>
          ) : null}
          {parts.length > 0 ? (
            <div
              className={cn(
                "col-start-1 truncate text-xs leading-[18px] text-muted-foreground",
                note === null ? "row-start-1 leading-[21px]" : "row-start-2",
              )}
              data-feed-result="true"
            >
              {result}
            </div>
          ) : null}
          {time !== null || note !== null ? (
            <span
              className={cn(
                "col-start-3 min-w-[52px] text-right font-mono text-[10.5px] leading-[21px] text-muted-foreground",
                note === null || parts.length === 0
                  ? "row-start-1"
                  : "row-start-1 @max-[429px]:row-start-2 @max-[429px]:leading-[18px]",
              )}
            >
              {time}
            </span>
          ) : null}
          {opens ? (
            <span
              className={cn(
                "col-start-4 flex h-[21px] items-center pl-[7px] text-muted-foreground",
                note === null || parts.length === 0
                  ? "row-start-1"
                  : "row-start-1 @max-[429px]:row-start-2 @max-[429px]:h-[18px]",
              )}
            >
              <ChevronRightIcon
                className={cn(
                  "size-3 shrink-0 transition-transform duration-150",
                  open && "rotate-90",
                )}
                aria-hidden="true"
              />
            </span>
          ) : null}
        </div>
      </div>
      {open && children ? (
        <div className="mt-1 mb-0.5 border-l border-border pl-3">{children}</div>
      ) : null}
    </div>
  );
}
