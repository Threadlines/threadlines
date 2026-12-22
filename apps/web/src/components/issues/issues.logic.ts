import { EnvironmentId } from "@threadlines/contracts";
import type {
  IssueContainerSummary,
  IssueDetail,
  IssueHostStatus,
  IssueListEntry,
  IssueListError,
  IssueListResult,
  IssueProviderKind,
  IssueRef,
  IssueScope,
  IssueSort,
  IssueState,
  IssueStateReason,
} from "@threadlines/contracts";
import {
  canonicalSourceControlHost,
  giteaHostOpenLabel,
  resolveChangeRequestPresentationForKind,
} from "@threadlines/shared/sourceControl";
import { CheckCircle2Icon, CircleDotIcon, CircleSlashIcon } from "lucide-react";
import type { ElementType } from "react";

export type IssueEntry = IssueListEntry & {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
};

export type ScopedIssueContainer = IssueContainerSummary & {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
};

export type ScopedIssueHostStatus = IssueHostStatus & {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
};

export type ScopedIssueListError = IssueListError & {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
};

export interface IssueSelection {
  readonly environmentId: EnvironmentId;
  readonly provider: IssueProviderKind;
  readonly host: string;
  readonly container: string;
  readonly number: number;
  readonly account?: string;
}

export interface IssueFilters {
  readonly provider: IssueProviderKind | "";
  readonly host: string;
  readonly container: string;
  readonly labels: string;
  readonly assignee: string;
  readonly author: string;
  readonly workspaceOnly: boolean;
}

export const EMPTY_ISSUE_FILTERS: IssueFilters = {
  provider: "",
  host: "",
  container: "",
  labels: "",
  assignee: "",
  author: "",
  workspaceOnly: false,
};

export const DEFAULT_ISSUE_SCOPE: IssueScope = "maintained";
export const DEFAULT_ISSUE_STATE: IssueState = "open";
export const DEFAULT_ISSUE_SORT: IssueSort = "updated";

export interface IssuesSearch {
  readonly scope: IssueScope;
  readonly state: IssueState;
  readonly issue?: string;
  readonly q?: string;
  readonly provider?: IssueProviderKind;
  readonly host?: string;
  readonly container?: string;
  readonly labels?: string;
  readonly assignee?: string;
  readonly author?: string;
  readonly workspaceOnly?: boolean;
  readonly sort?: Exclude<IssueSort, "updated">;
}

function isProviderKind(value: unknown): value is IssueProviderKind {
  return (
    value === "github" ||
    value === "gitlab" ||
    value === "azure-devops" ||
    value === "bitbucket" ||
    value === "gitea" ||
    value === "jira"
  );
}

/**
 * Hosts whose label and assignee candidates are searched on the server (GitLab
 * projects past 100 members, Jira sites), so pickers send what the user types.
 */
export function issueCandidatesSearchOnServer(provider: IssueProviderKind): boolean {
  return provider === "gitlab" || provider === "jira";
}

/** Hosts where an issue holds at most one assignee. */
export function issueHasSingleAssignee(provider: IssueProviderKind): boolean {
  return provider === "azure-devops" || provider === "jira";
}

/** What an assignee picker submits: Jira needs the accountId, other hosts the login. */
export function issueAssigneeValue(person: {
  readonly login: string;
  readonly id?: string;
}): string {
  return person.id ?? person.login;
}

/** The host's name as a user reads it ("GitHub", "Codeberg", "Jira"), for "Open on …" labels. */
export function issueHostName(provider: IssueProviderKind, host?: string | null): string {
  if (provider === "jira") return "Jira";
  if (provider === "gitea") return giteaHostOpenLabel(host);
  if (provider === "unknown") return "the host";
  return resolveChangeRequestPresentationForKind(provider).providerName;
}

/** Formats an issue identifier for display (`ENG-123` for Jira, `#123` for others). */
export function formatIssueDisplayKey(issue: {
  readonly provider: IssueProviderKind;
  readonly container: string;
  readonly number: number;
  readonly displayKey?: string;
}): string {
  if (issue.displayKey && issue.displayKey.trim().length > 0) {
    return issue.displayKey.trim();
  }
  if (issue.provider === "jira") {
    return `${issue.container.trim().toUpperCase()}-${issue.number}`;
  }
  return `#${issue.number}`;
}

function searchText<Key extends string>(value: unknown, key: Key): Partial<Record<Key, string>> {
  if (typeof value !== "string") return {};
  const trimmed = value.trim();
  return trimmed.length === 0 ? {} : ({ [key]: trimmed } as Partial<Record<Key, string>>);
}

/**
 * Serializes an issue selection into a URL-safe string:
 * `environmentId:provider:number:encode(container)@encode(host)[!encode(account)]`
 * Read from the right so environment ids with colons parse unambiguously.
 */
export function formatIssueSelection(selection: IssueSelection): string {
  const host = canonicalSourceControlHost(selection.host) ?? selection.host.trim().toLowerCase();
  const encodedContainer = encodeURIComponent(selection.container);
  const encodedHost = encodeURIComponent(host);
  const tail = selection.account
    ? `${encodedContainer}@${encodedHost}!${encodeURIComponent(selection.account)}`
    : `${encodedContainer}@${encodedHost}`;
  return `${selection.environmentId}:${selection.provider}:${selection.number}:${tail}`;
}

export function parseIssueSelection(value: string): IssueSelection | null {
  const parts = value.split(":");
  if (parts.length < 4) return null;
  const tail = parts[parts.length - 1] ?? "";
  const numberPart = parts[parts.length - 2] ?? "";
  const providerPart = parts[parts.length - 3] ?? "";
  const environmentId = parts.slice(0, parts.length - 3).join(":");
  if (!environmentId || !isProviderKind(providerPart) || !/^\d+$/u.test(numberPart)) {
    return null;
  }
  const number = Number(numberPart);
  if (!Number.isSafeInteger(number) || number <= 0) return null;

  const atIndex = tail.indexOf("@");
  if (atIndex <= 0) return null;
  const rawContainer = tail.slice(0, atIndex);
  const hostAndAccount = tail.slice(atIndex + 1);
  const bangIndex = hostAndAccount.indexOf("!");
  const rawHost = bangIndex >= 0 ? hostAndAccount.slice(0, bangIndex) : hostAndAccount;
  const rawAccount = bangIndex >= 0 ? hostAndAccount.slice(bangIndex + 1) : "";

  try {
    const container = decodeURIComponent(rawContainer).trim();
    const host =
      canonicalSourceControlHost(decodeURIComponent(rawHost)) ??
      decodeURIComponent(rawHost).trim().toLowerCase();
    const account = rawAccount ? decodeURIComponent(rawAccount).trim() : "";
    if (!container || !host) return null;
    return {
      environmentId: EnvironmentId.make(environmentId),
      provider: providerPart,
      host,
      container,
      number,
      ...(account ? { account } : {}),
    };
  } catch {
    return null;
  }
}

export function parseIssuesSearch(search: Record<string, unknown>): IssuesSearch {
  const rawScope = search["scope"];
  const scope: IssueScope =
    rawScope === "authored" || rawScope === "assigned" ? rawScope : "maintained";
  const rawState = search["state"];
  const state: IssueState = rawState === "closed" ? "closed" : "open";
  const rawIssue = search["issue"];
  const parsedSelection = typeof rawIssue === "string" ? parseIssueSelection(rawIssue) : null;
  const rawProvider = search["provider"];
  const rawSort = search["sort"];
  const rawWorkspaceOnly = search["workspaceOnly"];
  const workspaceOnly =
    rawWorkspaceOnly === true || rawWorkspaceOnly === "true" || rawWorkspaceOnly === "1";

  return {
    scope,
    state,
    ...(parsedSelection ? { issue: formatIssueSelection(parsedSelection) } : {}),
    ...searchText(search["q"], "q"),
    ...(isProviderKind(rawProvider) ? { provider: rawProvider } : {}),
    ...searchText(search["host"], "host"),
    ...searchText(search["container"], "container"),
    ...searchText(search["labels"], "labels"),
    ...searchText(search["assignee"], "assignee"),
    ...searchText(search["author"], "author"),
    ...(workspaceOnly ? { workspaceOnly: true } : {}),
    ...(rawSort === "created" || rawSort === "oldest" ? { sort: rawSort } : {}),
  };
}

export function issueFiltersFromSearch(search: IssuesSearch): IssueFilters {
  return {
    provider: search.provider ?? "",
    host: search.host ?? "",
    container: search.container ?? "",
    labels: search.labels ?? "",
    assignee: search.assignee ?? "",
    author: search.author ?? "",
    workspaceOnly: search.workspaceOnly === true,
  };
}

export function issueFiltersToSearch(
  filters: IssueFilters,
  sort: IssueSort,
  query: string,
): Omit<IssuesSearch, "scope" | "state" | "issue"> {
  return {
    ...searchText(query, "q"),
    ...(filters.provider ? { provider: filters.provider } : {}),
    ...searchText(filters.host, "host"),
    ...searchText(filters.container, "container"),
    ...searchText(filters.labels, "labels"),
    ...searchText(filters.assignee, "assignee"),
    ...searchText(filters.author, "author"),
    ...(filters.workspaceOnly ? { workspaceOnly: true } : {}),
    ...(sort === "updated" ? {} : { sort }),
  };
}

export function parseLabelList(value: string): readonly string[] {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function toggleIssueLabel(value: string, label: string): string {
  const existing = parseLabelList(value);
  const lower = label.trim().toLowerCase();
  return existing.some((item) => item.toLowerCase() === lower)
    ? existing.filter((item) => item.toLowerCase() !== lower).join(", ")
    : [...existing, label.trim()].join(", ");
}

export function hasIssueLabel(value: string, label: string): boolean {
  const lower = label.trim().toLowerCase();
  return parseLabelList(value).some((item) => item.toLowerCase() === lower);
}

export function issueCanonicalKey(entry: {
  readonly provider: IssueProviderKind;
  readonly host: string;
  readonly container: string;
  readonly number: number;
}): string {
  const host = canonicalSourceControlHost(entry.host) ?? entry.host.trim().toLowerCase();
  return `${entry.provider}:${host}:${entry.container.trim().toLowerCase()}:${entry.number}`;
}

export function matchesIssueSelection(
  selection: IssueSelection,
  entry: {
    readonly provider: IssueProviderKind;
    readonly host: string;
    readonly container: string;
    readonly number: number;
    readonly account?: string;
  },
): boolean {
  if (selection.number !== entry.number || selection.provider !== entry.provider) {
    return false;
  }
  const selHost = canonicalSourceControlHost(selection.host) ?? selection.host.trim().toLowerCase();
  const entryHost = canonicalSourceControlHost(entry.host) ?? entry.host.trim().toLowerCase();
  if (selHost !== entryHost) return false;
  if (selection.container.trim().toLowerCase() !== entry.container.trim().toLowerCase()) {
    return false;
  }
  if (
    selection.account &&
    entry.account &&
    selection.account.trim().toLowerCase() !== entry.account.trim().toLowerCase()
  ) {
    return false;
  }
  return true;
}

export function issueRefFromSelection(selection: IssueSelection): IssueRef {
  return {
    provider: selection.provider,
    host: selection.host,
    container: selection.container,
    number: selection.number,
    ...(selection.account ? { account: selection.account } : {}),
  };
}

function parseMs(iso: string): number {
  const value = Date.parse(iso);
  return Number.isNaN(value) ? 0 : value;
}

export function compareIssueEntries(left: IssueEntry, right: IssueEntry, sort: IssueSort): number {
  const primary =
    sort === "oldest"
      ? parseMs(left.createdAt) - parseMs(right.createdAt)
      : sort === "created"
        ? parseMs(right.createdAt) - parseMs(left.createdAt)
        : parseMs(right.updatedAt) - parseMs(left.updatedAt);
  if (primary !== 0) return primary;
  const byUpdated = parseMs(right.updatedAt) - parseMs(left.updatedAt);
  if (byUpdated !== 0) return byUpdated;
  return (
    left.provider.localeCompare(right.provider) ||
    left.host.localeCompare(right.host) ||
    left.container.localeCompare(right.container) ||
    right.number - left.number
  );
}

/**
 * Merges multi-environment issue pages, deduplicating identical issues across
 * computers (preferring an environment that has the repository cloned locally).
 */
export function mergeIssueListResults(input: {
  readonly sort: IssueSort;
  readonly results: readonly {
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
    readonly pages: readonly IssueListResult[];
  }[];
}): {
  readonly entries: readonly IssueEntry[];
  readonly containers: readonly ScopedIssueContainer[];
  readonly hosts: readonly ScopedIssueHostStatus[];
  readonly errors: readonly ScopedIssueListError[];
} {
  const entriesByKey = new Map<string, IssueEntry>();
  const containersByKey = new Map<string, ScopedIssueContainer>();
  const hostsByKey = new Map<string, ScopedIssueHostStatus>();
  const errors: ScopedIssueListError[] = [];

  for (const env of input.results) {
    for (const page of env.pages) {
      for (const entry of page.entries) {
        const scoped: IssueEntry = {
          ...entry,
          environmentId: env.environmentId,
          environmentLabel: env.environmentLabel,
        };
        const key = issueCanonicalKey(scoped);
        const existing = entriesByKey.get(key);
        if (!existing || (!existing.inWorkspace && scoped.inWorkspace)) {
          entriesByKey.set(key, scoped);
        }
      }
      for (const container of page.containers) {
        const scoped: ScopedIssueContainer = {
          ...container,
          environmentId: env.environmentId,
          environmentLabel: env.environmentLabel,
        };
        const key = `${scoped.provider}:${scoped.host.toLowerCase()}:${(scoped.account ?? "").toLowerCase()}:${scoped.container.toLowerCase()}`;
        const existing = containersByKey.get(key);
        if (!existing || (!existing.inWorkspace && scoped.inWorkspace)) {
          containersByKey.set(key, scoped);
        }
      }
      for (const host of page.hosts) {
        const key = `${env.environmentId}:${host.provider}:${host.host.toLowerCase()}:${(host.account ?? "").toLowerCase()}`;
        hostsByKey.set(key, {
          ...host,
          environmentId: env.environmentId,
          environmentLabel: env.environmentLabel,
        });
      }
      for (const error of page.errors) {
        errors.push({
          ...error,
          environmentId: env.environmentId,
          environmentLabel: env.environmentLabel,
        });
      }
    }
  }

  return {
    entries: [...entriesByKey.values()].toSorted((a, b) => compareIssueEntries(a, b, input.sort)),
    containers: [...containersByKey.values()].toSorted(
      (a, b) =>
        Number(b.inWorkspace) - Number(a.inWorkspace) ||
        a.label.localeCompare(b.label) ||
        a.host.localeCompare(b.host),
    ),
    hosts: [...hostsByKey.values()],
    errors,
  };
}

export interface IssueBadgeTone {
  readonly Icon: ElementType<{ className?: string; "aria-hidden"?: boolean }>;
  readonly className: string;
  readonly label: string;
}

export function issueBadgeTone(
  state: IssueState,
  stateReason: IssueStateReason | null,
  hostState?: string,
): IssueBadgeTone {
  if (state === "closed") {
    if (stateReason === "not-planned") {
      return {
        Icon: CircleSlashIcon,
        className: "text-muted-foreground",
        label: hostState ?? "Closed as not planned",
      };
    }
    return {
      Icon: CheckCircle2Icon,
      className: "text-info-foreground",
      label: hostState ?? "Closed",
    };
  }
  return {
    Icon: CircleDotIcon,
    className: "text-success-foreground",
    label: hostState ?? "Open",
  };
}

export const ISSUE_SCOPE_LABELS: Readonly<Record<IssueScope, string>> = {
  maintained: "Maintained",
  authored: "Opened by me",
  assigned: "Assigned to me",
};

export const ISSUE_SORT_LABELS: Readonly<Record<IssueSort, string>> = {
  updated: "Recently updated",
  created: "Newest",
  oldest: "Oldest",
};

export const ISSUE_PROVIDER_LABELS: Readonly<Record<IssueProviderKind, string>> = {
  github: "GitHub",
  gitlab: "GitLab",
  "azure-devops": "Azure DevOps",
  bitbucket: "Bitbucket",
  gitea: "Gitea / Forgejo",
  jira: "Jira Cloud",
  unknown: "Unknown",
};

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

export function resolveIssueListSpan(entries: readonly IssueEntry[]): {
  readonly multipleContainers: boolean;
  readonly multipleHosts: boolean;
  readonly multipleEnvironments: boolean;
} {
  const containers = new Set<string>();
  const hosts = new Set<string>();
  const environments = new Set<EnvironmentId>();
  for (const entry of entries) {
    containers.add(
      `${entry.provider}:${entry.host.toLowerCase()}:${entry.container.toLowerCase()}`,
    );
    hosts.add(`${entry.provider}:${entry.host.toLowerCase()}`);
    environments.add(entry.environmentId);
  }
  return {
    multipleContainers: containers.size > 1,
    multipleHosts: hosts.size > 1,
    multipleEnvironments: environments.size > 1,
  };
}

type IssueHandoffSource = Pick<
  IssueDetail,
  | "provider"
  | "container"
  | "number"
  | "displayKey"
  | "title"
  | "url"
  | "body"
  | "labels"
  | "comments"
>;

/** What a new thread started from an issue opens with, and which of it other people wrote. */
export function issueThreadStart(issue: IssueHandoffSource): {
  readonly initialPrompt: string;
  readonly initialPromptPastes: ReadonlyArray<string>;
} {
  return {
    initialPrompt: buildIssueThreadHandoff(issue),
    initialPromptPastes: [issue.title, issueContextLines(issue).join("\n")],
  };
}

/** The issue as its host tells it: none of this is the user's request. */
function issueContextLines(issue: IssueHandoffSource): string[] {
  const lines = [`URL: ${issue.url}`];
  if (issue.labels.length > 0) {
    lines.push(`Labels: ${issue.labels.map((label) => label.name).join(", ")}`);
  }
  if (issue.body.trim().length > 0) {
    lines.push("", "Description:", issue.body.trim());
  }
  const recentComments = issue.comments.slice(-5);
  if (recentComments.length > 0) {
    lines.push("", "Recent comments:");
    for (const comment of recentComments) {
      const who = comment.author?.login ?? "unknown";
      lines.push(`- ${who}: ${comment.body.trim()}`);
    }
  }
  return lines;
}

/**
 * Builds the initial prompt handed to a new coding thread started from an issue,
 * including title, URL, labels, description, and recent discussion context.
 */
export function buildIssueThreadHandoff(issue: IssueHandoffSource): string {
  const keyLabel = formatIssueDisplayKey(issue);
  const closingKeyword =
    issue.provider === "azure-devops"
      ? `AB#${issue.number}`
      : issue.provider === "jira"
        ? keyLabel
        : `Fixes #${issue.number}`;
  return [
    `Work on issue ${keyLabel} in ${issue.container}: ${issue.title}`,
    ...issueContextLines(issue),
    "",
    `Investigate the codebase, propose or implement the fix, and reference ${closingKeyword} in the commit or PR.`,
  ].join("\n");
}
