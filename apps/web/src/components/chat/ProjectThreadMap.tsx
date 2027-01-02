import {
  parseScopedThreadKey,
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@threadlines/client-runtime";
import { PULL_REQUEST_SETTLED_LIST_LIMIT, type ScopedProjectRef } from "@threadlines/contracts";
import { useNavigate } from "@tanstack/react-router";
import { ChevronRightIcon } from "lucide-react";
import {
  type CSSProperties,
  type ReactNode,
  useId,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";
import { useShallow } from "zustand/react/shallow";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useRelativeTimeTick } from "../../hooks/useRelativeTimeTick";
import {
  PULL_REQUEST_SETTLED_REFETCH_INTERVAL_MS,
  usePullRequestLists,
} from "../../lib/pullRequestsReactQuery";
import { threadRowActivityAt } from "../../lib/threadSort";
import { cn } from "../../lib/utils";
import {
  selectProjectsAcrossEnvironments,
  selectSidebarThreadsAcrossEnvironments,
  useStore,
} from "../../store";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  formatRelativeTimeLabel,
  formatRelativeTimeShortLabel,
  formatWorkingDurationLabel,
} from "../../timestampFormat";
import type { SidebarThreadSummary } from "../../types";
import { useUiStateStore } from "../../uiStateStore";
import {
  formatPullRequestSelection,
  linkThreadsToPullRequests,
  pullRequestEntryHost,
  pullRequestEntryKey,
  pullRequestEntryRepository,
  pullRequestRepositoryScope,
  pullRequestsOnProjectRepositories,
  type PullRequestEntry,
} from "../pull-requests/pullRequests.logic";
import { mergeThreadLastSeenAt, resolveThreadStatusPill } from "../Sidebar.logic";
import { riseDelay } from "../ThreadlinesFigure";
import {
  deriveThreadMapLanes,
  deriveThreadMapMerges,
  layoutThreadMap,
  THREAD_MAP_EXPANDED_LANES,
  THREAD_MAP_MIN_DRAWN_WIDTH,
  THREAD_MAP_LOOP_LABEL_WIDTH,
  threadMapStatusWord,
  type ThreadMapCounts,
  type ThreadMapLane,
  type ThreadMapTone,
} from "./ProjectThreadMap.logic";

/** The sidebar's status-dot colours, as text colour so SVG can draw with them. */
export const THREAD_MAP_TONE_CLASS: Readonly<Record<ThreadMapTone, string>> = {
  amber: "text-amber-500 dark:text-amber-300/90",
  red: "text-red-500 dark:text-red-400/90",
  violet: "text-violet-500 dark:text-violet-300/90",
  blue: "text-primary-graph",
  cyan: "text-cyan-500 dark:text-cyan-300/90",
  emerald: "text-emerald-500 dark:text-emerald-300/90",
};

/** Status words read as text, so they take the darker shade of each tone in light mode. */
const STATUS_TEXT_CLASS: Readonly<Record<ThreadMapTone, string>> = {
  amber: "text-amber-700 dark:text-amber-300",
  red: "text-red-600 dark:text-red-400",
  violet: "text-violet-600 dark:text-violet-300",
  blue: "text-primary-readable",
  cyan: "text-cyan-700 dark:text-cyan-300",
  emerald: "text-emerald-700 dark:text-emerald-300",
};

/** How often the week-long merge window is re-read against the clock. */
const MERGE_WINDOW_CLOCK_INTERVAL_MS = 60_000;

/** The gutter line's place in the rows layout, from the map's left edge. */
export const THREAD_MAP_GUTTER_X = 10;

export interface MapLane extends ThreadMapLane {
  readonly thread: SidebarThreadSummary;
}

export interface MapLoop {
  readonly key: string;
  readonly entry: PullRequestEntry;
  /** The thread that was working this pull request, when one still is on record. */
  readonly thread: SidebarThreadSummary | null;
}

/**
 * The threads each draft is holding for its first message. They exist on the
 * server before anything is sent, and a map that drew them would show the
 * user's own empty new thread as a branch.
 */
export function useUnsentDraftThreadKeys(): ReadonlySet<string> {
  const keys = useComposerDraftStore(
    useShallow((store) =>
      Object.values(store.draftThreadsByThreadKey).flatMap((draft) =>
        draft.promotedTo
          ? []
          : [scopedThreadKey(scopeThreadRef(draft.environmentId, draft.threadId))],
      ),
    ),
  );
  return useMemo(() => new Set(keys), [keys]);
}

/** A thread's status the way the sidebar shows it, with the read state it merges. */
export function useThreadStatusLabel() {
  const seenThreadOverlays = useUiStateStore((store) => store.seenThreadOverlays);
  const threadSeedVisitedAtById = useUiStateStore((store) => store.threadSeedVisitedAtById);
  return useMemo(
    () => (thread: SidebarThreadSummary, key: string) => {
      // The same read state the sidebar merges, or finished work the user has
      // already looked at would come back as unread here.
      const lastVisitedAt = mergeThreadLastSeenAt({
        overlayAt: seenThreadOverlays[key]?.at,
        serverLastSeenAt: thread.lastSeenAt,
        seedAt: threadSeedVisitedAtById[key],
      });
      return (
        resolveThreadStatusPill({
          thread: { ...thread, ...(lastVisitedAt !== undefined ? { lastVisitedAt } : {}) },
        })?.label ?? null
      );
    },
    [seenThreadOverlays, threadSeedVisitedAtById],
  );
}

/** Both maps show the last week of merges while they are on screen. */
export function useMapMergedPullRequests(enabled = true) {
  const mergedPullRequests = usePullRequestLists({
    state: "merged",
    refetchIntervalMs: PULL_REQUEST_SETTLED_REFETCH_INTERVAL_MS,
    enabled,
  });
  return {
    known: !mergedPullRequests.isPending && !mergedPullRequests.isUnavailable,
    entries: mergedPullRequests.entries,
  };
}

/**
 * What the map draws for one logical project (or for general chats): its
 * threads, most pressing first, and the pull requests that landed on its
 * repository this week.
 */
function useProjectThreadMap(input: {
  readonly memberProjectRefs: readonly ScopedProjectRef[];
  readonly withMerges: boolean;
  readonly expanded: boolean;
}) {
  const { memberProjectRefs, withMerges, expanded } = input;
  const threads = useStore(useShallow(selectSidebarThreadsAcrossEnvironments));
  const projects = useStore(useShallow(selectProjectsAcrossEnvironments));
  const statusLabelOf = useThreadStatusLabel();
  const unsentDraftThreadKeys = useUnsentDraftThreadKeys();
  const merged = useMapMergedPullRequests(withMerges);
  // "This week" moves, slowly: a merge ages out of the window on its own.
  const nowMs = useRelativeTimeTick(MERGE_WINDOW_CLOCK_INTERVAL_MS);

  return useMemo(() => {
    const memberKeys = new Set(memberProjectRefs.map(scopedProjectKey));
    const isMember = (item: Pick<SidebarThreadSummary, "environmentId" | "projectId">) =>
      memberKeys.has(scopedProjectKey(scopeProjectRef(item.environmentId, item.projectId)));
    const projectThreads = threads.filter(isMember);
    const threadByKey = new Map<string, SidebarThreadSummary>();
    const inputs = projectThreads.flatMap((thread) => {
      if (thread.archivedAt !== null) return [];
      const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      if (unsentDraftThreadKeys.has(key)) return [];
      threadByKey.set(key, thread);
      return [
        {
          key,
          title: thread.title,
          createdAt: thread.createdAt,
          activityAt: threadRowActivityAt(thread),
          statusLabel: statusLabelOf(thread, key),
        },
      ];
    });
    const { lanes, counts, moreCount } = deriveThreadMapLanes(inputs, { expanded });

    const memberProjects = projects.filter((project) =>
      memberKeys.has(scopedProjectKey(scopeProjectRef(project.environmentId, project.id))),
    );
    const scopedMerges =
      withMerges && merged.known
        ? pullRequestsOnProjectRepositories(merged.entries, memberProjects)
        : [];
    const merges = deriveThreadMapMerges({
      entries: scopedMerges.map((entry) => ({
        key: pullRequestEntryKey(entry),
        repositoryScope: pullRequestRepositoryScope(entry),
        settledAt: entry.settledAt,
        entry,
      })),
      nowMs,
      listLimit: PULL_REQUEST_SETTLED_LIST_LIMIT,
    });
    // Looked up across every thread of the project, wrapped ones included: the
    // thread whose pull request merged is usually the one that got filed away.
    const threadsByPullRequest = linkThreadsToPullRequests(
      merges.loops.map((loop) => loop.entry),
      projectThreads,
      memberProjects,
    );

    return {
      hasAnyThread: inputs.length > 0,
      counts,
      moreCount,
      mergedCount: merges.count,
      mergedCountIsFloor: merges.countIsFloor,
      lanes: lanes.flatMap((lane): MapLane[] => {
        const thread = threadByKey.get(lane.key);
        return thread ? [{ ...lane, thread }] : [];
      }),
      loops: merges.loops.map((loop): MapLoop => ({
        key: loop.key,
        entry: loop.entry,
        thread: threadsByPullRequest.get(loop.key)?.[0] ?? null,
      })),
    };
  }, [
    expanded,
    memberProjectRefs,
    merged.entries,
    merged.known,
    nowMs,
    projects,
    statusLabelOf,
    threads,
    unsentDraftThreadKeys,
    withMerges,
  ]);
}

/** The element's width, measured before paint and kept current. */
export function useMeasuredWidth(element: HTMLElement | null): number | null {
  const [width, setWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!element) return;
    const measure = () => setWidth(element.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return width;
}

/** "working · 4m", "approval · 12m", "finished · 38m", or "2d ago" for a recent thread. */
function laneStatusText(lane: MapLane, nowMs: number): string {
  const word = threadMapStatusWord(lane);
  if (word === null) return formatRelativeTimeLabel(lane.activityAt, nowMs);
  // A running check keeps the lane's place, but its clock starts with the check.
  const startedAt =
    lane.thread.scheduledAttention?.quiet === false
      ? (lane.thread.latestUserMessageAt ?? lane.thread.updatedAt ?? lane.thread.createdAt)
      : lane.activityAt;
  const time =
    lane.group === "working"
      ? formatWorkingDurationLabel(startedAt, nowMs)
      : formatRelativeTimeShortLabel(lane.activityAt, nowMs);
  return time === "now" ? word : `${word} · ${time}`;
}

function LaneStatus({ lane, nowMs }: { lane: MapLane; nowMs: number }) {
  return (
    <span
      className={cn(
        "shrink-0 font-mono text-[11px] leading-4 whitespace-nowrap",
        lane.tone === null ? "text-muted-foreground" : STATUS_TEXT_CLASS[lane.tone],
      )}
    >
      {laneStatusText(lane, nowMs)}
    </span>
  );
}

/** A lane's end: a halo for running work, a ring for work stopped on the user, a dot otherwise. */
function LaneTip({
  lane,
  x,
  y,
  active,
  style,
}: {
  lane: ThreadMapLane;
  x: number;
  y: number;
  active: boolean;
  style?: CSSProperties;
}) {
  if (lane.tone === null) {
    return (
      <circle
        className="no-thread-node text-muted-foreground"
        cx={x}
        cy={y}
        fill="currentColor"
        opacity="0.55"
        r={active ? 3.2 : 2.6}
        style={style}
      />
    );
  }
  return (
    <g className={cn("no-thread-node", THREAD_MAP_TONE_CLASS[lane.tone])} style={style}>
      {lane.group === "working" ? (
        <>
          <circle cx={x} cy={y} fill="currentColor" opacity="0.18" r={active ? 7.5 : 6} />
          <circle cx={x} cy={y} fill="currentColor" r="3.2" />
        </>
      ) : lane.group === "needsYou" ? (
        <>
          {active ? <circle cx={x} cy={y} fill="currentColor" opacity="0.16" r="7" /> : null}
          <circle
            cx={x}
            cy={y}
            fill="var(--background)"
            r="3.8"
            stroke="currentColor"
            strokeWidth="1.6"
          />
        </>
      ) : (
        <circle cx={x} cy={y} fill="currentColor" r={active ? 3.8 : 3} />
      )}
    </g>
  );
}

function moreLabel(count: number, isGeneralChat: boolean): string {
  if (isGeneralChat) return count === 1 ? "1 more chat" : `${count} more chats`;
  return count === 1 ? "1 more thread" : `${count} more threads`;
}

/**
 * The project zoom's drawing of the project being started in: the main line,
 * this week's merged pull requests looping above it, and a named branch below
 * it for each thread worth getting back to (running, blocked, freshly
 * finished, then the most recent). Every line carries its name and status, so
 * it reads without hover and every name is a button that opens what it stands
 * for. General chats draw the plain line with their recent chats.
 *
 * In a column too narrow for the drawing (a phone) the same lanes stack as
 * rows off a gutter line that runs down to the composer. The live line from
 * now to the composer is drawn by the screen around this (DraftLiveLine), off
 * the `data-draft-map-now` / `data-draft-map-gutter` anchors.
 */
export function ProjectThreadMap({
  memberProjectRefs,
  isGeneralChat = false,
  mainLabel,
}: {
  memberProjectRefs: readonly ScopedProjectRef[];
  isGeneralChat?: boolean;
  /** The main line's name: the default branch, or "general chats". */
  mainLabel: string;
}) {
  const navigate = useNavigate();
  const [expanded, setExpanded] = useState(false);
  const map = useProjectThreadMap({
    memberProjectRefs,
    withMerges: !isGeneralChat,
    expanded,
  });
  const nowMs = useRelativeTimeTick(1_000);
  const [measureElement, setMeasureElement] = useState<HTMLDivElement | null>(null);
  const width = useMeasuredWidth(measureElement);

  const openThread = (thread: SidebarThreadSummary) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id)),
    });
  };
  const openLoop = ({ entry, thread }: MapLoop) => {
    if (thread) {
      openThread(thread);
      return;
    }
    void navigate({
      to: "/pull-requests",
      search: {
        state: "merged",
        pr: formatPullRequestSelection({
          environmentId: entry.environmentId,
          projectId: entry.projectId,
          host: pullRequestEntryHost(entry),
          repository: pullRequestEntryRepository(entry),
          number: entry.number,
        }),
      },
    });
  };
  const showMore = map.moreCount > 0 || expanded;
  const moreButton = showMore ? (
    <button
      className="inline-flex min-h-8 cursor-pointer items-center gap-1 rounded-md text-sm text-muted-foreground transition-colors select-none hover:text-foreground focus-ring"
      data-testid="project-thread-map-more"
      onClick={() => setExpanded((current) => !current)}
      type="button"
    >
      {expanded
        ? "Show fewer"
        : // Expanding shows up to the expanded limit, not every thread: the
          // rest are in the sidebar.
          moreLabel(
            Math.min(map.moreCount, THREAD_MAP_EXPANDED_LANES - map.lanes.length),
            isGeneralChat,
          )}
      <ChevronRightIcon
        aria-hidden="true"
        className={cn("size-3.5 transition-transform", expanded && "-rotate-90")}
      />
    </button>
  ) : null;

  const drawn = width !== null && width >= THREAD_MAP_MIN_DRAWN_WIDTH;
  return (
    <div
      className="w-full"
      data-layout={width === null ? undefined : drawn ? "drawn" : "rows"}
      data-testid="project-thread-map"
      ref={setMeasureElement}
    >
      {width === null ? null : drawn ? (
        <DrawnMap
          isGeneralChat={isGeneralChat}
          mainLabel={mainLabel}
          map={map}
          moreButton={moreButton}
          nowMs={nowMs}
          onOpenLoop={openLoop}
          onOpenThread={openThread}
          width={width}
        />
      ) : (
        <RowsMap
          isGeneralChat={isGeneralChat}
          mainLabel={mainLabel}
          map={map}
          moreButton={moreButton}
          nowMs={nowMs}
          onOpenLoop={openLoop}
          onOpenThread={openThread}
        />
      )}
    </div>
  );
}

interface MapViewProps {
  readonly map: ReturnType<typeof useProjectThreadMap>;
  readonly isGeneralChat: boolean;
  readonly nowMs: number;
  readonly moreButton: ReactNode;
  readonly onOpenThread: (thread: SidebarThreadSummary) => void;
  readonly onOpenLoop: (loop: MapLoop) => void;
}

const LABEL_BUTTON_CLASS =
  "absolute flex cursor-pointer flex-col items-start rounded-md px-1 py-0.5 text-left transition-colors select-none hover:bg-muted/70 focus-ring";

function DrawnMap({
  map,
  isGeneralChat,
  nowMs,
  moreButton,
  onOpenThread,
  onOpenLoop,
  width,
  mainLabel,
}: MapViewProps & { readonly width: number; readonly mainLabel: string }) {
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const gradientId = useId().replaceAll(":", "");
  const layout = useMemo(
    () =>
      layoutThreadMap({
        width,
        lanes: map.lanes,
        loops: map.loops,
        hasMore: map.moreCount > 0 || moreButton !== null,
      }),
    [map.lanes, map.loops, map.moreCount, moreButton, width],
  );
  const laneByKey = new Map(map.lanes.map((lane) => [lane.key, lane] as const));
  const loopByKey = new Map(map.loops.map((loop) => [loop.key, loop] as const));
  const hover = (key: string) => ({
    onPointerEnter: () => setActiveKey(key),
    onPointerLeave: () => setActiveKey((current) => (current === key ? null : current)),
    onFocus: () => setActiveKey(key),
    onBlur: () => setActiveKey((current) => (current === key ? null : current)),
  });

  return (
    <div
      className="no-thread-rise relative"
      data-draft-map-main-y={layout.mainY}
      style={{ ...riseDelay("0.05s"), height: layout.height, width: layout.width }}
    >
      <svg
        aria-hidden="true"
        className="absolute inset-0 overflow-visible"
        fill="none"
        height={layout.height}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        width={layout.width}
      >
        <defs>
          <linearGradient
            gradientUnits="userSpaceOnUse"
            id={`${gradientId}-main`}
            x1="8"
            x2="88"
            y1="0"
            y2="0"
          >
            <stop offset="0" stopColor="var(--muted-foreground)" stopOpacity="0" />
            <stop offset="1" stopColor="var(--muted-foreground)" stopOpacity="0.45" />
          </linearGradient>
          {layout.lanes.map((lane, index) => {
            const tone = laneByKey.get(lane.key)?.tone ?? null;
            const group = laneByKey.get(lane.key)?.group;
            return tone !== null && group !== "finished" ? (
              <linearGradient
                gradientUnits="userSpaceOnUse"
                // By position, not by key: a thread key carries a colon.
                id={`${gradientId}-lane-${index}`}
                key={lane.key}
                x1={lane.startX}
                x2={lane.tip.x}
                y1="0"
                y2="0"
              >
                <stop offset="0" stopColor="var(--muted-foreground)" stopOpacity="0.35" />
                <stop className={THREAD_MAP_TONE_CLASS[tone]} offset="1" stopColor="currentColor" />
              </linearGradient>
            ) : null;
          })}
        </defs>
        <g strokeLinecap="round" strokeWidth="1.4">
          <path
            className="no-thread-line"
            d={layout.mainPath}
            pathLength={1}
            stroke={`url(#${gradientId}-main)`}
            style={riseDelay("0.05s")}
          />
          {layout.loops.map((loop, index) => (
            <path
              className="no-thread-line text-muted-foreground"
              d={loop.path}
              key={loop.key}
              pathLength={1}
              stroke="currentColor"
              strokeOpacity="0.35"
              strokeWidth={activeKey === loop.key ? 2 : 1.4}
              style={{ ...riseDelay(`${0.25 + index * 0.08}s`), animationDuration: "0.7s" }}
            />
          ))}
          {layout.lanes.map((lane, index) => {
            const source = laneByKey.get(lane.key);
            const quiet = source?.tone === null || source?.group === "finished";
            return (
              <path
                className={cn("no-thread-line", quiet && "text-muted-foreground")}
                d={lane.path}
                key={lane.key}
                pathLength={1}
                stroke={quiet ? "currentColor" : `url(#${gradientId}-lane-${index})`}
                strokeOpacity={quiet ? 0.35 : 1}
                strokeWidth={activeKey === lane.key ? 2 : 1.4}
                style={{ ...riseDelay(`${0.4 + index * 0.08}s`), animationDuration: "0.7s" }}
              />
            );
          })}
        </g>
        {layout.loops.map((loop, index) => (
          <circle
            className={cn("no-thread-node", THREAD_MAP_TONE_CLASS.violet)}
            cx={loop.dot.x}
            cy={loop.dot.y}
            fill="currentColor"
            key={loop.key}
            r={activeKey === loop.key ? 3.4 : 2.8}
            style={riseDelay(`${0.7 + index * 0.08}s`)}
          />
        ))}
        <circle
          className="no-thread-node text-muted-foreground"
          cx={layout.end.x}
          cy={layout.end.y}
          fill="currentColor"
          opacity="0.6"
          r="3"
          style={riseDelay("0.6s")}
        />
        {layout.lanes.map((lane, index) => {
          const source = laneByKey.get(lane.key);
          return source ? (
            <LaneTip
              active={activeKey === lane.key}
              key={lane.key}
              lane={source}
              style={riseDelay(`${0.85 + index * 0.08}s`)}
              x={lane.tip.x}
              y={lane.tip.y}
            />
          ) : null;
        })}
      </svg>
      <span
        aria-hidden="true"
        className="absolute font-mono text-[11px] leading-4 text-muted-foreground select-none"
        style={{ left: 8, top: layout.mainY - 21 }}
      >
        {mainLabel}
      </span>
      <span
        aria-hidden="true"
        className="absolute font-mono text-[11px] leading-4 text-muted-foreground select-none"
        style={{ left: layout.end.x - 10, top: layout.mainY - 24 }}
      >
        now
      </span>
      <span
        aria-hidden="true"
        className="absolute size-0"
        data-draft-map-now=""
        style={{ left: layout.end.x, top: layout.end.y }}
      />
      {layout.loops.map((loop, index) => {
        const source = loopByKey.get(loop.key);
        if (!source) return null;
        const { entry, thread } = source;
        const landed = entry.settledAt ? formatRelativeTimeLabel(entry.settledAt, nowMs) : null;
        return (
          <button
            aria-label={`Open ${thread ? thread.title : `pull request #${entry.number}`}, pull request #${entry.number} merged${landed ? ` ${landed}` : ""}`}
            className={cn(LABEL_BUTTON_CLASS, "no-thread-rise items-center")}
            data-testid="project-thread-map-merge"
            key={loop.key}
            onClick={() => onOpenLoop(source)}
            style={{
              ...riseDelay(`${0.3 + index * 0.08}s`),
              left: loop.label.centerX - THREAD_MAP_LOOP_LABEL_WIDTH / 2,
              top: loop.label.y,
              width: THREAD_MAP_LOOP_LABEL_WIDTH,
            }}
            type="button"
            {...hover(loop.key)}
          >
            <span className="w-full truncate text-center text-[13px] leading-[18px] text-foreground/90">
              {entry.title}
            </span>
            <span className="w-full text-center font-mono text-[11px] leading-4 text-muted-foreground">
              <span className={STATUS_TEXT_CLASS.violet}>#{entry.number}</span>
              {landed ? ` · ${landed}` : null}
            </span>
          </button>
        );
      })}
      {layout.lanes.map((lane, index) => {
        const source = laneByKey.get(lane.key);
        if (!source) return null;
        return (
          <button
            aria-label={`Open ${source.title}, ${laneStatusText(source, nowMs)}`}
            className={cn(LABEL_BUTTON_CLASS, "no-thread-rise -ms-1 flex-row items-baseline gap-2")}
            data-testid="project-thread-map-thread"
            key={lane.key}
            onClick={() => onOpenThread(source.thread)}
            style={{
              ...riseDelay(`${0.45 + index * 0.08}s`),
              left: lane.label.x,
              top: lane.label.y,
              maxWidth: lane.label.maxWidth,
            }}
            type="button"
            {...hover(lane.key)}
          >
            <span className="min-w-0 truncate text-sm leading-5 text-foreground/90">
              {source.title}
            </span>
            <LaneStatus lane={source} nowMs={nowMs} />
          </button>
        );
      })}
      {layout.more && moreButton ? (
        <div className="absolute" style={{ left: layout.more.x - 4, top: layout.more.y }}>
          {moreButton}
        </div>
      ) : null}
      {isGeneralChat && map.lanes.length === 0 ? (
        <p
          className="absolute text-sm text-muted-foreground"
          style={{ left: 8, top: layout.mainY + 14 }}
        >
          No chats yet
        </p>
      ) : !isGeneralChat && map.lanes.length === 0 ? (
        <p
          className="absolute text-sm text-muted-foreground"
          style={{ left: 8, top: layout.mainY + 14 }}
        >
          No threads yet
        </p>
      ) : null}
    </div>
  );
}

/** One row's branch off the gutter, ending on the lane's tip. */
function RowBranch({ lane }: { lane: ThreadMapLane }) {
  const x = THREAD_MAP_GUTTER_X;
  const strong = lane.group === "working" || lane.group === "needsYou";
  return (
    <svg
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute top-0 left-0 h-full w-10 overflow-visible",
        lane.tone !== null && strong ? THREAD_MAP_TONE_CLASS[lane.tone] : "text-muted-foreground",
      )}
      fill="none"
    >
      <path
        d={`M ${x} -2 C ${x} 9 ${x + 5} 16 ${x + 12} 16 L ${x + 14} 16`}
        stroke="currentColor"
        strokeLinecap="round"
        strokeOpacity={strong ? 0.7 : 0.4}
        strokeWidth="1.4"
      />
      <LaneTip active={false} lane={lane} x={x + 18} y={16} />
    </svg>
  );
}

function RowsMap({
  map,
  isGeneralChat,
  mainLabel,
  nowMs,
  moreButton,
  onOpenThread,
  onOpenLoop,
}: MapViewProps & { readonly mainLabel: string }) {
  // Oldest at the top: the newest sits nearest the composer, where the gutter
  // line runs into it.
  const lanes = map.lanes.toReversed();
  const newestLoop = map.loops.at(-1) ?? null;
  return (
    <div className="relative flex flex-col" data-draft-map-rows="">
      <span
        aria-hidden="true"
        className="absolute top-0 size-0"
        data-draft-map-gutter=""
        style={{ left: THREAD_MAP_GUTTER_X }}
      />
      <span
        aria-hidden="true"
        className="ps-10 pb-1 font-mono text-[11px] leading-4 text-muted-foreground select-none"
      >
        {mainLabel}
      </span>
      {map.mergedCount > 0 && newestLoop ? (
        <button
          className="no-thread-rise relative flex min-h-11 w-full cursor-pointer flex-col justify-center rounded-md ps-10 pe-2 py-1 text-left transition-colors select-none hover:bg-muted/70 focus-ring"
          data-testid="project-thread-map-merge"
          onClick={() => onOpenLoop(newestLoop)}
          style={riseDelay("0.1s")}
          type="button"
        >
          <svg
            aria-hidden="true"
            className="pointer-events-none absolute top-0 left-0 h-full w-6 overflow-visible"
            fill="none"
          >
            <circle
              className={THREAD_MAP_TONE_CLASS.violet}
              cx={THREAD_MAP_GUTTER_X}
              cy="16"
              fill="currentColor"
              r="3"
            />
          </svg>
          <span className="text-sm leading-5 text-foreground/90">
            {map.mergedCount}
            {map.mergedCountIsFloor ? "+" : ""} merged this week
          </span>
          {newestLoop.entry.settledAt ? (
            <span className="font-mono text-[11px] leading-4 text-muted-foreground">
              newest {formatRelativeTimeLabel(newestLoop.entry.settledAt, nowMs)}
            </span>
          ) : null}
        </button>
      ) : null}
      {lanes.map((lane, index) => (
        <button
          aria-label={`Open ${lane.title}, ${laneStatusText(lane, nowMs)}`}
          className="no-thread-rise relative flex min-h-11 w-full cursor-pointer flex-col justify-center rounded-md ps-10 pe-2 py-1 text-left transition-colors select-none hover:bg-muted/70 focus-ring"
          data-testid="project-thread-map-thread"
          key={lane.key}
          onClick={() => onOpenThread(lane.thread)}
          style={riseDelay(`${0.16 + index * 0.06}s`)}
          type="button"
        >
          <RowBranch lane={lane} />
          <span className="w-full truncate text-sm leading-5 text-foreground/90">{lane.title}</span>
          <LaneStatus lane={lane} nowMs={nowMs} />
        </button>
      ))}
      {lanes.length === 0 && map.mergedCount === 0 ? (
        <p className="ps-10 py-2 text-sm text-muted-foreground">
          {isGeneralChat ? "No chats yet" : "No threads yet"}
        </p>
      ) : null}
      {moreButton ? <div className="ps-10">{moreButton}</div> : null}
    </div>
  );
}

/** The counts a project shows on Home's line. */
export type { ThreadMapCounts };

/** Kept for callers that hold a lead chat key: opens it. */
export function useOpenThreadKey() {
  const navigate = useNavigate();
  return (threadKey: string) => {
    const ref = parseScopedThreadKey(threadKey);
    if (ref !== null) {
      void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
    }
  };
}
