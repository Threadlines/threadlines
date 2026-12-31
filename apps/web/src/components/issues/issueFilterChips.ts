/**
 * The filters in force on the Issues page, as removable chips. Apart from
 * issues.logic.ts, which loads with the app.
 */
import {
  ISSUE_PROVIDER_LABELS,
  type IssueFilters,
  parseLabelList,
  toggleIssueLabel,
} from "./issues.logic";

export interface IssueFilterChip {
  readonly id: string;
  readonly label: string;
  readonly next: IssueFilters;
}

export function issueFilterChips(filters: IssueFilters): readonly IssueFilterChip[] {
  const chips: IssueFilterChip[] = [];
  if (filters.workspaceOnly) {
    chips.push({
      id: "workspaceOnly",
      label: "In workspace",
      next: { ...filters, workspaceOnly: false },
    });
  }
  if (filters.provider) {
    chips.push({
      id: "provider",
      label: ISSUE_PROVIDER_LABELS[filters.provider],
      next: { ...filters, provider: "" },
    });
  }
  if (filters.host.trim()) {
    chips.push({
      id: "host",
      label: `Host: ${filters.host.trim()}`,
      next: { ...filters, host: "" },
    });
  }
  if (filters.container.trim()) {
    chips.push({
      id: "container",
      label: `Repo: ${filters.container.trim()}`,
      next: { ...filters, container: "" },
    });
  }
  if (filters.author.trim()) {
    chips.push({
      id: "author",
      label: `Author: ${filters.author.trim()}`,
      next: { ...filters, author: "" },
    });
  }
  if (filters.assignee.trim()) {
    chips.push({
      id: "assignee",
      label: `Assignee: ${filters.assignee.trim()}`,
      next: { ...filters, assignee: "" },
    });
  }
  for (const label of parseLabelList(filters.labels)) {
    chips.push({
      id: `label:${label.toLowerCase()}`,
      label: `Label: ${label}`,
      next: { ...filters, labels: toggleIssueLabel(filters.labels, label) },
    });
  }
  return chips;
}
