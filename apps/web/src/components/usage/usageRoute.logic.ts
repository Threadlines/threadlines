/** The Usage page's address: `/usage` with the open tab in the search. */
export type UsageTab = "overview" | "limits" | "activity" | "models" | "projects" | "computers";

export const USAGE_TABS: readonly { readonly tab: UsageTab; readonly label: string }[] = [
  { tab: "overview", label: "Overview" },
  { tab: "limits", label: "Limits" },
  { tab: "activity", label: "Activity" },
  { tab: "models", label: "Models" },
  { tab: "projects", label: "Projects" },
  { tab: "computers", label: "Computers" },
];

export interface UsageSearch {
  /** Absent for the Overview, and for a name that isn't a tab. */
  readonly tab?: Exclude<UsageTab, "overview">;
}

export function parseUsageSearch(search: Record<string, unknown>): UsageSearch {
  const tab = USAGE_TABS.find((entry) => entry.tab === search.tab)?.tab;
  return tab === undefined || tab === "overview" ? {} : { tab };
}
