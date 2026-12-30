import type { CiRunsFilter } from "@threadlines/contracts";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { PlayIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useIsMobile, useMediaQuery } from "../../hooks/useMediaQuery";
import { useSharedAgeTick } from "../../hooks/useSharedTimeTick";
import { markCiFailuresSeen, useCiFailures } from "../../lib/ciAlerts";
import {
  ciErrorText,
  ciQueryKeys,
  ciRunsQueryOptions,
  ciWorkflowHistoryQueryOptions,
  isCiSignInError,
  useCiRepositories,
  type CiRunsAnswer,
} from "../../lib/ciReactQuery";
import { usePageAttended } from "../../lib/pageAttention";
import { cn } from "../../lib/utils";
import { glassPage } from "../../theme/glassPage";
import { PageTitlebar } from "../PageTitlebar";
import { TEXT_BUTTON_CLASS } from "../pull-requests/pullRequestPresentation";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { PageTabButton, pageTabId } from "../ui/page-tabs";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { CiAlertsMenu } from "./CiAlertsMenu";
import { CiInsights, CiInsightSpanControl, CiInsightsSkeleton } from "./CiInsights";
import { CiRunList, CiRunListSkeleton } from "./CiRunList";
import { CiPanelFrame, CiRunPanel, CiRunSkeleton } from "./CiRunPanel";
import { CiSignIn } from "./CiSignIn";
import { CiWorkflowOverview, CiWorkflowOverviewSkeleton } from "./CiWorkflowOverview";
import { CiWorkflowsPanel, type CiStartWith } from "./CiWorkflowsPanel";
import { ciRepositoryLabels, newestCiRows, type CiRunRow } from "./ci.logic";
import { ciChangeHasRun, toCiChanges, type CiChange } from "./ciChanges.logic";
import { ciTracks, pickCiTracks } from "./ciOverview.logic";
import { ciRepositoryKey, type CiRunSelection, type CiTab } from "./ciRoute.logic";
import { useCiInsightsChoice } from "./useCiInsightsChoice";
import { useCiPageShape, useRememberCiPageShape } from "./useCiPageShape";
import { isFirstReading, useTakenTogether, type CiReading } from "./useTakenTogether";

const TABS = [
  { filter: "all", label: "All", empty: "No runs yet." },
  { filter: "pull-requests", label: "Pull requests", empty: "No pull request runs." },
  {
    filter: "main",
    label: "Main and releases",
    narrowLabel: "Main",
    empty: "No main or release runs.",
  },
] as const satisfies readonly {
  filter: CiRunsFilter;
  label: string;
  narrowLabel?: string;
  empty: string;
}[];

const INSIGHTS_LABEL = "Insights";
const LIST_PANEL_ID = "ci-list";
const ALL_PROJECTS = "";
/** How long the list says a workflow started, when it can't open the run itself. */
const STARTED_NOTE_MS = 30_000;
/** Each workflow's past is a read of its own, so a page full of projects stops here. */
const MAX_HISTORIES = 12;

type RunsReading = CiReading<CiRunsAnswer>;

const readingOf = ({ data, error }: RunsReading): RunsReading => ({ data, error });

function rowsOf(
  entries: readonly { readonly key: string }[],
  answers: readonly { readonly data?: CiRunsAnswer | undefined }[],
): readonly CiRunRow[] {
  return entries.flatMap(({ key }, index) => {
    const answer = answers[index]?.data;
    return (answer?.runs ?? []).map((run) => ({
      repositoryKey: key,
      environmentId: answer!.source.environmentId,
      run,
    }));
  });
}

/** The CI runs of every project on every connected computer. */
export function CiView({
  tab,
  project,
  selection,
  isStarting,
  onTabChange,
  onProjectChange,
  onSelectionChange,
  onStartingChange,
}: {
  readonly tab: CiTab;
  /** A repository key off the address; null shows every project. */
  readonly project: string | null;
  readonly selection: CiRunSelection | null;
  /** Run a workflow is open. */
  readonly isStarting: boolean;
  readonly onTabChange: (tab: CiTab) => void;
  readonly onProjectChange: (project: string | null) => void;
  readonly onSelectionChange: (selection: CiRunSelection | null) => void;
  readonly onStartingChange: (isStarting: boolean) => void;
}) {
  const isInsights = tab === "insights";
  const filter: CiRunsFilter = isInsights ? "all" : tab;
  const queryClient = useQueryClient();
  const attended = usePageAttended();
  const { environments, repositories, failures, isPending, isReading, retry } = useCiRepositories();
  const [shape, setShape] = useCiPageShape();
  const labels = ciRepositoryLabels(repositories);
  const chosen = repositories.find((entry) => entry.key === project) ?? null;
  const shown = chosen ? [chosen] : repositories;

  const hasDetail = selection !== null || isStarting;
  const isMobile = useIsMobile();
  const showsBoth = useMediaQuery("lg");
  // Behind an open run on a phone the list is not on screen, so it isn't read either.
  const listShown = !isInsights && (showsBoth || !hasDetail);

  // Older pages belong to the list they were asked for.
  const pagesFor = `${filter} ${shown.map((entry) => entry.key).join(" ")}`;
  const [older, setOlder] = useState({ pagesFor, pages: 1 });
  const pages = older.pagesFor === pagesFor && shown.length === 1 ? older.pages : 1;

  const selectionKey = selection ? ciRepositoryKey(selection) : null;
  const results = useQueries({
    queries: shown.map((repository) =>
      ciRunsQueryOptions({
        repository,
        filter,
        pages,
        repositoryCount: shown.length,
        // An open run names the others of its change, which come from here too.
        enabled: listShown || repository.key === selectionKey,
        queryClient,
      }),
    ),
  });
  // The workflows' lines: main's own list, then each workflow's further past.
  const hasOverview = filter !== "pull-requests";
  const mainResults = useQueries({
    queries: (filter === "all" ? shown : []).map((repository) =>
      ciRunsQueryOptions({
        repository,
        filter: "main",
        pages: 1,
        repositoryCount: shown.length,
        enabled: listShown,
        isOverview: true,
        queryClient,
      }),
    ),
  });
  const nowMs = useSharedAgeTick(60_000);
  const [showsAllTracks, setShowsAllTracks] = useState(false);
  // Which lines there are is settled once every list has answered, or each
  // answer would bring other workflows on top and read their past too.
  const areListsReading = isReading || [...mainResults, ...results].some(isFirstReading);
  const isOverviewPending =
    hasOverview && pages === 1 && [...mainResults, ...results].some((result) => !result.isFetched);
  const recentTracks =
    hasOverview && !isOverviewPending
      ? ciTracks(newestCiRows([...rowsOf(shown, mainResults), ...rowsOf(shown, results)]), nowMs)
      : [];
  const rememberedLines = shape.lines.filter(({ repositoryKey }) =>
    shown.some((entry) => entry.key === repositoryKey),
  );
  const tracked = !hasOverview
    ? []
    : [
        ...new Map(
          (isOverviewPending
            ? rememberedLines
            : showsAllTracks
              ? recentTracks
              : pickCiTracks(recentTracks)
          ).map(({ repositoryKey, workflowId }) => [
            `${repositoryKey}/${workflowId}`,
            { key: repositoryKey, workflowId },
          ]),
        ).values(),
      ].slice(0, MAX_HISTORIES);
  const histories = useQueries({
    queries: tracked.map(({ key, workflowId }) => ({
      ...ciWorkflowHistoryQueryOptions({
        repository: repositories.find((entry) => entry.key === key)!,
        workflowId,
      }),
      enabled: listShown,
    })),
  });
  // What is on screen: all of it changes together, not once for every answer.
  const readings = [
    ...results.map(readingOf),
    // Until main's own list is in, it has only rows the All list has too.
    ...mainResults.map(({ data, error, isPlaceholderData }) => ({
      data: isPlaceholderData ? undefined : data,
      error,
    })),
    ...histories.map(readingOf),
  ];
  const { taken, isHeld } = useTakenTogether({
    key: `${tab} ${project ?? ""}`,
    isReading: areListsReading || histories.some(isFirstReading),
    current: {
      readings,
      shown,
      tracked,
      lists: readings.slice(0, results.length),
      mainLists: readings.slice(results.length, results.length + mainResults.length),
      histories: readings.slice(results.length + mainResults.length),
      isOverviewPending,
    },
  });
  const drawn = taken ?? {
    shown: [],
    tracked: [],
    lists: [],
    mainLists: [],
    histories: [],
    isOverviewPending: true,
  };
  const rows = rowsOf(drawn.shown, drawn.lists);
  const changes = toCiChanges(rows);
  // The lists come last: only they say how far a run is.
  const pastRows = newestCiRows([
    ...rowsOf(drawn.tracked, drawn.histories),
    ...rowsOf(drawn.shown, drawn.mainLists),
    ...rows,
  ]);
  const tracks = hasOverview ? ciTracks(pastRows, nowMs) : [];
  const pickedTracks = pickCiTracks(tracks);
  useRememberCiPageShape(
    setShape,
    // Only the first page has all of it.
    taken === null || isHeld || tab !== "all" || project !== null || repositories.length === 0
      ? null
      : {
          hasProjects: repositories.length > 1,
          canStart: drawn.lists.some((list) => list.data?.access.canWrite === true),
          lines: pickedTracks.map(({ repositoryKey, workflowId }) => ({
            repositoryKey,
            workflowId,
          })),
          hasMoreLines: tracks.length > pickedTracks.length,
        },
  );
  // The open run's change as its row has it. A bar's run can be too old for the
  // list, and another tab can leave it out: then from all that is known here.
  const openRepository = shown.filter((entry) => entry.key === selectionKey);
  const knownRows = (): readonly CiRunRow[] => [
    ...TABS.flatMap((entry) =>
      rowsOf(
        openRepository,
        openRepository.map(({ key }) => ({
          data: queryClient.getQueryData<CiRunsAnswer>(ciQueryKeys.runs(key, entry.filter, 1)),
        })),
      ),
    ),
    ...pastRows.filter((row) => row.repositoryKey === selectionKey),
  ];
  const isOpenChange = (change: CiChange) =>
    selection !== null && ciChangeHasRun(change, selectionKey!, selection.runId);
  const openChange =
    selection === null
      ? null
      : (changes.find(isOpenChange) ??
        toCiChanges(newestCiRows(knownRows())).find(isOpenChange) ??
        null);
  const runFailures = drawn.shown.flatMap((repository, index) => {
    const error = drawn.lists[index]?.error;
    return error ? [{ repository, error }] : [];
  });
  const answered = drawn.lists.filter((list) => list.data !== undefined);
  // One yes is enough. Until it is known, the button keeps the place it had the last time.
  const mayStart = results.some((result) => result.data?.access.canWrite === true);
  const isStartKnown = mayStart || answered.length > 0 || (taken !== null && !isInsights);
  const canStart = mayStart || (!isStartKnown && shape.canStart);
  // One that said no is left out; one that has not answered may still say yes.
  const startable = shown.filter(
    (_entry, index) => results[index]?.data?.access.canWrite !== false,
  );

  // Which rows a press of the user's own opened: only then does the cursor follow.
  const [pressedRunId, setPressedRunId] = useState<string | null>(null);
  const [startedRunId, setStartedRunId] = useState<string | null>(null);
  const [startedName, setStartedName] = useState<string | null>(null);
  /** The workflow whose own Run button opened the form. */
  const [startWith, setStartWith] = useState<CiStartWith | null>(null);
  useEffect(() => {
    if (startedName === null) return;
    const timer = setTimeout(() => setStartedName(null), STARTED_NOTE_MS);
    return () => clearTimeout(timer);
  }, [startedName]);

  // What opened the detail gets the cursor back: the row, which stops saying
  // it is current by then, or the button, which a phone draws anew.
  const refocus = useRef<(() => HTMLElement | null) | null>(null);
  const closeDetail = () => {
    const row = document.querySelector<HTMLElement>(
      '[data-testid="ci-run-row"][aria-current="true"]',
    );
    refocus.current = () =>
      isStarting ? document.querySelector<HTMLElement>('[data-testid="ci-start-open"]') : row;
    setPressedRunId(null);
    if (isStarting) onStartingChange(false);
    else onSelectionChange(null);
  };
  useEffect(() => {
    if (hasDetail) return;
    refocus.current?.()?.focus();
    refocus.current = null;
  }, [hasDetail]);

  const closeRef = useRef(closeDetail);
  useEffect(() => {
    closeRef.current = closeDetail;
  });
  useEffect(() => {
    if (!hasDetail) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // Something on top closes itself first, and a field being typed in keeps its words.
      if (
        document.querySelector(
          '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]',
        )
      ) {
        return;
      }
      if (event.target instanceof HTMLElement && event.target.matches("input, textarea")) return;
      closeRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hasDetail]);

  // A list read since the failure that doesn't have it won't get it any more: the
  // run is too far back, and its dot would stay with nothing on the page to open.
  const isPastTheList = (key: string, failedAt: string) => {
    const list = drawn.lists[drawn.shown.findIndex((entry) => entry.key === key)]?.data;
    // The pull requests' list never has what fails on main or in a release.
    return hasOverview && list !== undefined && Date.parse(list.readAt) >= Date.parse(failedAt);
  };
  // Looking at a failure, open or in the list, is what takes its dot away.
  const seenNow = useCiFailures()
    .filter((failure) => {
      if (failure.seen || !attended) return false;
      const key = ciRepositoryKey(failure);
      return (
        (selection !== null && key === selectionKey && failure.runId === selection.runId) ||
        (listShown &&
          (isPastTheList(key, failure.failedAt) ||
            changes.some(
              (change) =>
                change.repositoryKey === key && change.runs.some((run) => run.id === failure.runId),
            )))
      );
    })
    .map((failure) => failure.id)
    .join("\n");
  useEffect(() => {
    if (seenNow !== "") markCiFailuresSeen(seenNow.split("\n"));
  }, [seenNow]);

  const retryAll = () => {
    retry();
    for (const result of results) if (result.isError) void result.refetch();
  };
  // Insights are of one project: the chosen one, the last one seen there, or
  // else the one that ran something last. It stays while the page is open, also
  // when its computer disconnects: another project's numbers look just the same.
  const [insightsChoice, setInsightsChoice] = useCiInsightsChoice();
  const [insightsKey, setInsightsKey] = useState<string | null>(null);
  if (isInsights && chosen !== null && insightsKey !== chosen.key) {
    setInsightsKey(chosen.key);
  } else if (isInsights && insightsKey === null && !isReading && repositories.length > 0) {
    const newest = rows.toSorted(
      (left, right) => Date.parse(right.run.createdAt) - Date.parse(left.run.createdAt),
    )[0]?.repositoryKey;
    setInsightsKey(
      repositories.some((entry) => entry.key === insightsChoice.repositoryKey)
        ? insightsChoice.repositoryKey
        : (newest ?? repositories[0]!.key),
    );
  }
  const insightsOf = chosen ?? repositories.find((entry) => entry.key === insightsKey) ?? null;
  const isInsightsGone =
    isInsights && insightsKey !== null && insightsOf === null && !isPending && !isReading;
  const pickedProject = isInsights ? insightsOf : chosen;
  const pickProject = (key: string | null) => {
    if (isInsights && key !== null) {
      setInsightsKey(key);
      setInsightsChoice({ ...insightsChoice, repositoryKey: key });
    }
    onProjectChange(key);
  };
  const hasInsights =
    isInsights || environments.some(({ capabilities }) => capabilities.ciInsights === true);

  const lastRunAt = new Map<string, Map<string, string>>();
  for (const { repositoryKey, run } of pastRows) {
    const ofRepository = lastRunAt.get(repositoryKey) ?? new Map<string, string>();
    lastRunAt.set(repositoryKey, ofRepository);
    const known = ofRepository.get(run.workflowId);
    if (known === undefined || run.updatedAt > known) {
      ofRepository.set(run.workflowId, run.updatedAt);
    }
  }

  const activeTab = TABS.find((entry) => entry.filter === filter) ?? TABS[0];
  // Every computer or every repository failed, so the page says so itself.
  const isUnavailable =
    rows.length === 0 &&
    answered.length === 0 &&
    (shown.length > 0 ? runFailures.length === shown.length : failures.length > 0 && !isPending);
  const needsSignIn =
    isUnavailable &&
    runFailures.length > 0 &&
    runFailures.every(({ error }) => isCiSignInError(error));

  const openRun = (repositoryKey: string, runId: string) => {
    const repository = repositories.find((entry) => entry.key === repositoryKey);
    if (!repository) return;
    setPressedRunId(runId);
    onSelectionChange({ host: repository.host, repository: repository.repository, runId });
  };
  const openStart = (like: CiStartWith | null) => {
    setStartedName(null);
    setStartWith(like);
    onStartingChange(true);
  };

  const body = (() => {
    if (environments.length === 0) {
      return <CiEmpty text="CI needs a newer Threadlines server." />;
    }
    if (needsSignIn) {
      const hosts = new Set(runFailures.map(({ repository }) => repository.provider));
      return (
        <CiSignIn
          error={runFailures[0]!.error}
          provider={hosts.size === 1 ? [...hosts][0]! : null}
        />
      );
    }
    if (isUnavailable) {
      const reasons = [
        ...runFailures.map(({ error }) => ciErrorText(error)),
        ...failures.map(({ message }) => message),
      ];
      return (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>Couldn't load runs</EmptyTitle>
            <EmptyDescription className="wrap-anywhere">{reasons[0]}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button variant="outline" size="sm" onClick={retryAll}>
              Try again
            </Button>
          </EmptyContent>
        </Empty>
      );
    }
    if (isInsightsGone) return <CiEmpty text="The computer with this project isn't connected." />;
    if (isInsights && (insightsOf !== null || isPending || isReading)) {
      return insightsOf === null ? (
        <CiInsightsSkeleton since={null} />
      ) : (
        <CiInsights
          key={insightsOf.key}
          repository={insightsOf}
          span={insightsChoice.span}
          onOpenRun={(runId) => openRun(insightsOf.key, runId)}
        />
      );
    }
    if (
      rows.length === 0 &&
      (taken === null || isPending || results.some((result) => result.isLoading))
    ) {
      return (
        <>
          {hasOverview ? (
            <CiWorkflowOverviewSkeleton
              lines={
                shape.lines.filter(
                  ({ repositoryKey }) => (project ?? repositoryKey) === repositoryKey,
                ).length
              }
              hasMore={shape.hasMoreLines && project === null}
            />
          ) : null}
          <CiRunListSkeleton />
        </>
      );
    }
    if (repositories.length === 0) {
      return <CiEmpty text="Add a project with a hosted repository to see its runs." />;
    }
    if (rows.length === 0) return <CiEmpty text={activeTab.empty} />;
    const [only] = results;
    return (
      <CiRunList
        changes={changes}
        pastRows={pastRows}
        repositoryLabels={labels}
        showsRepository={shown.length > 1}
        selectedRun={selection ? { repositoryKey: selectionKey!, runId: selection.runId } : null}
        onSelect={openRun}
        older={
          shown.length === 1 &&
          (only?.data?.hasMore === true || (pages > 1 && only?.isPlaceholderData))
            ? {
                isLoading: only?.isPlaceholderData === true,
                load: () => setOlder({ pagesFor, pages: pages + 1 }),
              }
            : null
        }
      >
        {drawn.isOverviewPending ? (
          <CiWorkflowOverviewSkeleton
            lines={rememberedLines.length}
            hasMore={shape.hasMoreLines && project === null}
          />
        ) : tracks.length > 0 ? (
          <CiWorkflowOverview
            tracks={tracks}
            repositoryLabels={labels}
            showsRepository={shown.length > 1}
            canStart={(key) =>
              drawn.lists[drawn.shown.findIndex((entry) => entry.key === key)]?.data?.access
                .canWrite === true
            }
            showsAll={showsAllTracks}
            onShowsAllChange={setShowsAllTracks}
            onOpenRun={openRun}
            onStart={({ repositoryKey, workflowId, runs }) =>
              openStart({ repositoryKey, workflowId, title: runs[0]!.title })
            }
          />
        ) : null}
      </CiRunList>
    );
  })();

  const controls = (
    <div className="ms-auto flex shrink-0 items-center gap-1.5">
      <CiAlertsMenu />
      {canStart ? (
        <Button
          variant="outline"
          size="sm"
          data-testid="ci-start-open"
          disabled={!isStartKnown && !isInsights}
          onClick={() => openStart(null)}
        >
          <PlayIcon className="size-3.5" />
          Run a workflow
        </Button>
      ) : null}
    </div>
  );

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col" data-testid="ci-view">
      <PageTitlebar label="CI">{isMobile && !hasDetail ? controls : null}</PageTitlebar>
      <div className="flex min-h-0 min-w-0 flex-1">
        <div
          {...glassPage.content}
          className={cn(
            "min-h-0 min-w-0 flex-1 overflow-y-auto",
            hasDetail
              ? "hidden lg:block lg:w-[400px] lg:flex-none lg:border-r lg:border-border"
              : "page-gutters",
          )}
        >
          <div
            {...glassPage.column}
            className={cn(
              "mx-auto flex min-h-full w-full flex-col py-6 desktop:py-8",
              hasDetail ? "px-4" : "max-w-3xl px-4 sm:px-6",
            )}
          >
            {/* On a phone the strip above has the name and the controls. */}
            {isMobile ? null : (
              <div className="flex min-h-8 items-center gap-2 sm:min-h-7">
                <h1 className="min-w-0 flex-1 text-lg font-medium tracking-tight">CI</h1>
                {controls}
              </div>
            )}

            {environments.length > 0 ? (
              <div className="@container mt-5 phone:mt-0">
                <div
                  role="tablist"
                  aria-label="CI"
                  className="flex items-end gap-5 border-b border-border @max-sm:gap-3 [&>button]:whitespace-nowrap"
                >
                  {TABS.map((entry) => (
                    <PageTabButton
                      key={entry.filter}
                      label={entry.label}
                      {...("narrowLabel" in entry ? { narrowLabel: entry.narrowLabel } : {})}
                      active={tab === entry.filter}
                      panelId={LIST_PANEL_ID}
                      onClick={() => onTabChange(entry.filter)}
                    />
                  ))}
                  {hasInsights ? (
                    <PageTabButton
                      label={INSIGHTS_LABEL}
                      active={isInsights}
                      panelId={LIST_PANEL_ID}
                      onClick={() => onTabChange("insights")}
                    />
                  ) : null}
                </div>
              </div>
            ) : null}
            {repositories.length > 1 || (isPending && shape.hasProjects) || isInsights ? (
              <div className="mt-4 flex min-h-8 items-center gap-2 sm:min-h-7">
                {isInsightsGone ||
                (repositories.length > 1 && !(isInsights && pickedProject === null)) ? (
                  <Select
                    value={pickedProject?.key ?? ALL_PROJECTS}
                    onValueChange={(value) => pickProject(value === ALL_PROJECTS ? null : value)}
                  >
                    <SelectTrigger
                      size="sm"
                      className="w-auto max-w-full min-w-0"
                      aria-label="Project"
                    >
                      <SelectValue>
                        {pickedProject
                          ? labels.get(pickedProject.key)
                          : isInsights
                            ? "Choose a project"
                            : "All projects"}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      {isInsights ? null : (
                        <SelectItem value={ALL_PROJECTS}>All projects</SelectItem>
                      )}
                      {repositories.map((entry) => (
                        <SelectItem key={entry.key} value={entry.key}>
                          {labels.get(entry.key)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                ) : shape.hasProjects && (isPending || isReading) ? (
                  <Skeleton
                    className="h-8 w-28 rounded-lg sm:h-7"
                    data-testid="ci-project-skeleton"
                  />
                ) : null}
                {isInsights ? (
                  <CiInsightSpanControl
                    span={insightsChoice.span}
                    onSpanChange={(span) => setInsightsChoice({ ...insightsChoice, span })}
                  />
                ) : null}
              </div>
            ) : null}

            {startedName === null ? null : (
              <p role="status" className="mt-4 text-xs wrap-anywhere text-muted-foreground">
                {startedName} started. Its run appears here in a moment.
              </p>
            )}
            {isUnavailable ? null : (
              <CiNotice
                problems={[
                  ...runFailures.map(({ repository, error }) => ({
                    kind: "project" as const,
                    key: repository.key,
                    name: labels.get(repository.key) ?? repository.repository,
                    text: ciErrorText(error),
                  })),
                  ...failures.map(({ environmentId, label, message }) => ({
                    kind: "computer" as const,
                    key: environmentId,
                    name: label,
                    text: message,
                  })),
                ]}
                onRetry={retryAll}
              />
            )}

            <div
              id={LIST_PANEL_ID}
              role="tabpanel"
              className="flex flex-1 flex-col"
              aria-labelledby={pageTabId(
                LIST_PANEL_ID,
                isInsights ? INSIGHTS_LABEL : activeTab.label,
              )}
            >
              {body}
            </div>
          </div>
        </div>

        {hasDetail ? (
          <div {...glassPage.content} className="page-gutters min-h-0 min-w-0 flex-1">
            {isStarting ? (
              <CiPanelFrame name="" onClose={closeDetail}>
                <h2 className="mt-1 mb-4 text-base leading-snug font-semibold">Run a workflow</h2>
                {isPending ? (
                  <CiRunSkeleton label="Loading projects" />
                ) : startable.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    You need write access to a repository to start its workflows.
                  </p>
                ) : (
                  <CiWorkflowsPanel
                    key={
                      startWith
                        ? `${startWith.repositoryKey} ${startWith.workflowId} ${startWith.title}`
                        : ""
                    }
                    repositories={startable}
                    repositoryLabels={labels}
                    initialRepositoryKey={startWith?.repositoryKey ?? chosen?.key ?? null}
                    startWith={startWith}
                    lastRunAt={lastRunAt}
                    onStarted={({ repository, workflowName, runId }) => {
                      if (runId === null) {
                        setStartedName(workflowName);
                        onStartingChange(false);
                        return;
                      }
                      setStartedRunId(runId);
                      setPressedRunId(runId);
                      onSelectionChange({
                        host: repository.host,
                        repository: repository.repository,
                        runId,
                      });
                    }}
                  />
                )}
              </CiPanelFrame>
            ) : selection ? (
              <CiSelectedRun
                key={`${selectionKey} ${selection.runId}`}
                selection={selection}
                repository={repositories.find((entry) => entry.key === selectionKey) ?? null}
                isPending={isPending}
                isUnsure={environments.length === 0 || failures.length > 0}
                justStarted={selection.runId === startedRunId}
                autoFocusTitle={selection.runId === pressedRunId}
                change={openChange}
                isChangePending={openChange === null && isHeld}
                onSelectRun={(runId) => openRun(selectionKey!, runId)}
                onClose={closeDetail}
              />
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** The run the address names, which may be in a repository no connected computer has. */
function CiSelectedRun({
  selection,
  repository,
  isPending,
  isUnsure,
  ...panel
}: {
  readonly selection: CiRunSelection;
  readonly repository: Parameters<typeof CiRunPanel>[0]["repository"] | null;
  readonly isPending: boolean;
  /** A computer that may have the repository can't be asked now. */
  readonly isUnsure: boolean;
} & Omit<Parameters<typeof CiRunPanel>[0], "repository" | "repositoryName" | "runId">) {
  if (repository) {
    return (
      <CiRunPanel
        repository={repository}
        repositoryName={repository.repository}
        runId={selection.runId}
        {...panel}
      />
    );
  }
  return (
    <CiPanelFrame name={selection.repository} onClose={panel.onClose}>
      {isPending ? (
        <CiRunSkeleton label="Loading run" />
      ) : (
        <CiEmpty
          text={
            isUnsure
              ? `Couldn't reach a computer with ${selection.repository}. Check that it's connected.`
              : `No connected computer has a project for ${selection.repository}. Add it, or connect the computer that has it.`
          }
        />
      )}
    </CiPanelFrame>
  );
}

function CiEmpty({ text }: { readonly text: string }) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyDescription className="wrap-anywhere">{text}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

function ciProblemCount(problems: readonly { readonly kind: "project" | "computer" }[]): string {
  return (["project", "computer"] as const)
    .flatMap((kind) => {
      const count = problems.filter((problem) => problem.kind === kind).length;
      return count === 0 ? [] : [`${count} ${kind}${count === 1 ? "" : "s"}`];
    })
    .join(" and ");
}

/** What could not be read, above everything that could. */
function CiNotice({
  problems,
  onRetry,
}: {
  readonly problems: readonly {
    readonly kind: "project" | "computer";
    readonly key: string;
    readonly name: string;
    readonly text: string;
  }[];
  readonly onRetry: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  if (problems.length === 0) return null;
  const [first] = problems;
  return (
    <div className="mt-4 text-xs text-muted-foreground" data-testid="ci-notice">
      <div className="flex items-baseline gap-3">
        {problems.length === 1 ? (
          <span className="min-w-0 wrap-anywhere">
            Couldn't load {first!.name}: {first!.text}
          </span>
        ) : (
          <button
            type="button"
            className={cn(TEXT_BUTTON_CLASS, "underline decoration-dotted underline-offset-2")}
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            Couldn't load {ciProblemCount(problems)}
          </button>
        )}
        <button
          type="button"
          className={cn(TEXT_BUTTON_CLASS, "shrink-0 underline underline-offset-2")}
          onClick={onRetry}
        >
          Try again
        </button>
      </div>
      {expanded && problems.length > 1 ? (
        <ul className="mt-1.5 flex flex-col gap-1">
          {problems.map((problem) => (
            <li key={problem.key} className="wrap-anywhere">
              {problem.name}: {problem.text}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
