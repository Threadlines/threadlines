import {
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@threadlines/client-runtime";
import { PULL_REQUEST_SETTLED_LIST_LIMIT } from "@threadlines/contracts";
import { useNavigate } from "@tanstack/react-router";
import { ChevronDownIcon } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { useComposerDraftStore } from "../../composerDraftStore";
import { preserveRightPanelSearchParamsForDraftNavigation } from "../../diffRouteSearch";
import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { useRelativeTimeTick } from "../../hooks/useRelativeTimeTick";
import { useSidebarProjectSnapshots } from "../../hooks/useSidebarProjectSnapshots";
import { threadRowActivityAt } from "../../lib/threadSort";
import { cn } from "../../lib/utils";
import {
  orderSnapshotsByProjectRefs,
  type SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import {
  selectProjectsAcrossEnvironments,
  selectSidebarThreadsAcrossEnvironments,
  useStore,
} from "../../store";
import { ProjectFavicon } from "../ProjectFavicon";
import {
  pullRequestEntryKey,
  pullRequestRepositoryScope,
  pullRequestsOnProjectRepositories,
} from "../pull-requests/pullRequests.logic";
import { riseDelay } from "../ThreadlinesFigure";
import {
  deriveThreadMapLanes,
  deriveThreadMapMerges,
  formatThreadMapCaption,
  THREAD_MAP_MIN_DRAWN_WIDTH,
  threadMapStatusWord,
  type ThreadMapCountGroup,
  type ThreadMapLane,
  weekLinePosition,
} from "./ProjectThreadMap.logic";
import {
  THREAD_MAP_TONE_CLASS,
  useMeasuredWidth,
  useMapMergedPullRequests,
  useThreadStatusLabel,
  useUnsentDraftThreadKeys,
} from "./ProjectThreadMap";
import { THREAD_STATUS_PRESENTATION } from "./threadStatusGroups";
import { quietProjectsLabel, splitQuietProjects } from "./WorkspaceMap.logic";

/** How often Home's week-long lines are re-read against the clock. */
const WEEK_CLOCK_INTERVAL_MS = 60_000;

interface WeekDot {
  readonly key: string;
  readonly position: number;
  readonly kind: "working" | "needsYou" | "finished" | "merged" | "recent";
  readonly toneClass: string;
}

interface WorkspaceRow {
  readonly snapshot: SidebarProjectSnapshot;
  readonly dots: readonly WeekDot[];
  readonly caption: readonly { readonly group: ThreadMapCountGroup; readonly text: string }[];
  /** The thread most in need of the user, or the busiest one, when any has a status. */
  readonly urgent: ThreadMapLane | null;
}

const CAPTION_DOT_CLASS: Readonly<Record<Exclude<ThreadMapCountGroup, "none">, string>> = {
  working: "bg-primary-graph",
  needsYou: "border-[1.5px] border-amber-500 dark:border-amber-300/90",
  finished: "bg-emerald-500 dark:bg-emerald-300/90",
  merged: "bg-violet-500 dark:bg-violet-300/90",
};

/**
 * Every project's week, for Home: one line per project with a dot for each
 * thread that has a status and each pull request that landed, its counts, and
 * (with room) the thread that most needs the user.
 */
function useWorkspaceRows(): readonly WorkspaceRow[] {
  const { orderedProjects } = useHandleNewThread();
  const snapshots = useSidebarProjectSnapshots();
  const threads = useStore(useShallow(selectSidebarThreadsAcrossEnvironments));
  const projects = useStore(useShallow(selectProjectsAcrossEnvironments));
  const statusLabelOf = useThreadStatusLabel();
  const unsentDraftThreadKeys = useUnsentDraftThreadKeys();
  const merged = useMapMergedPullRequests();
  const nowMs = useRelativeTimeTick(WEEK_CLOCK_INTERVAL_MS);

  return useMemo(() => {
    const ordered = orderSnapshotsByProjectRefs({
      snapshots: snapshots.filter((snapshot) => snapshot.kind !== "general-chat"),
      orderedProjectRefs: orderedProjects.map((project) =>
        scopeProjectRef(project.environmentId, project.id),
      ),
    });
    return ordered.map((snapshot): WorkspaceRow => {
      const memberKeys = new Set(snapshot.memberProjectRefs.map(scopedProjectKey));
      const inputs = threads.flatMap((thread) => {
        if (thread.archivedAt !== null) return [];
        if (
          !memberKeys.has(scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)))
        ) {
          return [];
        }
        const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
        if (unsentDraftThreadKeys.has(key)) return [];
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
      const { counts } = deriveThreadMapLanes(inputs);
      const memberProjects = projects.filter((project) =>
        memberKeys.has(scopedProjectKey(scopeProjectRef(project.environmentId, project.id))),
      );
      const merges = merged.known
        ? deriveThreadMapMerges({
            entries: pullRequestsOnProjectRepositories(merged.entries, memberProjects).map(
              (entry) => ({
                key: pullRequestEntryKey(entry),
                repositoryScope: pullRequestRepositoryScope(entry),
                settledAt: entry.settledAt,
              }),
            ),
            nowMs,
            listLimit: PULL_REQUEST_SETTLED_LIST_LIMIT,
          })
        : null;

      const statusThreads = inputs.flatMap((input) =>
        input.statusLabel === null
          ? []
          : [{ input, presentation: THREAD_STATUS_PRESENTATION[input.statusLabel] }],
      );
      const dots: WeekDot[] = [
        ...(merges?.inWindow ?? []).map((merge): WeekDot => ({
          key: merge.key,
          position: weekLinePosition(merge.settledAt ?? "", nowMs),
          kind: "merged",
          toneClass: THREAD_MAP_TONE_CLASS.violet,
        })),
        ...statusThreads.map(({ input, presentation }): WeekDot => ({
          key: input.key,
          position: weekLinePosition(input.activityAt, nowMs),
          kind: presentation.group,
          toneClass: THREAD_MAP_TONE_CLASS[presentation.tone],
        })),
      ];
      // Threads touched this week with no status still mark the line, quietly.
      const weekStartMs = nowMs - 7 * 24 * 60 * 60 * 1000;
      for (const input of inputs) {
        if (input.statusLabel !== null || Date.parse(input.activityAt) < weekStartMs) continue;
        dots.push({
          key: input.key,
          position: weekLinePosition(input.activityAt, nowMs),
          kind: "recent",
          toneClass: "text-muted-foreground opacity-60",
        });
      }
      const urgentPick = statusThreads.toSorted(
        (left, right) =>
          left.presentation.rank - right.presentation.rank ||
          Date.parse(right.input.activityAt) - Date.parse(left.input.activityAt),
      )[0];
      return {
        snapshot,
        dots,
        caption: formatThreadMapCaption({
          hasAnyThread: inputs.length > 0,
          counts,
          merged: merges ? { count: merges.count, countIsFloor: merges.countIsFloor } : null,
          mergedSuffix: "",
        }),
        urgent:
          urgentPick === undefined || urgentPick.input.statusLabel === null
            ? null
            : {
                key: urgentPick.input.key,
                title: urgentPick.input.title,
                activityAt: urgentPick.input.activityAt,
                statusLabel: urgentPick.input.statusLabel,
                tone: urgentPick.presentation.tone,
                group: urgentPick.presentation.group,
              },
      };
    });
  }, [
    merged.entries,
    merged.known,
    nowMs,
    orderedProjects,
    projects,
    snapshots,
    statusLabelOf,
    threads,
    unsentDraftThreadKeys,
  ]);
}

function Dot({ dot }: { dot: WeekDot }) {
  return (
    <span
      aria-hidden="true"
      className={cn("absolute top-1/2 -translate-x-1/2 -translate-y-1/2", dot.toneClass)}
      // Kept inside the line's ends so a dot at now does not hang off it.
      style={{ left: `calc(4px + (100% - 12px) * ${dot.position})` }}
    >
      {dot.kind === "needsYou" ? (
        <span className="block size-[7px] rounded-full border-[1.5px] border-current bg-background" />
      ) : dot.kind === "working" ? (
        <span className="block size-[7px] rounded-full bg-current shadow-[0_0_0_3px_color-mix(in_srgb,currentColor_18%,transparent)]" />
      ) : dot.kind === "recent" ? (
        <span className="block size-[5px] rounded-full bg-current" />
      ) : (
        <span className="block size-[7px] rounded-full bg-current" />
      )}
    </span>
  );
}

function WeekLine({ row, isTarget }: { row: WorkspaceRow; isTarget: boolean }) {
  return (
    <span className="relative block h-5 w-full">
      <span
        aria-hidden="true"
        className="absolute right-[3px] left-0 top-1/2 h-px -translate-y-1/2 bg-linear-to-r from-transparent from-0% via-muted-foreground/45 via-12% to-muted-foreground/45"
      />
      {row.dots
        .toSorted((left, right) => Number(right.kind === "recent") - Number(left.kind === "recent"))
        .map((dot) => (
          <Dot dot={dot} key={dot.key} />
        ))}
      <span
        aria-hidden="true"
        className="absolute top-1/2 right-0 size-1.5 -translate-y-1/2 rounded-full bg-muted-foreground/60"
      />
      {isTarget ? (
        <span
          aria-hidden="true"
          className="absolute top-1/2 right-[3px] size-0"
          data-draft-map-now=""
        />
      ) : null}
    </span>
  );
}

function Caption({ row, withUrgent }: { row: WorkspaceRow; withUrgent: boolean }) {
  const urgent = withUrgent ? row.urgent : null;
  return (
    <span className="flex min-w-0 items-center gap-x-3.5 text-xs text-muted-foreground">
      <span className="flex min-w-0 flex-wrap items-center gap-x-3.5 gap-y-1">
        {row.caption.map((part) => (
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap" key={part.group}>
            {part.group === "none" ? null : (
              <span
                aria-hidden="true"
                className={cn("size-[7px] shrink-0 rounded-full", CAPTION_DOT_CLASS[part.group])}
              />
            )}
            {part.text}
          </span>
        ))}
      </span>
      {urgent && urgent.tone !== null ? (
        <span className="ms-auto inline-flex min-w-0 max-w-[45%] items-center gap-1.5">
          <span
            aria-hidden="true"
            className={cn(
              "size-[7px] shrink-0 rounded-full",
              urgent.group === "needsYou" ? "border-[1.5px] border-current" : "bg-current",
              THREAD_MAP_TONE_CLASS[urgent.tone],
            )}
          />
          <span className="min-w-0 truncate text-foreground/80">{urgent.title}</span>
          <span
            className={cn("shrink-0 font-mono text-[11px]", THREAD_MAP_TONE_CLASS[urgent.tone])}
          >
            {threadMapStatusWord(urgent)}
          </span>
        </span>
      ) : null}
    </span>
  );
}

/**
 * Zooms into a project: its own new-thread map, over its draft. The draft the
 * project already has opens, typed text and all, where New thread would start
 * a fresh one beside it.
 */
function useOpenProject() {
  const { handleNewThread } = useHandleNewThread();
  const navigate = useNavigate();
  return (snapshot: SidebarProjectSnapshot) => {
    const ref = scopeProjectRef(snapshot.environmentId, snapshot.id);
    // A project grouped across checkouts keeps its draft on any one of them.
    const drafts = useComposerDraftStore.getState();
    const draft =
      drafts.getDraftSessionByProjectRef(ref) ??
      snapshot.memberProjectRefs
        .map((memberRef) => drafts.getDraftSessionByProjectRef(memberRef))
        .find((session) => session !== null) ??
      null;
    if (draft) {
      void navigate({
        to: "/draft/$draftId",
        params: { draftId: draft.draftId },
        search: preserveRightPanelSearchParamsForDraftNavigation,
      });
      return;
    }
    void handleNewThread(ref);
  };
}

/**
 * Home: the new-thread screen zoomed out to every project. Each project that
 * moved this week is one line over the past week, and the whole row zooms in to
 * that project's own new-thread map. Quiet projects fold into one toggle that
 * opens a compact grid of names. The row the composer is aimed at carries the
 * anchor the live line to the composer leaves from.
 */
export function WorkspaceMap({ targetProjectKey }: { targetProjectKey: string | null }) {
  const rows = useWorkspaceRows();
  const openProject = useOpenProject();
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const width = useMeasuredWidth(element);
  const wide = width !== null && width >= THREAD_MAP_MIN_DRAWN_WIDTH;
  // Null until the user folds or unfolds: until then the fold follows its default.
  const [quietOpenChoice, setQuietOpenChoice] = useState<boolean | null>(null);
  const quietGridId = useId();

  const isTarget = (row: WorkspaceRow) =>
    targetProjectKey !== null &&
    row.snapshot.memberProjectRefs.some((ref) => scopedProjectKey(ref) === targetProjectKey);
  const { lines, quiet, quietOpenByDefault } = splitQuietProjects(rows, {
    isActive: (row) => row.dots.length > 0,
    isTarget,
  });
  const quietOpen = quietOpenChoice ?? quietOpenByDefault;

  return (
    <div
      className={cn(
        "flex w-full flex-col gap-1",
        // Leave a right-hand channel for the live line down to the composer
        // (44px padding + 8px row px-2 + 3px dot radius = 55px, matching
        // ProjectThreadMap's 56px now inset) so rows, lines, and quiet
        // projects stay clear of it.
        wide && "pe-11",
      )}
      data-layout={wide ? "drawn" : "rows"}
      data-testid="workspace-map"
      ref={setElement}
    >
      {lines.map((row, index) => {
        const target = isTarget(row);
        return (
          <button
            aria-label={`Open ${row.snapshot.displayName}`}
            className={cn(
              "no-thread-rise group grid w-full cursor-pointer items-center rounded-lg px-2 py-2.5 text-left transition-colors select-none hover:bg-muted/70 focus-ring",
              wide
                ? "grid-cols-[minmax(0,11rem)_minmax(0,1fr)] gap-x-6 gap-y-1.5"
                : "grid-cols-1 gap-y-1.5",
            )}
            data-target={target ? "" : undefined}
            data-testid="workspace-map-project"
            key={row.snapshot.projectKey}
            onClick={() => openProject(row.snapshot)}
            style={riseDelay(`${0.05 + index * 0.06}s`)}
            type="button"
          >
            <span className="flex min-w-0 items-center gap-2 text-[15px] text-foreground">
              <ProjectFavicon
                cwd={row.snapshot.cwd}
                environmentId={row.snapshot.environmentId}
                name={row.snapshot.displayName}
              />
              <span className="min-w-0 truncate">{row.snapshot.displayName}</span>
            </span>
            <WeekLine isTarget={target && wide} row={row} />
            {wide ? <span aria-hidden="true" /> : null}
            <Caption row={row} withUrgent={wide} />
          </button>
        );
      })}
      {quiet.length > 0 ? (
        <div
          className={cn(
            "no-thread-rise flex flex-col",
            lines.length > 0 && "mt-2 border-t border-border pt-2",
          )}
          style={riseDelay(`${0.05 + lines.length * 0.06}s`)}
        >
          <button
            aria-controls={quietGridId}
            aria-expanded={quietOpen}
            className="inline-flex min-h-8 cursor-pointer items-center gap-1 self-start rounded-md px-2 text-sm text-muted-foreground transition-colors select-none hover:text-foreground focus-ring pointer-coarse:min-h-11"
            data-testid="workspace-map-quiet-toggle"
            onClick={() => setQuietOpenChoice(!quietOpen)}
            type="button"
          >
            {quietProjectsLabel(quiet.length)}
            <ChevronDownIcon
              aria-hidden="true"
              className={cn("size-3.5 transition-transform", quietOpen && "rotate-180")}
            />
          </button>
          {quietOpen ? (
            <div
              className={cn("mt-1 grid gap-x-2", wide ? "grid-cols-3" : "grid-cols-2")}
              data-testid="workspace-map-quiet-grid"
              id={quietGridId}
            >
              {quiet.map((row) => (
                <button
                  aria-label={`Open ${row.snapshot.displayName}`}
                  className="flex h-[34px] min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm text-muted-foreground transition-colors select-none hover:bg-muted/70 hover:text-foreground focus-ring pointer-coarse:h-11"
                  data-testid="workspace-map-quiet-project"
                  key={row.snapshot.projectKey}
                  onClick={() => openProject(row.snapshot)}
                  type="button"
                >
                  <ProjectFavicon
                    cwd={row.snapshot.cwd}
                    environmentId={row.snapshot.environmentId}
                    name={row.snapshot.displayName}
                  />
                  <span className="min-w-0 truncate">{row.snapshot.displayName}</span>
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
