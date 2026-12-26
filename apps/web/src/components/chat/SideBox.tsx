import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { SideTurnId } from "@threadlines/contracts";
import type { TimestampFormat } from "@threadlines/contracts/settings";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, XIcon } from "lucide-react";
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
  cutByRestart,
  sideLive,
  sideLiveNote,
  sideAnswerLiveWork,
  sideCount,
  sideEndedAt,
  sideEnding,
  sideLiveWords,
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
  /** Above the composer: a thinner row that keeps to one line on a phone. */
  slim?: boolean;
  /** The step to show in place of the words while the note under it says them. */
  step?: string | null;
}

/** The mark before a row's words: moving dots while the agent works, then a
 *  check for an answer or a cross for any other end. The check stays neutral.
 *  It says the agent is done, not that a review passed. */
function SideMark({ view }: { view: SideAnswerView }) {
  if (view.state === "stopping") return null;
  if (view.state === "answering")
    return <WorkingAnchorDots state="working" className="shrink-0 text-primary-graph" />;
  const Icon = view.state === "answered" ? CheckIcon : XIcon;
  return (
    <Icon
      aria-hidden
      className={cn("size-3.5 shrink-0", !sideFailed(view) && "text-foreground")}
      data-side-mark={view.state}
    />
  );
}

/** What it is doing now, or how it ended. */
function SideWords({
  view,
  names,
  tail,
}: {
  view: SideAnswerView;
  names: RoomAgentNames | null;
  tail?: string | undefined;
}) {
  if (view.state === "stopping") return "Stopping";
  if (sideLive(view))
    return (
      sideAnswerLiveWork(view, names).step ||
      sideLiveWords(view.answer?.text ?? "") ||
      (view.steps.length ? "Thinking" : "Starting")
    );
  if (tail !== undefined) return tail;
  const { status, text } = sideEnding(view);
  return (
    <>
      <span className={cn(!sideFailed(view) && "text-foreground")}>{status}</span>
      {text && ` · ${text}`}
    </>
  );
}

/** The step beside the dots while a note shows under the row. A phone has no
 *  room for it there and keeps it under the note (see index.css). */
function SideStep({ step }: { step: string | null | undefined }) {
  return step ? (
    <span className="side-step truncate text-muted-foreground">
      <bdi>{step}</bdi>
    </span>
  ) : null;
}

function sideFailed(view: SideAnswerView) {
  return (
    view.state === "failed" &&
    (view.outcome ?? view.question.requestOutcome) !== "timeout" &&
    !cutByRestart(view.error)
  );
}

const sideTone = (view: SideAnswerView) =>
  sideFailed(view) ? "text-destructive-foreground" : "text-muted-foreground";

function SideClock({ view, className }: { view: SideAnswerView; className?: string }) {
  return (
    <span
      className={cn(
        "shrink-0 font-mono text-[10.5px] text-muted-foreground tabular-nums",
        className,
      )}
    >
      {sideLive(view) ? (
        <WorkingTimer createdAt={view.question.createdAt} />
      ) : (
        formatWorkingDuration(Date.parse(sideEndedAt(view)) - Date.parse(view.question.createdAt))
      )}
    </span>
  );
}

function StopSide({
  view,
  name,
  stop,
  onTouch,
  className,
}: {
  view: SideAnswerView;
  name: string;
  stop: (id: SideTurnId) => void;
  /** What a finger does instead, where Stop only shows to a mouse. */
  onTouch?: () => void;
  className: string;
}) {
  return (
    <Button
      variant="ghost"
      size="xs"
      aria-label={`Stop ${view.kind === "review" ? "review" : "answer"} by ${name}`}
      className={cn("text-muted-foreground hover:text-foreground", className)}
      onClick={(event) => {
        const { nativeEvent } = event;
        if (onTouch && "pointerType" in nativeEvent && nativeEvent.pointerType === "touch")
          onTouch();
        else stop(view.sideTurnId);
      }}
    >
      Stop
    </Button>
  );
}

export function SideRow({
  view,
  agents,
  names,
  note,
  tail,
  stop,
  open,
  toggle,
  slim = false,
  step,
}: RowProps) {
  const agent = agents?.get(roomAgentKey(view.participantId));
  const name = agent?.name ?? "Former agent";
  const canStop = stop && view.state === "answering";
  // A slim row's Stop takes the clock's place while the row is pointed at.
  // Open, the row has its Stop underneath, which is also where touch finds it.
  const stopOverClock = slim && canStop && !open;
  return (
    <div
      className="side-row group/side relative isolate flex min-w-0 items-center text-[13px]"
      data-side-summary=""
      data-slim={slim ? "" : undefined}
    >
      {/* The hover backing is a layer of this button, drawn behind it. The
          row's own box stays put, so the rise still measures it and the text
          keeps its left edge under the heading. The backing starts 8px left
          of the agent's mark. In the chat that is where the branch line ends,
          and it stops short of Stop, which is a button of its own with its own
          hover. A slim row's Stop sits inside the row, so the backing covers
          both and reaches 8px past the text on the right. */}
      <button
        type="button"
        aria-expanded={open}
        onClick={toggle}
        className={cn(
          "relative flex h-full min-w-0 flex-1 cursor-pointer flex-wrap items-center gap-x-2 text-left before:absolute before:inset-y-0 before:-left-2 before:-z-10 before:rounded-md",
          slim
            ? "before:-right-2 group-hover/side:before:bg-muted/60"
            : "pr-2 before:right-0 hover:before:bg-muted/60",
        )}
      >
        <span className="side-name flex min-w-0 items-center gap-2 font-semibold">
          <span className="flex size-3.5 shrink-0">
            {agent?.entry && <RoomAgentIcon entry={agent.entry} />}
          </span>
          <span className="truncate">{name}</span>
          {agent?.reasoning && (
            <span
              className="side-effort -ml-0.5 flex shrink-0 gap-1.5 font-normal text-muted-foreground"
              data-room-agent-reasoning=""
            >
              <span aria-hidden>·</span>
              {agent.reasoning}
            </span>
          )}
        </span>
        <span className={cn("side-tail flex min-w-0 items-center gap-1.5", sideTone(view))}>
          <SideMark view={view} />
          <span
            data-chat-find-body={!stop && !view.answer ? "" : undefined}
            className="side-words truncate"
          >
            <bdi>
              <SideWords view={view} names={names} tail={tail} />
            </bdi>
          </span>
          <SideStep step={step} />
          {note && (
            <span className="max-w-1/2 shrink-0 truncate text-xs text-muted-foreground">
              {note}
            </span>
          )}
        </span>
        <SideClock
          view={view}
          {...(stopOverClock
            ? {
                className:
                  "min-w-11 text-right group-hover/side:opacity-0 group-has-[.side-stop:focus-visible]/side:opacity-0",
              }
            : {})}
        />
        <ChevronRightIcon
          aria-hidden
          className={cn("side-chevron size-3 shrink-0 text-muted-foreground", open && "rotate-90")}
        />
      </button>
      {canStop && (!slim || stopOverClock) && (
        <StopSide
          view={view}
          name={name}
          stop={stop}
          // A laptop with a touchscreen can hover too, so a tap on the clock
          // lands on the Stop hidden there. It opens the row instead.
          {...(slim ? { onTouch: toggle } : {})}
          className={cn(
            "side-stop",
            slim
              ? "absolute right-4 hidden opacity-0 can-hover:inline-flex group-hover/side:opacity-100 focus-visible:opacity-100"
              : "-mr-2 ml-1",
          )}
        />
      )}
    </div>
  );
}

/** Who a review is for, in the words that follow "for". */
function sideAsker(view: SideAnswerView, agents: Agents) {
  if (!view.askedBy) return "you";
  return agents?.get(roomAgentKey(view.askedBy.participantId))?.name ?? "the caller";
}

function SideDetails({
  view,
  agents,
  names,
  timestampFormat,
  stop,
}: {
  view: SideAnswerView;
  agents: Agents;
  names: RoomAgentNames | null;
  timestampFormat: TimestampFormat;
  stop: (id: SideTurnId) => void;
}) {
  const end = useRef(true);
  const area = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = area.current;
    if (el && end.current) el.scrollTop = el.scrollHeight;
  });
  return (
    <div className="pb-2 pl-[22px]">
      <div className="flex h-7 min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        {view.kind === "review" ? (
          <>
            <span className="truncate">Independent review for {sideAsker(view, agents)}</span>
            <RoomReviewTag
              request={view.question}
              timestampFormat={timestampFormat}
              label="Request"
            />
          </>
        ) : (
          <span className="truncate">{view.question.text}</span>
        )}
        {view.state === "answering" && (
          <StopSide
            view={view}
            name={agents?.get(roomAgentKey(view.participantId))?.name ?? "Former agent"}
            stop={stop}
            className="-mr-2 ml-auto"
          />
        )}
      </div>
      <div
        className="max-h-60 overflow-y-auto overscroll-contain text-sm leading-5 wrap-anywhere"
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
    </div>
  );
}

/** The next to leave for the chat is the one to read: the first in, but your own
 *  answers ahead of a review, which waits for its caller to finish writing. */
function nextToLeave(views: readonly SideAnswerView[]): SideAnswerView | undefined {
  return views
    .filter((view) => !sideLive(view))
    .toSorted(
      (a, b) =>
        Number(a.askedBy !== null) - Number(b.askedBy !== null) ||
        Date.parse(sideEndedAt(a)) - Date.parse(sideEndedAt(b)),
    )[0];
}

/** A note stays at least this long, so it can be read before the next. */
const NOTE_MS = 2500;

/**
 * The reviewer's note to show: the newest one finished, held long enough to
 * read. With several reviewers, the one that has waited longest since its last
 * turn, and has said something new, goes next.
 */
function useReviewerNote(views: readonly SideAnswerView[], held: boolean) {
  const [shown, setShown] = useState<{ id: SideTurnId; text: string } | null>(null);
  const since = useRef(0);
  const heard = useRef(new Map<SideTurnId, string>());
  const notes = views.flatMap((view) => {
    const text =
      view.kind === "review" && sideLive(view) ? sideLiveNote(view.answer?.text ?? "") : "";
    return text ? [{ id: view.sideTurnId, text }] : [];
  });
  // The one on show may have finished, and its note went with it.
  const current = notes.find((note) => note.id === shown?.id) ? shown : null;
  const key = JSON.stringify(notes);
  useEffect(() => {
    if (held) return;
    // In the order they last had a turn; -1 for one that never had.
    const turns = [...heard.current.keys()];
    const next = (JSON.parse(key) as typeof notes)
      .filter((note) => heard.current.get(note.id) !== note.text)
      .toSorted((a, b) => turns.indexOf(a.id) - turns.indexOf(b.id))[0];
    if (!next) return;
    const timer = setTimeout(
      () => {
        since.current = performance.now();
        heard.current.delete(next.id);
        heard.current.set(next.id, next.text);
        setShown(next);
      },
      current ? Math.max(0, since.current + NOTE_MS - performance.now()) : 0,
    );
    return () => clearTimeout(timer);
  }, [key, held, current]);
  const note = current ?? notes[0];
  const view = note && views.find((entry) => entry.sideTurnId === note.id);
  return view ? { view, text: note.text } : null;
}

/** The step that goes with a note: what the reviewer is on, or what comes next
 *  for a finished review. `left` is how many others are still at it. */
function peekStep(
  view: SideAnswerView,
  left: number,
  agents: Agents,
  names: RoomAgentNames | null,
): string | null {
  if (view.state === "stopping") return "Stopping";
  if (sideLive(view)) return sideAnswerLiveWork(view, names).step || "Thinking";
  if (left > 0) return `${left} still working`;
  return view.state === "answered" && view.askedBy
    ? `Handing it to ${sideAsker(view, agents)}`
    : null;
}

/**
 * What a reviewer last said and the step it is on, or what a finished review
 * came to, under the box's one row. It opens while the chat has nothing else
 * going on (see index.css for the phone's keyboard).
 */
function SidePeek({
  view,
  text,
  step,
  open,
  held,
  several,
  agents,
  names,
  onClick,
}: {
  view: SideAnswerView;
  /** Its note, while it works. */
  text: string;
  step: string | null;
  open: boolean;
  /** The pointer is on the box, so its rows stay where they are. */
  held: boolean;
  /** It shares the row with others, so the note says whose it is. */
  several: boolean;
  agents: Agents;
  names: RoomAgentNames | null;
  onClick: () => void;
}) {
  const body = useRef<HTMLSpanElement>(null);
  const size = useRef({ open: false, width: 0, height: 0, tallest: 0 });
  // The box fits its note. What a shorter one gives up goes above the box as
  // blank space, or the chat would move with each (see index.css).
  const fit = useCallback(() => {
    const el = body.current;
    const box = el?.closest<HTMLElement>("[data-side-box]");
    if (!el || !box) return;
    const last = size.current;
    const width = el.offsetWidth;
    const fresh = !last.open || width !== last.width;
    const height = held && !fresh ? Math.max(last.height, el.offsetHeight) : el.offsetHeight;
    const tallest = fresh ? height : Math.max(last.tallest, height);
    size.current = { open, width, height, tallest };
    box.style.setProperty("--side-note", `${height}px`);
    box.style.setProperty("--side-spare", `${tallest - height}px`);
  }, [open, held]);
  // On every render, so the rise measures the box as it will be.
  useLayoutEffect(fit);
  useEffect(() => {
    const observer = new ResizeObserver(fit);
    observer.observe(body.current!);
    return () => observer.disconnect();
  }, [fit]);
  const agent = agents?.get(roomAgentKey(view.participantId));
  const live = sideLive(view);
  return (
    <div className="side-peek" data-side-peek="" data-open={open ? "" : undefined} inert={!open}>
      {/* The row above is the control. This only gives it a bigger target. */}
      <button
        type="button"
        tabIndex={-1}
        onClick={onClick}
        className="block min-h-0 w-full cursor-pointer overflow-hidden text-left text-[13px] leading-[19px]"
      >
        <span ref={body} className={cn("block pb-1.5", !several && "pl-[22px]")}>
          <span
            key={`${view.sideTurnId}${live ? text : view.state}`}
            className={cn("side-note line-clamp-3 wrap-anywhere", !live && sideTone(view))}
          >
            {several && (
              <>
                {agent?.entry && (
                  <RoomAgentIcon entry={agent.entry} className="mr-1 inline-flex align-[-2px]" />
                )}
                <span className="font-semibold text-foreground">
                  {agent?.name ?? "Former agent"}
                </span>{" "}
              </>
            )}
            {live ? text : <SideWords view={view} names={names} />}
          </span>
          {step && (
            <span className="side-peek-step truncate text-xs text-muted-foreground">{step}</span>
          )}
        </span>
      </button>
    </div>
  );
}

/** How long the one line stays on a reviewer before it moves to the next. */
const LINE_TURN_MS = 4000;
/** The count says how many there are; more marks than this crowd it out. */
const LINE_MARKS = 5;

/**
 * Everything running above the composer, in one line. It gives each agent a
 * turn to say what it is doing, and a result as soon as one is in. Unfolded,
 * it is the heading over a row for each.
 */
function SideLine({
  views,
  agents,
  names,
  unfolded,
  held,
  toggle,
  peek,
}: {
  views: readonly SideAnswerView[];
  agents: Agents;
  names: RoomAgentNames | null;
  unfolded: boolean;
  /** The pointer is on it, so what it says stays put to be read. */
  held: boolean;
  toggle: () => void;
  /** Whose note shows under the line, and the step that goes with it. */
  peek: { view: SideAnswerView; step: string | null } | null;
}) {
  const [turn, setTurn] = useState(0);
  const live = views.filter(sideLive);
  const turning = !unfolded && !held && live.length > 1;
  useEffect(() => {
    if (!turning) return;
    const timer = setInterval(() => setTurn((n) => n + 1), LINE_TURN_MS);
    return () => clearInterval(timer);
  }, [turning]);
  const shown = nextToLeave(views) ?? live[turn % live.length]!;
  // The mark goes with the step beside it: "1 still working" has moving dots.
  const marked = peek ? (sideLive(peek.view) ? peek.view : (live[0] ?? peek.view)) : shown;
  // The clock is the longest wait of the ones still running.
  const longest = live.toSorted(
    (a, b) => Date.parse(a.question.createdAt) - Date.parse(b.question.createdAt),
  )[0];
  const askers = new Set(
    views.map((view) => (view.kind === "review" ? sideAsker(view, agents) : null)),
  );
  const asker = askers.size === 1 ? [...askers][0] : null;
  return (
    <button
      type="button"
      data-side-line=""
      aria-expanded={unfolded}
      onClick={toggle}
      className="side-line relative isolate flex w-full min-w-0 cursor-pointer items-center gap-2 text-left text-[13px] before:absolute before:-inset-x-2 before:inset-y-0 before:-z-10 before:rounded-md hover:before:bg-muted/60"
    >
      <span className="flex shrink-0 gap-1.25" aria-hidden>
        {views.slice(0, LINE_MARKS).map((view) => {
          const entry = agents?.get(roomAgentKey(view.participantId))?.entry;
          return entry ? <RoomAgentIcon key={view.sideTurnId} entry={entry} /> : null;
        })}
      </span>
      <span className="min-w-0 shrink-0 text-muted-foreground">
        <span className="font-semibold text-foreground">{sideCount(views)}</span>
        {asker && <span className="side-asker"> for {asker}</span>}
      </span>
      <span
        className={cn("side-tail flex min-w-0 items-center gap-1.5", !unfolded && sideTone(shown))}
      >
        {!unfolded && (
          <>
            <SideMark view={marked} />
            <span className="side-words truncate">
              <bdi>
                <span className="side-who">
                  {agents?.get(roomAgentKey(shown.participantId))?.name ?? "Former agent"}:{" "}
                </span>
                <SideWords view={shown} names={names} />
              </bdi>
            </span>
            <SideStep step={peek?.step} />
          </>
        )}
      </span>
      {!unfolded && <SideClock key={(longest ?? shown).sideTurnId} view={longest ?? shown} />}
      <ChevronRightIcon
        aria-hidden
        className={cn("size-3 shrink-0 text-muted-foreground", unfolded && "rotate-90")}
      />
    </button>
  );
}

export function SideBox({
  views,
  visible,
  agents,
  names,
  timestampFormat,
  stop,
  waiting,
  changed,
}: {
  views: readonly SideAnswerView[];
  visible: ReadonlySet<SideTurnId>;
  agents: Agents;
  names: RoomAgentNames | null;
  timestampFormat: TimestampFormat;
  stop: (id: SideTurnId) => void;
  /** Nothing else goes on in the chat: its agent is idle, or waits on a review. */
  waiting: boolean;
  changed: () => void;
}) {
  const [open, setOpen] = useState<ReadonlySet<SideTurnId>>(new Set());
  const [listOpen, setListOpen] = useState(false);
  const [keyboard, setKeyboard] = useState(false);
  // The rows there were when the pointer came in. The box grows upward, so a
  // row added now would slide another agent's Stop under the pointer. It waits
  // for the pointer to leave, as a finished one does.
  const [pointedAt, setPointedAt] = useState<ReadonlySet<SideTurnId> | null>(null);
  const seated = views.filter(
    (view) => (view.kind === "review" || !view.askedBy) && visible.has(view.sideTurnId),
  );
  const steady = pointedAt ? seated.filter((view) => pointedAt.has(view.sideTurnId)) : seated;
  const shown = steady.length > 0 ? steady : seated;
  // One is its own row. More share a line that opens into a row for each.
  const several = shown.length > 1;
  const [wasSeveral, setWasSeveral] = useState(several);
  if (several !== wasSeveral) {
    setWasSeveral(several);
    // A new pair starts folded, unless that would take away the focused row.
    setListOpen(several && keyboard);
  }
  const unfolded = !several || listOpen || shown.some((view) => open.has(view.sideTurnId));
  // A pointer the box opened under has not moved, but it is still on the box.
  const [under, setUnder] = useState(false);
  const note = useReviewerNote(shown, pointedAt !== null || !waiting);
  const leaving = nextToLeave(shown);
  const peek = leaving ? { view: leaving, text: "" } : note;
  // The agent goes back to work as its review comes in, so a result keeps the
  // box as it was until it leaves for the chat. So does a pointer on it.
  const [wasPeeking, setWasPeeking] = useState(false);
  const peeking =
    peek !== null && (leaving || pointedAt ? wasPeeking : waiting || (under && wasPeeking));
  if (peeking !== wasPeeking) setWasPeeking(peeking);
  const toggleRow = (view: SideAnswerView) => {
    const next = new Set(open);
    if (!next.delete(view.sideTurnId)) next.add(view.sideTurnId);
    // Closing the last open row leaves the list as it was.
    if (several) setListOpen(true);
    setOpen(next);
    changed();
  };
  const toggleList = () => {
    setListOpen(!unfolded);
    if (unfolded) setOpen(new Set());
    changed();
  };
  // An open row or list says all this and more.
  const peekable = peek !== null && (several ? !unfolded : !open.has(shown[0]!.sideTurnId));
  const step = peekable
    ? peekStep(peek.view, leaving ? shown.filter(sideLive).length : 0, agents, names)
    : null;
  const row = (view: SideAnswerView) => (
    <SideRow
      slim
      view={view}
      agents={agents}
      names={names}
      stop={stop}
      open={open.has(view.sideTurnId)}
      toggle={() => toggleRow(view)}
      step={several ? null : step}
    />
  );
  return (
    <div
      data-side-box=""
      data-peek={peekable && peeking ? "" : undefined}
      className="mx-auto flex w-[calc(100%-1.5rem)] flex-col overflow-y-auto overscroll-contain rounded-t-xl border border-b-0 border-border bg-card"
      onPointerEnter={() => {
        setUnder(true);
        changed();
      }}
      // A move, not an enter: the box also opens under a pointer at rest.
      onPointerMove={() => {
        if (!pointedAt) setPointedAt(new Set(shown.map((view) => view.sideTurnId)));
      }}
      onPointerLeave={() => {
        setPointedAt(null);
        setUnder(false);
        changed();
      }}
      onFocus={(event) => {
        setKeyboard(event.target.matches(":focus-visible"));
        changed();
      }}
      onBlur={() => {
        setKeyboard(false);
        changed();
      }}
    >
      <div className="mt-auto shrink-0 px-3 pt-0.75 pb-1">
        {several && (
          <div data-side-header="" className="relative">
            <SideLine
              views={shown}
              agents={agents}
              names={names}
              unfolded={unfolded}
              held={pointedAt !== null}
              toggle={toggleList}
              peek={peekable && peeking ? { view: peek.view, step } : null}
            />
            {/* A result leaves the line as its own row. It waits here, out of
                sight, so the rise has a row to lift off. */}
            {!unfolded &&
              shown
                .filter((view) => !sideLive(view))
                .map((view) => (
                  <div
                    key={view.sideTurnId}
                    data-side-seat={view.sideTurnId}
                    inert
                    className="pointer-events-none absolute inset-0"
                  >
                    <div className="opacity-0">{row(view)}</div>
                  </div>
                ))}
          </div>
        )}
        {unfolded &&
          shown.map((view) => (
            <div key={view.sideTurnId} data-side-seat={view.sideTurnId}>
              {row(view)}
              {open.has(view.sideTurnId) && (
                <SideDetails
                  view={view}
                  agents={agents}
                  names={names}
                  timestampFormat={timestampFormat}
                  stop={stop}
                />
              )}
            </div>
          ))}
        {peekable && (
          <SidePeek
            view={peek.view}
            text={peek.text}
            step={step}
            open={peeking}
            held={pointedAt !== null}
            several={several}
            agents={agents}
            names={names}
            onClick={several ? toggleList : () => toggleRow(shown[0]!)}
          />
        )}
      </div>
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
