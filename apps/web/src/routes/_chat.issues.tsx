import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useMemo } from "react";

import { IssuesView } from "../components/issues/IssuesView";
import {
  DEFAULT_ISSUE_SORT,
  formatIssueSelection,
  issueFiltersFromSearch,
  issueFiltersToSearch,
  parseIssueSelection,
  parseIssuesSearch,
} from "../components/issues/issues.logic";

function IssuesRoute() {
  const search = Route.useSearch();
  const { scope, state, issue } = search;
  const navigate = useNavigate();
  const selection = issue ? parseIssueSelection(issue) : null;
  const filters = useMemo(() => issueFiltersFromSearch(search), [search]);
  const sort = search.sort ?? DEFAULT_ISSUE_SORT;
  const query = search.q ?? "";
  const narrowing = issueFiltersToSearch(filters, sort, query);

  return (
    <IssuesView
      scope={scope}
      state={state}
      selection={selection}
      query={query}
      filters={filters}
      sort={sort}
      onScopeChange={(nextScope) => {
        void navigate({
          to: "/issues",
          search: { scope: nextScope, state, ...narrowing },
          replace: true,
        });
      }}
      onStateChange={(nextState) => {
        void navigate({
          to: "/issues",
          search: { scope, state: nextState, ...narrowing },
          replace: true,
        });
      }}
      onSelectionChange={(nextSelection) => {
        void navigate({
          to: "/issues",
          search: {
            scope,
            state,
            ...narrowing,
            ...(nextSelection ? { issue: formatIssueSelection(nextSelection) } : {}),
          },
          replace: selection !== null || nextSelection === null,
        });
      }}
      onQueryChange={(nextQuery) => {
        void navigate({
          to: "/issues",
          search: {
            scope,
            state,
            ...(issue ? { issue } : {}),
            ...issueFiltersToSearch(filters, sort, nextQuery),
          },
          replace: true,
        });
      }}
      onFiltersChange={(nextFilters) => {
        void navigate({
          to: "/issues",
          search: {
            scope,
            state,
            ...(issue ? { issue } : {}),
            ...issueFiltersToSearch(nextFilters, sort, query),
          },
          replace: true,
        });
      }}
      onSortChange={(nextSort) => {
        void navigate({
          to: "/issues",
          search: {
            scope,
            state,
            ...(issue ? { issue } : {}),
            ...issueFiltersToSearch(filters, nextSort, query),
          },
          replace: true,
        });
      }}
    />
  );
}

export const Route = createFileRoute("/_chat/issues")({
  validateSearch: (search: Record<string, unknown>) => parseIssuesSearch(search),
  component: IssuesRoute,
});
