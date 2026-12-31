/**
 * The Issues destination: every issue the user opened and every issue across
 * repositories and Azure DevOps projects the user's connected accounts have
 * write access to, in one split master-detail workspace.
 */
import { scopeProjectRef } from "@threadlines/client-runtime";
import type {
  EnvironmentId,
  IssueCreateResult,
  IssueDetail,
  IssueListInput,
  IssueScope,
  IssueSort,
  IssueState,
} from "@threadlines/contracts";
import { defaultSourceControlHost } from "@threadlines/shared/sourceControl";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  ExternalLinkIcon,
  FolderGit2Icon,
  GitBranchPlusIcon,
  MessageSquareIcon,
  PlusIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { openExternalUrl } from "../../lib/externalLinks";
import {
  syncWorkspaceIssueActivity,
  useIssueLists,
  type IssueEnvironmentFailure,
} from "../../lib/issuesReactQuery";
import {
  useIssuesUnreadStore,
  workspaceIssueContainerKey,
  type WorkspaceContainerActivity,
  type WorkspaceIssueActivityEntry,
} from "../../lib/issuesUnreadStore";
import { cn } from "../../lib/utils";
import { glassPage } from "../../theme/glassPage";
import { JiraIcon } from "../Icons";
import { PageTitlebar } from "../PageTitlebar";
import { JiraCredentialsDialog } from "../settings/SourceControlHostAuthDialogs";
import { RelativeTimeLabel } from "../RelativeTimeLabel";
import {
  PullRequestActorAvatar,
  PullRequestLabelPill,
} from "../pull-requests/pullRequestPresentation";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { PageTabButton, pageTabId } from "../ui/page-tabs";
import { Skeleton } from "../ui/skeleton";
import { TooltipWrapper } from "../ui/tooltip";
import { CloneIssueRepoDialog, type IssueThreadStartSource } from "./CloneIssueRepoDialog";
import { CreateIssueDialog } from "./CreateIssueDialog";
import {
  IssueFilterChipsRow,
  IssueFiltersButton,
  IssueSortMenu,
  IssueStateToggle,
} from "./IssueFilters";
import { IssueTabStrip, issueTabButtonId } from "./IssueTabStrip";
import { LazyIssueDetailPanel } from "./LazyIssueDetailPanel";
import { issueFilterChips } from "./issueFilterChips";
import {
  ISSUE_PROVIDER_LABELS,
  ISSUE_SCOPE_LABELS,
  issueThreadStart,
  formatIssueSelection,
  issueBadgeTone,
  issueCanonicalKey,
  issueRefFromSelection,
  matchesIssueSelection,
  parseLabelList,
  resolveIssueListSpan,
  type IssueEntry,
  type IssueFilters,
  type IssueSelection,
  type ScopedIssueHostStatus,
  type ScopedIssueListError,
  formatIssueDisplayKey,
  issueHostName,
} from "./issues.logic";
import {
  issueTabId,
  useIssueTabsStore,
  type IssueTab,
  type IssueTabStatus,
  type IssueTabTarget,
} from "./issueTabsStore";

const SCOPE_TABS = [
  { value: "maintained", label: ISSUE_SCOPE_LABELS.maintained },
  { value: "authored", label: ISSUE_SCOPE_LABELS.authored },
  { value: "assigned", label: ISSUE_SCOPE_LABELS.assigned },
] as const satisfies readonly { readonly value: IssueScope; readonly label: string }[];

const LIST_PANEL_ID = "issues-list";
const DETAIL_PANEL_ID = "issues-detail";
const SEARCH_DEBOUNCE_MS = 300;
const META_SEPARATOR_CLASS = "shrink-0 text-muted-foreground";

const ROW_ACTIONS_CLASS =
  "absolute inset-y-0 right-0 flex items-center gap-0.5 rounded-r-md bg-background pr-2 pl-8 opacity-0 transition-opacity before:pointer-events-none before:absolute before:inset-0 before:rounded-r-md before:bg-muted [mask-image:linear-gradient(to_right,transparent,black_24px)] group-hover/issue-row:opacity-100 group-focus-within/issue-row:opacity-100 pointer-coarse:hidden";

const EMPTY_LIST_COPY: Record<IssueScope, Record<IssueState, string>> = {
  maintained: {
    open: "No open issues across your maintained repositories.",
    closed: "No closed issues found across your maintained repositories.",
  },
  authored: {
    open: "No open issues opened by your connected accounts.",
    closed: "No closed issues opened by your connected accounts.",
  },
  assigned: {
    open: "No open issues assigned to your connected accounts.",
    closed: "No closed issues assigned to your connected accounts.",
  },
};

export function IssuesView({
  scope,
  state,
  selection,
  query,
  filters,
  sort,
  onScopeChange,
  onStateChange,
  onSelectionChange,
  onQueryChange,
  onFiltersChange,
  onSortChange,
}: {
  readonly scope: IssueScope;
  readonly state: IssueState;
  readonly selection: IssueSelection | null;
  readonly query: string;
  readonly filters: IssueFilters;
  readonly sort: IssueSort;
  readonly onScopeChange: (scope: IssueScope) => void;
  readonly onStateChange: (state: IssueState) => void;
  readonly onSelectionChange: (selection: IssueSelection | null) => void;
  readonly onQueryChange: (query: string) => void;
  readonly onFiltersChange: (filters: IssueFilters) => void;
  readonly onSortChange: (sort: IssueSort) => void;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { handleNewThread } = useNewThreadHandler();
  const [draftQuery, setDraftQuery] = useState(query);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [jiraDialogOpen, setJiraDialogOpen] = useState(false);
  const [threadStartTarget, setThreadStartTarget] = useState<{
    readonly environmentId: EnvironmentId;
    readonly issue: IssueThreadStartSource;
  } | null>(null);

  useEffect(() => {
    setDraftQuery(query);
  }, [query]);

  useEffect(() => {
    if (draftQuery === query) return;
    const timer = window.setTimeout(() => {
      onQueryChange(draftQuery);
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [draftQuery, onQueryChange, query]);

  const listInput = useMemo<Omit<IssueListInput, "cursor" | "force">>(() => {
    const labels = parseLabelList(filters.labels);
    return {
      scope,
      state,
      ...(query.trim().length > 0 ? { query: query.trim() } : {}),
      ...(filters.provider ? { provider: filters.provider } : {}),
      ...(filters.host.trim().length > 0 ? { host: filters.host.trim() } : {}),
      ...(filters.container.trim().length > 0 ? { container: filters.container.trim() } : {}),
      ...(labels.length > 0 ? { labels } : {}),
      ...(filters.assignee.trim().length > 0 ? { assignee: filters.assignee.trim() } : {}),
      ...(filters.author.trim().length > 0 ? { author: filters.author.trim() } : {}),
      ...(filters.workspaceOnly ? { workspaceOnly: true } : {}),
      sort,
    };
  }, [filters, query, scope, sort, state]);

  const snapshot = useIssueLists({ listInput, queryClient });
  const span = useMemo(() => resolveIssueListSpan(snapshot.entries), [snapshot.entries]);
  const writableContainers = useMemo(
    () => snapshot.containers.filter((container) => container.viewerWriteAccess !== "denied"),
    [snapshot.containers],
  );

  const serverSyncByEnv = useIssuesUnreadStore((store) => store.serverSyncByEnv);
  const syncedEnvironments = useMemo(() => {
    const set = new Set<EnvironmentId>();
    for (const env of snapshot.environments) {
      if (env.supportsSeenSync) set.add(env.environmentId);
    }
    return set;
  }, [snapshot.environments]);

  // Advance the workspace unread watermark whenever the user views open issues
  // directly (including after pressing Refresh) and push to server-synced
  // environments so other connected devices clear their rail dot immediately.
  useEffect(() => {
    if (state !== "open" || snapshot.isPending) return;
    const entriesByKey = new Map<string, WorkspaceIssueActivityEntry[]>();
    for (const entry of snapshot.entries) {
      if (!entry.inWorkspace) continue;
      const key = workspaceIssueContainerKey(entry.environmentId, entry);
      const list = entriesByKey.get(key) ?? [];
      list.push({ number: entry.number, updatedAt: entry.updatedAt });
      entriesByKey.set(key, list);
    }

    const activity = new Map<string, WorkspaceContainerActivity>();
    const hasNarrowingFilters = query.trim().length > 0 || issueFilterChips(filters).length > 0;
    if (
      scope === "maintained" &&
      !hasNarrowingFilters &&
      !snapshot.hasMore &&
      snapshot.errors.length === 0
    ) {
      for (const container of snapshot.containers) {
        if (!container.inWorkspace) continue;
        const key = workspaceIssueContainerKey(container.environmentId, container);
        if (!activity.has(key)) {
          activity.set(key, { floorAt: "", entries: entriesByKey.get(key) ?? [] });
        }
      }
    }
    for (const [key, entries] of entriesByKey) {
      if (!activity.has(key)) {
        activity.set(key, { floorAt: "", entries });
      }
    }
    if (activity.size > 0) {
      syncWorkspaceIssueActivity(queryClient, activity, {
        markAllSeen: true,
        syncedEnvironments,
      });
    }
  }, [
    filters,
    query,
    queryClient,
    scope,
    serverSyncByEnv,
    snapshot.containers,
    snapshot.entries,
    snapshot.errors.length,
    snapshot.hasMore,
    snapshot.isPending,
    state,
    syncedEnvironments,
  ]);

  // Open issue tabs beside the list.
  const tabs = useIssueTabsStore((store) => store.tabs);
  const openTab = useIssueTabsStore((store) => store.open);
  const closeTab = useIssueTabsStore((store) => store.close);
  const markTabStatus = useIssueTabsStore((store) => store.markStatus);

  const selectionKey = selection ? formatIssueSelection(selection) : null;
  const [pressedKey, setPressedKey] = useState<string | null>(null);
  const rowToRefocus = useRef<HTMLElement | null>(null);

  const showIssue = useCallback(
    (target: IssueTabTarget) => {
      onSelectionChange({
        environmentId: target.environmentId,
        provider: target.provider,
        host: target.host,
        container: target.container,
        number: target.number,
        ...(target.account ? { account: target.account } : {}),
      });
    },
    [onSelectionChange],
  );

  const handleSelectTab = useCallback(
    (tab: IssueTab) => {
      setPressedKey(null);
      showIssue(tab);
    },
    [showIssue],
  );

  const handleSelectRow = useCallback(
    (entry: IssueEntry) => {
      const target: IssueTabTarget = {
        environmentId: entry.environmentId,
        provider: entry.provider,
        host: entry.host,
        container: entry.container,
        number: entry.number,
        ...(entry.displayKey ? { displayKey: entry.displayKey } : {}),
        ...(entry.account ? { account: entry.account } : {}),
        state: entry.state,
        stateReason: entry.stateReason,
      };
      openTab(target);
      setPressedKey(
        formatIssueSelection({
          environmentId: entry.environmentId,
          provider: entry.provider,
          host: entry.host,
          container: entry.container,
          number: entry.number,
          ...(entry.account ? { account: entry.account } : {}),
        }),
      );
      showIssue(target);
    },
    [openTab, showIssue],
  );

  const closeSelection = useCallback(() => {
    rowToRefocus.current = document.querySelector<HTMLElement>(
      '[data-testid="issues-row"][aria-current="true"]',
    );
    setPressedKey(null);
    onSelectionChange(null);
  }, [onSelectionChange]);

  useEffect(() => {
    if (selection !== null) return;
    const row = rowToRefocus.current;
    rowToRefocus.current = null;
    row?.focus();
  }, [selection]);

  useEffect(() => {
    if (!selection) return;
    openTab({
      environmentId: selection.environmentId,
      provider: selection.provider,
      host: selection.host,
      container: selection.container,
      number: selection.number,
      ...(selection.account ? { account: selection.account } : {}),
    });
  }, [openTab, selection]);

  const tabStatuses = useMemo(() => {
    const map = new Map<string, IssueTabStatus>();
    for (const entry of snapshot.entries) {
      map.set(
        issueTabId({
          environmentId: entry.environmentId,
          provider: entry.provider,
          host: entry.host,
          container: entry.container,
          number: entry.number,
          ...(entry.account ? { account: entry.account } : {}),
        }),
        { state: entry.state, stateReason: entry.stateReason },
      );
    }
    return map;
  }, [snapshot.entries]);

  useEffect(() => {
    markTabStatus(tabStatuses);
  }, [markTabStatus, tabStatuses]);

  const tabViews = useMemo<readonly IssueTab[]>(
    () => tabs.map((tab) => ({ ...tab, ...tabStatuses.get(tab.id) })),
    [tabStatuses, tabs],
  );

  const activeTabId = selection
    ? issueTabId({
        environmentId: selection.environmentId,
        provider: selection.provider,
        host: selection.host,
        container: selection.container,
        number: selection.number,
        ...(selection.account ? { account: selection.account } : {}),
      })
    : null;

  const handleCloseTab = useCallback(
    (tab: IssueTab) => {
      const wasShowing = tab.id === activeTabId;
      const next = closeTab(tab.id);
      if (!wasShowing) return;
      if (next) {
        handleSelectTab(next);
        return;
      }
      closeSelection();
    },
    [activeTabId, closeSelection, closeTab, handleSelectTab],
  );

  useEffect(() => {
    if (!selection) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"]') !== null) return;
      closeSelection();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeSelection, selection]);

  const handleRefresh = useCallback(() => {
    setIsRefreshing(true);
    void snapshot.refresh().finally(() => {
      setIsRefreshing(false);
    });
  }, [snapshot]);

  const handleStartThreadForIssue = useCallback(
    (environmentId: EnvironmentId, issue: IssueThreadStartSource) => {
      const matchedProjects = issue.repositories.filter((repo) => repo.projectId !== undefined);
      if (
        issue.repositories.length === 1 &&
        matchedProjects.length === 1 &&
        matchedProjects[0]?.projectId
      ) {
        void handleNewThread(
          scopeProjectRef(environmentId, matchedProjects[0].projectId),
          issueThreadStart({
            provider: issue.provider,
            container: issue.container,
            number: issue.number,
            ...(issue.displayKey ? { displayKey: issue.displayKey } : {}),
            title: issue.title,
            url: issue.url,
            body: issue.body ?? "",
            labels: issue.labels,
            comments: issue.comments ?? [],
          }),
        );
        return;
      }
      setThreadStartTarget({ environmentId, issue });
    },
    [handleNewThread],
  );

  const handleIssueCreated = useCallback(
    (environmentId: EnvironmentId, created: IssueCreateResult) => {
      const target: IssueTabTarget = {
        environmentId,
        provider: created.provider,
        host: created.host,
        container: created.container,
        number: created.number,
        ...(created.displayKey ? { displayKey: created.displayKey } : {}),
        ...(created.account ? { account: created.account } : {}),
        state: created.state,
        stateReason: null,
      };
      openTab(target);
      showIssue(target);
    },
    [openTab, showIssue],
  );

  const isNarrowed = query.trim().length > 0 || issueFilterChips(filters).length > 0;
  const jiraEnvironment =
    snapshot.environments.find((environment) => environment.supportsJira) ?? null;
  const supportsGitea = snapshot.environments.some((environment) => environment.supportsGitea);
  const readyHosts = snapshot.hosts.filter((host) => host.status === "ready");
  const authIssueHosts = snapshot.hosts.filter(
    (host) => host.status === "unauthenticated" || host.status === "missing-tool",
  );
  const showSignInOnly =
    !snapshot.isPending &&
    !snapshot.isUnavailable &&
    snapshot.entries.length === 0 &&
    readyHosts.length === 0 &&
    (authIssueHosts.length > 0 || (snapshot.hosts.length === 0 && snapshot.errors.length === 0));

  const body = (() => {
    if (snapshot.environments.length === 0) {
      return <IssuesEmpty description="Issues need a newer Threadlines server." />;
    }
    if (snapshot.isPending) {
      return <IssuesLoadingSkeleton />;
    }
    if (snapshot.isUnavailable) {
      const [onlyFailure, ...otherFailures] = snapshot.environmentFailures;
      return (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>Couldn't load issues</EmptyTitle>
            <EmptyDescription>
              {onlyFailure && otherFailures.length === 0
                ? onlyFailure.message
                : "None of your computers answered."}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button variant="outline" size="sm" disabled={isRefreshing} onClick={handleRefresh}>
              Try again
            </Button>
          </EmptyContent>
        </Empty>
      );
    }
    if (showSignInOnly) {
      return (
        <Empty data-testid="issues-signin-empty">
          <EmptyHeader>
            <EmptyTitle>Sign in to a source control tool</EmptyTitle>
            <EmptyDescription>
              {supportsGitea
                ? jiraEnvironment
                  ? "Threadlines reads issues from GitHub (gh), GitLab (glab), Azure DevOps (az), and Gitea, Forgejo, or Codeberg on the server, and from Jira Cloud sites you connect."
                  : "Threadlines reads issues from GitHub (gh), GitLab (glab), Azure DevOps (az), and Gitea, Forgejo, or Codeberg on the server."
                : jiraEnvironment
                  ? "Threadlines reads issues from GitHub (gh), GitLab (glab), and Azure DevOps (az) on the server, and from Jira Cloud sites you connect."
                  : "Threadlines reads issues from GitHub (gh), GitLab (glab), and Azure DevOps (az) on the server."}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent className="flex-row flex-wrap justify-center gap-2">
            {jiraEnvironment ? (
              <Button
                variant="ghost"
                size="sm"
                data-testid="issues-connect-jira"
                onClick={() => setJiraDialogOpen(true)}
              >
                <JiraIcon className="size-3.5" aria-hidden />
                Connect Jira Cloud
              </Button>
            ) : null}
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                void navigate({ to: "/settings/source-control" });
              }}
            >
              Open Source Control settings
            </Button>
          </EmptyContent>
        </Empty>
      );
    }
    if (snapshot.entries.length === 0) {
      return (
        <IssuesEmpty
          description={
            isNarrowed ? "No issues match those filters." : EMPTY_LIST_COPY[scope][state]
          }
        />
      );
    }

    return (
      <div className="mt-4 flex flex-col">
        <div className="flex flex-col divide-y divide-border/50" data-testid="issues-list-rows">
          {snapshot.entries.map((entry) => (
            <IssueRow
              key={`${entry.environmentId}:${issueCanonicalKey(entry)}`}
              entry={entry}
              showHost={span.multipleHosts}
              showEnvironment={span.multipleEnvironments}
              selected={selection !== null && matchesIssueSelection(selection, entry)}
              onSelect={handleSelectRow}
              onStartThread={(item) => handleStartThreadForIssue(item.environmentId, item)}
            />
          ))}
        </div>

        {snapshot.hasMore || snapshot.loadMoreError ? (
          <div className="mt-5 flex flex-col items-center gap-2 pb-4">
            {snapshot.loadMoreError ? (
              <p className="text-xs text-destructive">{snapshot.loadMoreError}</p>
            ) : null}
            {snapshot.hasMore ? (
              <Button
                variant="outline"
                size="sm"
                disabled={snapshot.isLoadingMore}
                data-testid="issues-load-more"
                onClick={() => void snapshot.loadMore()}
              >
                {snapshot.isLoadingMore ? "Loading more..." : "Load more"}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  })();

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col" data-testid="issues-view">
      <PageTitlebar label="Issues" />
      <div className="flex min-h-0 min-w-0 flex-1">
        <div
          {...glassPage.content}
          className={cn(
            "min-h-0 min-w-0 flex-1 overflow-y-auto",
            selection
              ? "hidden lg:block lg:w-[400px] lg:flex-none lg:border-r lg:border-border"
              : "page-gutters",
          )}
        >
          <div
            {...glassPage.column}
            className={cn(
              "@container mx-auto flex min-h-full w-full flex-col py-8",
              selection ? "px-4" : "max-w-3xl px-6",
            )}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h1 className="mb-1 hidden text-lg font-medium tracking-tight desktop:block">
                  Issues
                </h1>
                <p className="text-sm text-muted-foreground">
                  Issues you opened and issues across every project you maintain.
                </p>
              </div>
              {writableContainers.length > 0 ? (
                <Button
                  size="sm"
                  variant="outline"
                  className="shrink-0"
                  data-testid="issues-new-button"
                  onClick={() => setCreateOpen(true)}
                >
                  <PlusIcon className="size-3.5" />
                  New issue
                </Button>
              ) : null}
            </div>

            {snapshot.environments.length > 0 ? (
              <>
                <div className="mt-6 flex items-end justify-between gap-3 border-b border-border">
                  <div
                    role="tablist"
                    aria-label="Issue view"
                    className="flex items-center gap-4 whitespace-nowrap @lg:gap-5"
                  >
                    {SCOPE_TABS.map((tab) => (
                      <PageTabButton
                        key={tab.value}
                        label={tab.label}
                        active={scope === tab.value}
                        panelId={LIST_PANEL_ID}
                        onClick={() => onScopeChange(tab.value)}
                      />
                    ))}
                  </div>
                </div>

                <div className="mt-4 flex flex-wrap items-center gap-2 @lg:flex-nowrap">
                  <Input
                    className="w-full min-w-0 @lg:w-auto @lg:flex-1"
                    size="sm"
                    type="search"
                    aria-label="Search issues by title, body, number, or repository"
                    placeholder="Search issues"
                    data-testid="issues-search-input"
                    spellCheck={false}
                    value={draftQuery}
                    onChange={(event) => setDraftQuery(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        onQueryChange(draftQuery);
                      }
                    }}
                  />
                  <div className="flex w-full items-center justify-between gap-2 @lg:w-auto @lg:justify-end">
                    <IssueStateToggle state={state} onStateChange={onStateChange} />
                    <div className="flex items-center gap-1">
                      <IssueSortMenu sort={sort} onSortChange={onSortChange} />
                      <IssueFiltersButton
                        filters={filters}
                        entries={snapshot.entries}
                        containers={snapshot.containers}
                        hosts={snapshot.hosts}
                        onFiltersChange={onFiltersChange}
                      />
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        className="shrink-0"
                        tooltip="Refresh"
                        aria-label="Refresh issues"
                        data-testid="issues-refresh"
                        onClick={handleRefresh}
                      >
                        <RefreshCwIcon
                          className={cn(
                            "size-3.5",
                            (isRefreshing || snapshot.isFetching) &&
                              "animate-spin motion-reduce:animate-none",
                          )}
                        />
                      </Button>
                    </div>
                  </div>
                </div>

                <IssueFilterChipsRow filters={filters} onFiltersChange={onFiltersChange} />
              </>
            ) : null}

            <IssuesCoverageNotice
              hosts={snapshot.hosts}
              errors={snapshot.errors}
              environmentFailures={snapshot.environmentFailures}
              hidden={showSignInOnly || snapshot.isUnavailable}
              onRetry={handleRefresh}
              onOpenSettings={() => {
                void navigate({ to: "/settings/source-control" });
              }}
            />

            <div
              id={LIST_PANEL_ID}
              role="tabpanel"
              aria-labelledby={pageTabId(
                LIST_PANEL_ID,
                SCOPE_TABS.find((tab) => tab.value === scope)?.label ?? SCOPE_TABS[0].label,
              )}
            >
              {body}
            </div>
          </div>
        </div>

        {selection ? (
          <div
            className="page-gutters flex min-h-0 min-w-0 flex-1 flex-col"
            data-testid="issues-detail-column"
          >
            <IssueTabStrip
              tabs={tabViews}
              activeId={activeTabId}
              panelId={DETAIL_PANEL_ID}
              onSelect={handleSelectTab}
              onClose={handleCloseTab}
            />
            <div
              id={DETAIL_PANEL_ID}
              {...glassPage.content}
              role="tabpanel"
              className="min-h-0 min-w-0 flex-1"
              {...(activeTabId ? { "aria-labelledby": issueTabButtonId(activeTabId) } : {})}
            >
              <LazyIssueDetailPanel
                key={activeTabId ?? selectionKey}
                environmentId={selection.environmentId}
                reference={issueRefFromSelection(selection)}
                autoFocusTitle={pressedKey !== null && pressedKey === selectionKey}
                onClose={closeSelection}
                onStartThread={(detail: IssueDetail) =>
                  handleStartThreadForIssue(selection.environmentId, detail)
                }
              />
            </div>
          </div>
        ) : null}
      </div>

      <CreateIssueDialog
        open={createOpen}
        containers={writableContainers}
        defaultEnvironmentId={snapshot.environments[0]?.environmentId ?? null}
        onOpenChange={setCreateOpen}
        onCreated={handleIssueCreated}
      />

      {jiraEnvironment ? (
        <JiraCredentialsDialog
          open={jiraDialogOpen}
          onOpenChange={setJiraDialogOpen}
          environmentId={jiraEnvironment.environmentId}
        />
      ) : null}

      <CloneIssueRepoDialog
        open={threadStartTarget !== null}
        environmentId={
          (threadStartTarget?.environmentId ??
            snapshot.environments[0]?.environmentId ??
            "local") as EnvironmentId
        }
        issue={threadStartTarget?.issue ?? null}
        onOpenChange={(open) => {
          if (!open) setThreadStartTarget(null);
        }}
      />
    </div>
  );
}

function IssuesEmpty({ description }: { readonly description: string }) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

const SKELETON_ROWS = [
  { title: "w-3/5", meta: "w-44" },
  { title: "w-2/5", meta: "w-32" },
  { title: "w-4/5", meta: "w-52" },
  { title: "w-1/2", meta: "w-36" },
  { title: "w-3/4", meta: "w-48" },
] as const;

function IssuesLoadingSkeleton() {
  return (
    <section className="mt-6" role="status" aria-label="Loading issues">
      <div className="flex flex-col divide-y divide-border/50">
        {SKELETON_ROWS.map((row) => (
          <div
            key={row.title}
            className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-2.5 px-2 py-2.5"
          >
            <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
              <Skeleton className="size-3.5 rounded-full" />
            </span>
            <div className="flex min-w-0 flex-col gap-0.5">
              <div className="flex h-5 items-center justify-between gap-3">
                <Skeleton className={cn("h-3.5 rounded-full", row.title)} />
                <Skeleton className="h-3 w-8 shrink-0 rounded-full" />
              </div>
              <div className="flex h-4 items-center">
                <Skeleton className={cn("h-2.5 rounded-full", row.meta)} />
              </div>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

/**
 * Surfaces partial failures, unauthenticated hosts, and unsupported providers
 * (such as Bitbucket Cloud, whose native issue tracker was sunsetted) without
 * blocking the list.
 */
function IssuesCoverageNotice({
  hosts,
  errors,
  environmentFailures,
  hidden,
  onRetry,
  onOpenSettings,
}: {
  readonly hosts: readonly ScopedIssueHostStatus[];
  readonly errors: readonly ScopedIssueListError[];
  readonly environmentFailures: readonly IssueEnvironmentFailure[];
  readonly hidden: boolean;
  readonly onRetry: () => void;
  readonly onOpenSettings: () => void;
}) {
  const [expanded, setExpanded] = useState(false);

  const nonReadyHosts = hosts.filter((host) => host.status !== "ready");
  if (
    hidden ||
    (nonReadyHosts.length === 0 && errors.length === 0 && environmentFailures.length === 0)
  ) {
    return null;
  }

  const unsupportedHosts = nonReadyHosts.filter((host) => host.status === "unsupported");
  const authHosts = nonReadyHosts.filter(
    (host) => host.status === "unauthenticated" || host.status === "missing-tool",
  );
  const failedHosts = nonReadyHosts.filter((host) => host.status === "failed");

  const summaryParts: string[] = [];
  if (unsupportedHosts.length > 0) {
    const names = [...new Set(unsupportedHosts.map((h) => ISSUE_PROVIDER_LABELS[h.provider]))];
    summaryParts.push(`${names.join(", ")} native issues are unavailable`);
  }
  if (authHosts.length > 0) {
    summaryParts.push(
      `${authHosts.length} source control ${authHosts.length === 1 ? "host needs" : "hosts need"} sign-in`,
    );
  }
  const failureCount = failedHosts.length + errors.length + environmentFailures.length;
  if (failureCount > 0) {
    summaryParts.push(`Couldn't load ${failureCount} ${failureCount === 1 ? "source" : "sources"}`);
  }

  const details: Array<{ readonly key: string; readonly text: string }> = [
    ...nonReadyHosts.map((host) => ({
      key: `host:${host.environmentId}:${host.provider}:${host.host}:${host.account ?? ""}`,
      text: `${ISSUE_PROVIDER_LABELS[host.provider]} (${host.host}): ${host.detail ?? host.status}`,
    })),
    ...errors.map((error, index) => ({
      key: `err:${error.environmentId}:${error.provider}:${error.host}:${error.container ?? index}`,
      text: `${error.container ?? error.host}: ${error.detail}`,
    })),
    ...environmentFailures.map((failure) => ({
      key: `env:${failure.environmentId}`,
      text: `${failure.label}: ${failure.message}`,
    })),
  ];

  return (
    <div className="mt-4 text-xs text-muted-foreground" data-testid="issues-notice">
      <div className="flex flex-wrap items-center gap-2">
        <TooltipWrapper
          tooltip={
            <div className="flex max-w-xs flex-col gap-1">
              {details.map((detail) => (
                <p key={detail.key}>{detail.text}</p>
              ))}
            </div>
          }
        >
          <button
            type="button"
            className="cursor-pointer rounded-sm underline decoration-dotted underline-offset-2 transition-colors hover:text-foreground focus-ring"
            aria-expanded={expanded}
            onClick={() => setExpanded((previous) => !previous)}
          >
            {summaryParts.join(" · ")}
          </button>
        </TooltipWrapper>
        {authHosts.length > 0 ? (
          <button
            type="button"
            className="cursor-pointer rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-ring"
            onClick={onOpenSettings}
          >
            Source Control settings
          </button>
        ) : null}
        {failureCount > 0 ? (
          <button
            type="button"
            className="cursor-pointer rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-ring"
            onClick={onRetry}
          >
            Retry
          </button>
        ) : null}
      </div>
      {expanded ? (
        <ul className="mt-1.5 flex flex-col gap-0.5 pl-3">
          {details.map((detail) => (
            <li key={detail.key} className="break-words">
              {detail.text}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function IssueRow({
  entry,
  showHost,
  showEnvironment,
  selected,
  onSelect,
  onStartThread,
}: {
  readonly entry: IssueEntry;
  readonly showHost: boolean;
  readonly showEnvironment: boolean;
  readonly selected: boolean;
  readonly onSelect: (entry: IssueEntry) => void;
  readonly onStartThread: (entry: IssueEntry) => void;
}) {
  const tone = issueBadgeTone(entry.state, entry.stateReason, entry.hostState);
  const openOnHostLabel = `Open on ${issueHostName(entry.provider, entry.host)}`;
  const startThreadLabel =
    entry.inWorkspace || entry.repositories.length === 0
      ? "Start thread"
      : "Clone and start thread";
  const issueKey = formatIssueDisplayKey(entry);
  const defaultHost = defaultSourceControlHost(entry.provider);
  const containerLabel =
    showHost &&
    entry.provider !== "jira" &&
    (!defaultHost || entry.host.toLowerCase() !== defaultHost.toLowerCase())
      ? `${entry.host}/${entry.container}`
      : entry.container;

  const visibleLabels = entry.labels.slice(0, 2);
  const hiddenLabelCount = entry.labels.length - visibleLabels.length;
  const rowLabel = `${tone.label} issue ${issueKey} in ${containerLabel}: ${entry.title}`;

  const meta: readonly {
    readonly key: string;
    readonly fit: "whole" | "truncate";
    readonly className?: string;
    readonly hideOnNarrow?: boolean;
    readonly content: ReactNode;
  }[] = [
    { key: "number", fit: "whole", className: "font-mono", content: issueKey },
    {
      key: "container",
      fit: "truncate",
      content: <span className="truncate">{containerLabel}</span>,
    },
    ...(entry.workItemType
      ? [
          {
            key: "type",
            fit: "whole" as const,
            className: "font-mono text-[10px] uppercase",
            hideOnNarrow: true,
            content: <span>{entry.workItemType}</span>,
          },
        ]
      : []),
    ...(entry.author
      ? [
          {
            key: "author",
            fit: "truncate" as const,
            content: (
              <>
                <PullRequestActorAvatar actor={entry.author} />
                <span className="truncate">{entry.author.login}</span>
              </>
            ),
          },
        ]
      : []),
    ...(showEnvironment
      ? [
          {
            key: "environment",
            fit: "truncate" as const,
            hideOnNarrow: true,
            content: <span className="truncate">{entry.environmentLabel}</span>,
          },
        ]
      : []),
    ...(visibleLabels.length > 0
      ? [
          {
            key: "labels",
            fit: "truncate" as const,
            hideOnNarrow: true,
            content: (
              <>
                {visibleLabels.map((label) => (
                  <PullRequestLabelPill key={label.name} name={label.name} color={label.color} />
                ))}
                {hiddenLabelCount > 0 ? (
                  <span className="shrink-0">+{hiddenLabelCount}</span>
                ) : null}
              </>
            ),
          },
        ]
      : []),
    ...(entry.inWorkspace
      ? [
          {
            key: "workspace",
            fit: "whole" as const,
            hideOnNarrow: true,
            content: (
              <TooltipWrapper tooltip="Repository is in your local workspace">
                <span className="pointer-events-auto inline-flex items-center gap-1 text-muted-foreground">
                  <FolderGit2Icon aria-hidden className="size-3" />
                </span>
              </TooltipWrapper>
            ),
          },
        ]
      : []),
  ];

  return (
    <div
      className={cn(
        "group/issue-row relative -mx-2 rounded-md transition-colors hover:bg-muted focus-within:bg-muted",
        selected && "bg-muted",
      )}
    >
      <button
        type="button"
        className="absolute inset-0 z-0 w-full cursor-pointer rounded-md focus-ring"
        data-testid="issues-row"
        aria-current={selected ? "true" : undefined}
        aria-label={rowLabel}
        onClick={() => onSelect(entry)}
      />
      <div className="pointer-events-none relative grid grid-cols-[auto_minmax(0,1fr)] items-start gap-2.5 px-2 py-2.5 select-none">
        <span className={cn("mt-0.5 shrink-0", tone.className)}>
          <tone.Icon aria-hidden className="size-4" />
        </span>
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="flex w-full min-w-0 items-baseline gap-3">
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground/90">
              {entry.title}
            </span>
            <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
              <RelativeTimeLabel at={entry.updatedAt} />
            </span>
          </span>
          <span className="flex w-full min-w-0 items-center gap-2 text-xs text-muted-foreground">
            <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden whitespace-nowrap">
              {meta.map((item, index) => (
                <span
                  key={item.key}
                  className={cn(
                    "flex items-center gap-1.5",
                    item.fit === "whole" ? "shrink-0" : "min-w-0",
                    item.hideOnNarrow && "@max-lg:hidden",
                  )}
                >
                  {index > 0 ? <span className={META_SEPARATOR_CLASS}>·</span> : null}
                  <span className={cn("flex min-w-0 items-center gap-1.5", item.className)}>
                    {item.content}
                  </span>
                </span>
              ))}
            </span>

            {entry.assignees.length > 0 ? (
              <span className="flex shrink-0 items-center -space-x-1 @max-md:hidden">
                {entry.assignees.slice(0, 2).map((assignee) => (
                  <PullRequestActorAvatar
                    key={assignee.login}
                    actor={assignee}
                    className="ring-1 ring-background"
                  />
                ))}
              </span>
            ) : null}

            {entry.commentCount > 0 ? (
              <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[11px] tabular-nums text-muted-foreground">
                <MessageSquareIcon aria-hidden className="size-3" />
                {entry.commentCount}
              </span>
            ) : null}
          </span>
        </span>
      </div>

      <span className={ROW_ACTIONS_CLASS}>
        <Button
          variant="ghost"
          size="icon-xs"
          className="relative"
          tooltip={openOnHostLabel}
          aria-label={openOnHostLabel}
          onClick={() => openExternalUrl(entry.url)}
        >
          <ExternalLinkIcon />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          className="relative"
          tooltip={startThreadLabel}
          aria-label={startThreadLabel}
          data-testid="issues-row-start-thread"
          onClick={() => onStartThread(entry)}
        >
          <GitBranchPlusIcon />
        </Button>
      </span>
    </div>
  );
}
