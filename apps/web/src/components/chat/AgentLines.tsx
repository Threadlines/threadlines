import type { EnvironmentId, ProviderInstanceId } from "@threadlines/contracts";
import { ArrowUpRightIcon, BotIcon } from "lucide-react";
import { Fragment, type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";

import { sharedClock } from "../../hooks/useSharedTimeTick";
import { cn } from "../../lib/utils";
import { AgentFace, FACE_RING_CLASS } from "./AgentFace";
import type {
  AgentBranchStatus,
  LiveAgentStatusRoster,
  LiveAgentStatusRow,
  TurnAgentSummary,
  TurnAgentSummaryTone,
} from "./agentsPanel.logic";
import { LIVE_AGENT_LINE_LIMIT } from "./agentsPanel.logic";
import { formatWorkingDuration } from "./SideBox";

/**
 * The small lines under a turn for the agents it set going: one per live
 * subagent, one per thread it started. Each hangs off a rail that drops from
 * its heading's icon (index.css, [data-agent-rail-head] and
 * [data-agent-rail-line]), with the agent's face where its elbow ends.
 */

/** Tags the lines' motion, so a test can find or wait for it. */
export const AGENT_LINE_ANIMATION_ID = "agent-line-motion";

/** The "+N more active" line's id among the lines. */
const MORE_LINE_ID = "agent-lines:more";

const TONE_CLASS: Record<TurnAgentSummaryTone, string | undefined> = {
  default: undefined,
  warning: "text-warning-foreground",
  destructive: "text-destructive-foreground",
};

/** A heading's 12px icon, drawn half a pixel left so its centered stem lands
 *  on the rail's pixel column instead of straddling two. */
export const RAIL_HEAD_ICON_VIEWBOX = "1 0 24 24";

/** `3 subagents · 1 done · 1 needs you`: the turn's agents as plain text, the
 *  part that needs the user in the warning tone and failures in the
 *  destructive one. One button that opens the agents panel. */
export function TurnAgentCount({
  summary,
  onOpen,
  className,
}: {
  summary: TurnAgentSummary;
  onOpen: () => void;
  className?: string | undefined;
}) {
  return (
    <button
      type="button"
      className={cn(
        "inline-flex min-w-0 cursor-pointer items-center transition-colors duration-150",
        className,
      )}
      aria-label={`${summary.text}. Open the agents panel.`}
      data-turn-agents-summary="true"
      onClick={onOpen}
    >
      <span className="truncate">
        {summary.parts.map((part, index) => (
          <Fragment key={part.text}>
            {index > 0 ? (
              <span aria-hidden="true" className="whitespace-pre opacity-60">
                {" · "}
              </span>
            ) : null}
            <span className={TONE_CLASS[part.tone]} data-turn-agents-part={part.tone}>
              {part.text}
            </span>
          </Fragment>
        ))}
      </span>
    </button>
  );
}

/** The line that heads a turn's subagents: the agents icon and the count. */
export function TurnAgentsHeading({
  summary,
  onOpen,
  railed,
  className,
}: {
  summary: TurnAgentSummary;
  onOpen: () => void;
  /** Lines hang below, so the rail drops from the icon. */
  railed: boolean;
  className?: string | undefined;
}) {
  return (
    <div
      className={cn(
        "flex h-5 min-w-0 items-center gap-[7px] text-xs leading-5 text-foreground/80",
        className,
      )}
      data-turn-agents-line="true"
      data-agent-rail-head={railed ? "true" : undefined}
    >
      <BotIcon
        aria-hidden="true"
        viewBox={RAIL_HEAD_ICON_VIEWBOX}
        className="size-3 shrink-0 text-muted-foreground/60"
      />
      <TurnAgentCount summary={summary} onOpen={onOpen} className="hover:text-foreground" />
    </div>
  );
}

/**
 * An elapsed clock ("1m 29s") that reads the app's shared one-second clock and
 * writes its own text, so every line ticks on the same beat and a tick never
 * re-renders the line around it.
 */
export function AgentLineClock({
  startedAt,
  className,
}: {
  startedAt: string;
  className?: string | undefined;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const clock = sharedClock(1_000);
    const update = () => {
      if (ref.current) ref.current.textContent = formatElapsed(startedAt, clock.getSnapshot());
    };
    update();
    return clock.subscribe(update);
  }, [startedAt]);
  return (
    <span
      ref={ref}
      className={cn(
        "font-mono text-[11px] whitespace-nowrap text-muted-foreground tabular-nums transition-colors duration-150",
        className,
      )}
      data-agent-line-clock="true"
    >
      {formatElapsed(startedAt, sharedClock(1_000).getSnapshot())}
    </span>
  );
}

function formatElapsed(startedAt: string, nowMs: number): string {
  const startedAtMs = Date.parse(startedAt);
  return Number.isFinite(startedAtMs) ? formatWorkingDuration(nowMs - startedAtMs) : "0s";
}

function prefersReducedMotion(): boolean {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

function canAnimate(element: Element | null): element is HTMLElement {
  return (
    element instanceof HTMLElement &&
    typeof element.animate === "function" &&
    !prefersReducedMotion()
  );
}

/** A line that joined lines already on screen: its elbow draws in, then its
 *  face and words fade in. Script animations, so a move in the DOM keeps their
 *  clock (timelineEntrance.ts). */
export function playAgentLineEntrance(line: Element | null) {
  if (!canAnimate(line)) return;
  line.animate([{ clipPath: "inset(0 100% 100% 0)" }, { clipPath: "inset(0)" }], {
    duration: 150,
    easing: "ease-out",
    pseudoElement: "::before",
    id: AGENT_LINE_ANIMATION_ID,
  });
  for (const child of line.children) {
    // From-only: each part fades to its own resting opacity, so the hidden
    // hover arrow stays hidden.
    child.animate([{ offset: 0, opacity: 0 }], {
      duration: 180,
      delay: 150,
      easing: "ease-out",
      fill: "backwards",
      id: AGENT_LINE_ANIMATION_ID,
    });
  }
}

/** A line's step changed: its face sends out one soft ring and the new words
 *  rise into place. */
function playAgentLineStepChange(ping: Element | null, step: Element | null) {
  if (canAnimate(ping)) {
    ping.animate(
      [
        { transform: "scale(1)", opacity: 0.6 },
        { transform: "scale(1.6)", opacity: 0 },
      ],
      { duration: 700, easing: "ease-out", id: AGENT_LINE_ANIMATION_ID },
    );
  }
  if (canAnimate(step)) {
    step.animate(
      [
        { opacity: 0, transform: "translateY(2px)" },
        { opacity: 1, transform: "none" },
      ],
      { duration: 150, easing: "ease-out", id: AGENT_LINE_ANIMATION_ID },
    );
  }
}

/**
 * Plays the entrance on each line that joins after the first render. The
 * first render of a list, which is also every remount the virtual list makes
 * while scrolling, plays nothing.
 */
export function useAgentLineEntrances(
  container: RefObject<HTMLElement | null>,
  lineIds: ReadonlyArray<string>,
  heading?: RefObject<HTMLElement | null>,
) {
  const seenRef = useRef<ReadonlySet<string> | null>(null);
  const key = lineIds.join("\n");
  useLayoutEffect(() => {
    const seen = seenRef.current;
    const ids = key.length === 0 ? [] : key.split("\n");
    seenRef.current = new Set(ids);
    if (seen === null || container.current === null) return;
    const headingElement = heading?.current ?? null;
    if (seen.size === 0 && ids.length > 0 && canAnimate(headingElement)) {
      // The first line brings its heading: the heading fades in with it.
      headingElement.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: 180,
        easing: "ease-out",
        id: AGENT_LINE_ANIMATION_ID,
      });
    }
    for (const line of container.current.querySelectorAll<HTMLElement>("[data-agent-line-id]")) {
      const id = line.dataset.agentLineId;
      if (id !== undefined && !seen.has(id)) playAgentLineEntrance(line);
    }
  }, [container, heading, key]);
}

/** Lines in the order they had when the pointer came in, while it stays:
 *  a line that changes state never jumps under the pointer. New lines go last. */
function useOrderHeldUnderPointer<T extends { readonly key: string }>(rows: ReadonlyArray<T>) {
  const [heldOrder, setHeldOrder] = useState<ReadonlyArray<string> | null>(null);
  const ordered =
    heldOrder === null
      ? rows
      : [
          ...heldOrder.flatMap((key) => rows.find((row) => row.key === key) ?? []),
          ...rows.filter((row) => !heldOrder.includes(row.key)),
        ];
  return {
    rows: ordered,
    onPointerEnter: () => setHeldOrder(ordered.map((row) => row.key)),
    onPointerLeave: () => setHeldOrder(null),
  };
}

/** The 16px marker at the end of an elbow: a face, or the overflow ring. */
const LINE_MARKER_CLASS = "relative ml-[11px] flex size-4 shrink-0";

/** A line's face, with the ring it sends out when its step changes. */
export function AgentLineFace({
  status,
  provider,
  threadInstanceId,
  threadDriverKind,
  environmentId,
  pingRef,
}: {
  status: AgentBranchStatus;
  provider: LiveAgentStatusRow["provider"];
  threadInstanceId: ProviderInstanceId | null | undefined;
  threadDriverKind: string | null | undefined;
  environmentId?: EnvironmentId | null | undefined;
  pingRef?: RefObject<HTMLSpanElement | null>;
}) {
  return (
    <span aria-hidden="true" className={LINE_MARKER_CLASS} data-agent-line-face={status}>
      <AgentFace
        size="xs"
        status={status}
        provider={provider}
        threadInstanceId={threadInstanceId}
        threadDriverKind={threadDriverKind}
        environmentId={environmentId}
      />
      {pingRef ? (
        <span
          ref={pingRef}
          className={cn(
            "pointer-events-none absolute inset-0 rounded-full border opacity-0",
            FACE_RING_CLASS[status],
          )}
          data-agent-line-ping="true"
        />
      ) : null}
    </span>
  );
}

/** The step a line shows, worded for its label too. */
function liveAgentStepLabel(row: LiveAgentStatusRow): string {
  if (row.status !== "waiting") return row.step ?? "";
  return row.step ? `Needs you, ${row.step}` : "Needs you";
}

function LiveAgentLine({
  row,
  last,
  threadInstanceId,
  threadDriverKind,
  onOpen,
}: {
  row: LiveAgentStatusRow;
  last: boolean;
  threadInstanceId: ProviderInstanceId | null | undefined;
  threadDriverKind: string | null | undefined;
  onOpen: (agentThreadId: string | null) => void;
}) {
  const pingRef = useRef<HTMLSpanElement>(null);
  const stepRef = useRef<HTMLSpanElement>(null);
  // What the line says; a change to it, and only that, plays the ping. A
  // fresh mount (a remount while scrolling) starts from what it shows.
  const shown = `${row.status}\n${row.step ?? ""}`;
  const shownRef = useRef(shown);
  useLayoutEffect(() => {
    if (shownRef.current === shown) return;
    shownRef.current = shown;
    playAgentLineStepChange(pingRef.current, stepRef.current);
  }, [shown]);
  const stepLabel = liveAgentStepLabel(row);

  return (
    <button
      type="button"
      className="group/agent-line col-span-full grid h-[22px] min-w-0 cursor-pointer grid-cols-subgrid items-center text-left text-xs leading-[22px] text-foreground/85 outline-none focus-ring"
      data-agent-line-id={row.key}
      data-agent-rail-line={last ? "end" : "through"}
      data-turn-live-agent-status="true"
      data-turn-live-agent-state={row.status}
      title={`${row.name}: ${stepLabel}`}
      aria-label={`Open ${row.name}: ${stepLabel}`}
      onClick={() => onOpen(row.agentThreadId)}
    >
      <AgentLineFace
        status={row.status}
        provider={row.provider}
        threadInstanceId={threadInstanceId}
        threadDriverKind={threadDriverKind}
        pingRef={pingRef}
      />
      <span
        className="truncate font-medium transition-colors duration-150 group-hover/agent-line:text-foreground"
        data-turn-live-agent-name="true"
      >
        {row.name}
      </span>
      <span
        ref={stepRef}
        className="truncate text-muted-foreground transition-colors duration-150 group-hover/agent-line:text-foreground"
        data-turn-live-agent-action="true"
      >
        {row.status === "waiting" ? (
          <>
            <span
              className="font-medium text-warning-foreground"
              data-turn-live-agent-needs-you="true"
            >
              Needs you
            </span>
            {row.step ? (
              <>
                <span className="whitespace-pre opacity-60">{" · "}</span>
                {row.step}
              </>
            ) : null}
          </>
        ) : (
          row.step
        )}
      </span>
      <AgentLineClock
        startedAt={row.startedAt}
        className="justify-self-end pl-0.5 group-hover/agent-line:text-foreground @max-[360px]/agent-lines:hidden"
      />
    </button>
  );
}

/**
 * The turn's live subagents: under a heading with their count (when there is
 * one to give), a line each, up to the roster's limit, then "+N more active".
 * Rendered for as long as its row is, empty or not, so a line that joins a
 * list already on screen can draw itself in.
 */
export function LiveAgentLines({
  roster,
  summary,
  headingWithoutLines = false,
  headingClassName,
  threadInstanceId,
  threadDriverKind,
  onOpenAgentsPanel,
}: {
  roster: LiveAgentStatusRoster;
  /** The count the heading gives; null draws no heading. */
  summary: TurnAgentSummary | null;
  /** Keeps the heading when no line is live (a settled group's count). */
  headingWithoutLines?: boolean;
  headingClassName?: string | undefined;
  /** The mark of the agent that spawned them, for faces nothing else names. */
  threadInstanceId: ProviderInstanceId | null | undefined;
  threadDriverKind: string | null | undefined;
  onOpenAgentsPanel: (agentThreadId: string | null) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLDivElement>(null);
  // Hold the whole order, then cap it: a line past the cap that turns
  // waiting can't jump into view under the pointer either.
  const held = useOrderHeldUnderPointer(roster.rows);
  const shown = held.rows.slice(0, LIVE_AGENT_LINE_LIMIT);
  const hiddenCount = roster.hiddenCount + held.rows.length - shown.length;
  const hasMore = hiddenCount > 0;
  const lineIds = [...shown.map((row) => row.key), ...(hasMore ? [MORE_LINE_ID] : [])];
  // A heading that stays without lines was there before the first line came.
  useAgentLineEntrances(listRef, lineIds, headingWithoutLines ? undefined : headingRef);
  const hasLines = lineIds.length > 0;
  const heading =
    summary !== null && (hasLines || headingWithoutLines) ? (
      <div ref={headingRef}>
        <TurnAgentsHeading
          summary={summary}
          onOpen={() => onOpenAgentsPanel(null)}
          railed={hasLines}
          className={headingClassName}
        />
      </div>
    ) : null;
  if (!hasLines) return heading;
  return (
    <>
      {heading}
      <div
        ref={listRef}
        className="@container/agent-lines grid min-w-0 grid-cols-[27px_fit-content(min(16rem,45%))_minmax(0,1fr)_auto] gap-x-1.5"
        data-turn-live-agent-roster="true"
        onPointerEnter={held.onPointerEnter}
        onPointerLeave={held.onPointerLeave}
      >
        {shown.map((row, index) => (
          <LiveAgentLine
            key={row.key}
            row={row}
            last={!hasMore && index === shown.length - 1}
            threadInstanceId={threadInstanceId}
            threadDriverKind={threadDriverKind}
            onOpen={onOpenAgentsPanel}
          />
        ))}
        {hasMore ? (
          <button
            type="button"
            className="col-span-full grid h-[22px] min-w-0 cursor-pointer grid-cols-subgrid items-center text-left text-[11px] leading-[22px] text-muted-foreground outline-none transition-colors duration-150 hover:text-foreground focus-ring"
            data-agent-line-id={MORE_LINE_ID}
            data-agent-rail-line="end"
            data-turn-live-agent-overflow="true"
            aria-label={`Open ${hiddenCount.toLocaleString()} more active ${hiddenCount === 1 ? "subagent" : "subagents"}`}
            onClick={() => onOpenAgentsPanel(null)}
          >
            <span
              aria-hidden="true"
              className={cn(
                LINE_MARKER_CLASS,
                "items-center justify-center gap-[1.5px] rounded-full border-[1.5px] border-primary-graph/55",
              )}
            >
              <i className="block size-0.5 rounded-full bg-primary-graph/80" />
              <i className="block size-0.5 rounded-full bg-primary-graph/80" />
              <i className="block size-0.5 rounded-full bg-primary-graph/80" />
            </span>
            <span className="col-[2/-1] min-w-0 truncate">
              +{hiddenCount.toLocaleString()} more active
            </span>
          </button>
        ) : null}
      </div>
    </>
  );
}

/** The up-right arrow a thread line shows on hover; its space stays reserved. */
export function AgentLineGoArrow({ groupClassName }: { groupClassName: string }) {
  return (
    <ArrowUpRightIcon
      aria-hidden="true"
      strokeWidth={2.75}
      className={cn(
        "-ml-0.5 size-2.5 shrink-0 text-muted-foreground opacity-0 transition-opacity duration-150",
        groupClassName,
      )}
    />
  );
}
