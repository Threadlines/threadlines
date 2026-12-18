import { useLayoutEffect, useRef, useState } from "react";
import type { SideTurnId } from "@threadlines/contracts";
import type { TimestampFormat } from "@threadlines/contracts/settings";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { cn } from "~/lib/utils";
import { type ProviderInstanceEntry, providerInstanceShowsBadge } from "../../providerInstances";
import { roomAgentKey, type RoomAgentLabel, type RoomAgentNames } from "../../rooms";
import { Button } from "../ui/button";
import { TickingText } from "../ui/TickingText";
import { activityStepFromWorkLogEntry } from "./activitySteps";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { RoomReviewTag } from "./RoomReviewTag";
import { WorkingAnchorDots } from "./WorkingAnchorDots";
import {
  sideLive,
  sideAnswerLiveWork,
  sideEndedAt,
  sideReviewGroup,
  sideResult,
  type SideAnswerView,
} from "./sideAnswers";

type Agents = ReadonlyMap<string, RoomAgentLabel> | null;
interface RowProps {
  view: SideAnswerView;
  agents: Agents;
  names: RoomAgentNames | null;
  /** A short note at the end of the tail: "queued for Opus 5.5". */
  note?: string | null;
  /** What a finished row says in place of its result. */
  tail?: string;
  stop?: (id: SideTurnId) => void;
  open: boolean;
  toggle: () => void;
}
export function SideRow({ view, agents, names, note, tail, stop, open, toggle }: RowProps) {
  const agent = agents?.get(roomAgentKey(view.participantId));
  const name = agent?.name ?? "Former agent";
  const live = sideLive(view);
  const title =
    view.state === "stopping"
      ? "Stopping"
      : live
        ? sideAnswerLiveWork(view, names).step ||
          view.answer?.text.trim().slice(-300) ||
          (view.steps.length ? "Thinking" : "Starting")
        : (tail ?? sideResult(view));
  const canStop = stop && view.state === "answering";
  return (
    <div
      className="side-row relative isolate flex min-w-0 items-center text-[13px]"
      data-side-summary=""
    >
      {/* The hover backing is a layer of this button, drawn behind it. The
          row's own box stays put, so the rise still measures it and the text
          keeps its left edge under the heading. The backing starts 8px left
          of the agent's mark. In the chat that is where the branch line ends.
          It stops short of Stop, which is a button of its own with its own
          hover. Above the composer a row with no Stop reaches 8px past its
          text on the right instead. */}
      <button
        type="button"
        aria-expanded={open}
        onClick={toggle}
        className={cn(
          "relative flex h-full min-w-0 flex-1 cursor-pointer flex-wrap items-center gap-x-2 pr-2 text-left before:absolute before:inset-y-0 before:right-0 before:-left-2 before:-z-10 before:rounded-md hover:before:bg-muted/60",
          !canStop && "in-data-side-box:pr-0 in-data-side-box:before:-right-2",
        )}
      >
        <span className="side-name flex min-w-0 items-center gap-2 font-semibold">
          <span className="flex size-3.5 shrink-0">
            {agent?.entry && <RoomAgentIcon entry={agent.entry} />}
          </span>
          <span className="truncate">{name}</span>
          {agent?.reasoning && (
            <span
              className="-ml-0.5 flex shrink-0 gap-1.5 font-normal text-muted-foreground"
              data-room-agent-reasoning=""
            >
              <span aria-hidden>·</span>
              {agent.reasoning}
            </span>
          )}
        </span>
        <span
          className={cn(
            "side-tail flex min-w-0 items-center gap-1.5",
            live || (tail !== undefined && view.state === "answered")
              ? "text-muted-foreground"
              : view.state === "failed" &&
                  (view.outcome ?? view.question.requestOutcome) !== "timeout" &&
                  "text-destructive-foreground",
          )}
        >
          {view.state === "answering" && <WorkingAnchorDots state="working" className="shrink-0" />}
          <span
            data-chat-find-body={!stop && !view.answer ? "" : undefined}
            dir={live ? "rtl" : "ltr"}
            className="truncate text-left"
          >
            <bdi>{title}</bdi>
          </span>
          {note && (
            <span className="max-w-1/2 shrink-0 truncate text-xs text-muted-foreground">
              {note}
            </span>
          )}
        </span>
        <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground tabular-nums">
          {live ? (
            <WorkingTimer createdAt={view.question.createdAt} />
          ) : (
            formatWorkingDuration(
              Date.parse(sideEndedAt(view)) - Date.parse(view.question.createdAt),
            )
          )}
        </span>
        <ChevronRightIcon
          aria-hidden
          className={cn("side-chevron size-3 shrink-0 text-muted-foreground", open && "rotate-90")}
        />
      </button>
      {canStop && (
        <Button
          variant="ghost"
          size="xs"
          aria-label={`Stop ${view.kind === "review" ? "review" : "answer"} by ${name}`}
          className="side-stop -mr-2 ml-1 text-muted-foreground hover:text-foreground"
          onClick={() => stop(view.sideTurnId)}
        >
          Stop
        </Button>
      )}
    </div>
  );
}

function SideDetails({ view, names }: { view: SideAnswerView; names: RoomAgentNames | null }) {
  const end = useRef(true);
  const area = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = area.current;
    if (el && end.current) el.scrollTop = el.scrollHeight;
  });
  return (
    <div
      className="max-h-60 overflow-y-auto overscroll-contain pb-2 pl-[22px] text-sm leading-5 wrap-anywhere"
      ref={area}
      onScroll={(e) => {
        const el = e.currentTarget;
        end.current = el.scrollHeight - el.scrollTop - el.clientHeight < 4;
      }}
    >
      {view.steps.map((entry) => {
        const step = activityStepFromWorkLogEntry(entry, { roomAgentNames: names });
        return step ? (
          <p key={step.id} className="text-xs leading-5 text-muted-foreground">
            {step.running && sideLive(view) ? step.liveLabel : step.label}
          </p>
        ) : null;
      })}
      <p className="whitespace-pre-wrap">
        {view.answer?.text ||
          (view.steps.length ? null : sideLive(view) ? "No steps yet." : sideResult(view))}
      </p>
    </div>
  );
}

export function SideBox({
  views,
  visible,
  agents,
  names,
  timestampFormat,
  stop,
  changed,
}: {
  views: readonly SideAnswerView[];
  visible: ReadonlySet<SideTurnId>;
  agents: Agents;
  names: RoomAgentNames | null;
  timestampFormat: TimestampFormat;
  stop: (id: SideTurnId) => void;
  changed: () => void;
}) {
  const [open, setOpen] = useState(new Set<SideTurnId>());
  const groups = new Map<string, SideAnswerView[]>();
  for (const view of views) {
    if (view.kind !== "review" && view.askedBy) continue;
    const id = view.kind === "review" ? sideReviewGroup(view) : view.sideTurnId;
    const group = groups.get(id) ?? [];
    group.push(view);
    groups.set(id, group);
  }
  return (
    <div
      data-side-box=""
      className="mx-auto flex w-[calc(100%-1.5rem)] flex-col overflow-y-auto overscroll-contain rounded-t-xl border border-b-0 border-border bg-card pb-1"
      onPointerEnter={changed}
      onPointerLeave={changed}
      onFocus={changed}
      onBlur={changed}
    >
      {[...groups].map(([key, group]) => {
        const shown = group.filter((v) => visible.has(v.sideTurnId));
        if (!shown.length) return null;
        const first = group[0]!;
        return (
          // A group with no heading keeps its first row's backing off the edge above.
          <div
            key={key}
            className={cn("shrink-0 px-3 first:mt-auto", first.kind !== "review" && "pt-1")}
          >
            {first.kind === "review" && (
              <div
                data-side-header={key}
                className="flex h-8 min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
              >
                <span className="truncate">
                  <span className="font-medium text-foreground">
                    Independent {group.length === 1 ? "review" : "reviews"}
                  </span>{" "}
                  for{" "}
                  {first.askedBy
                    ? (agents?.get(roomAgentKey(first.askedBy.participantId))?.name ?? "the caller")
                    : "you"}
                </span>
                {group.length > 1 && (
                  <span className="ml-auto shrink-0 tabular-nums">
                    {group.filter((v) => !sideLive(v)).length} of {group.length} in
                  </span>
                )}
                <RoomReviewTag
                  request={first.question}
                  timestampFormat={timestampFormat}
                  label="Request"
                />
              </div>
            )}
            {shown.map((view) => {
              const id = view.sideTurnId;
              return (
                <div key={id} data-side-seat={id}>
                  <SideRow
                    view={view}
                    agents={agents}
                    names={names}
                    stop={stop}
                    open={open.has(id)}
                    toggle={() => {
                      const next = new Set(open);
                      if (!next.delete(id)) next.add(id);
                      setOpen(next);
                      changed();
                    }}
                  />
                  {open.has(id) && <SideDetails view={view} names={names} />}
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

function unseenCount(views: readonly SideAnswerView[]) {
  const noun = views.every((v) => v.kind === "review")
    ? "reviews"
    : views.every((v) => v.kind === "ask")
      ? "answers"
      : "replies";
  return `${views.length} new ${noun}`;
}

function scrollToBottomLabel(views: readonly SideAnswerView[], agents: Agents) {
  const first = views[0];
  if (!first) return "Scroll to bottom";
  const summary =
    views.length === 1
      ? [agents?.get(roomAgentKey(first.participantId))?.name, sideResult(first)]
          .filter(Boolean)
          .join(", ")
      : unseenCount(views);
  return "Scroll to bottom, " + summary;
}

export function ScrollToBottomButton({
  views,
  agents,
  onClick,
}: {
  views: readonly SideAnswerView[];
  agents: Agents;
  onClick: () => void;
}) {
  return (
    <div
      data-side-bottom-anchor=""
      className="page-gutters pointer-events-none absolute inset-x-0 bottom-2 z-30 flex justify-center py-1.5 [--side-gutter:--spacing(3)] sm:[--side-gutter:--spacing(5)]"
    >
      <button
        type="button"
        aria-label={scrollToBottomLabel(views, agents)}
        data-side-bottom=""
        onClick={onClick}
        className="pointer-events-auto flex h-8 max-w-full items-center justify-end overflow-hidden rounded-full border border-border/60 bg-card px-[7px] text-muted-foreground shadow-sm transition-colors hover:border-border hover:text-foreground hover:cursor-pointer"
      >
        {views.length > 0 && <UnseenReplies views={views} agents={agents} />}
        <ChevronDownIcon className="size-4 shrink-0" />
      </button>
    </div>
  );
}

function UnseenReplies({ views, agents }: { views: readonly SideAnswerView[]; agents: Agents }) {
  const first = views[0]!;
  return (
    <span
      data-unseen-replies=""
      className="flex min-w-0 items-center gap-2 overflow-hidden pr-2 pl-1 text-[13px] whitespace-nowrap text-foreground"
    >
      <span className="flex shrink-0 -space-x-1">
        {views.slice(0, 3).map((v) => {
          const agent = agents?.get(roomAgentKey(v.participantId));
          return agent?.entry ? (
            <RoomAgentIcon key={v.sideTurnId} entry={agent.entry} className="bg-card" />
          ) : null;
        })}
      </span>
      {views.length === 1 ? (
        <>
          <span className="max-w-2/5 shrink-0 truncate font-semibold">
            {agents?.get(roomAgentKey(first.participantId))?.name}
          </span>
          <span className="truncate">{sideResult(first)}</span>
        </>
      ) : (
        <span>{unseenCount(views)}</span>
      )}
    </span>
  );
}

export function RoomAgentIcon({
  entry,
  className,
  iconClassName = "size-3.5",
}: {
  entry: ProviderInstanceEntry;
  className?: string;
  /** The mark's own size, which `className` should match. */
  iconClassName?: string;
}) {
  return (
    <ProviderInstanceIcon
      instanceId={entry.instanceId}
      driverKind={entry.driverKind}
      displayName={entry.displayName}
      accentColor={entry.accentColor}
      showBadge={providerInstanceShowsBadge(entry)}
      badgeClassName="right-[-0.3rem] bottom-[-0.2rem] h-2.5 min-w-2.5 px-0 text-[6px] shadow-none"
      className={cn("size-3.5", className)}
      iconClassName={iconClassName}
    />
  );
}

export function WorkingTimer({ createdAt }: { createdAt: string }) {
  return <TickingText active compute={() => formatWorkingTimerNow(createdAt)} />;
}

export function formatWorkingDuration(elapsedMs: number): string {
  const elapsedSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
  if (elapsedSeconds < 60) {
    return `${elapsedSeconds}s`;
  }

  const hours = Math.floor(elapsedSeconds / 3600);
  const minutes = Math.floor((elapsedSeconds % 3600) / 60);
  const seconds = elapsedSeconds % 60;

  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }

  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

function formatWorkingTimerNow(startIso: string): string {
  const startedAtMs = Date.parse(startIso);
  return Number.isFinite(startedAtMs) ? formatWorkingDuration(Date.now() - startedAtMs) : "0s";
}
