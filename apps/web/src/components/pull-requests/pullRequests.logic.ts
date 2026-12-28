import { EnvironmentId, ProjectId } from "@threadlines/contracts";
import type {
  PullRequestObservation,
  PullRequestActivity,
  PullRequestActor,
  PullRequestCheck,
  PullRequestDetail,
  PullRequestDiffSide,
  OrchestrationThreadLinkedPullRequest,
  PullRequestListEntry,
  PullRequestListProjectError,
  PullRequestListResult,
  PullRequestListState,
  PullRequestLookupEntry,
  PullRequestProjectReleaseTrack,
  PullRequestReleaseChannel,
  PullRequestLookupItem,
  PullRequestMergeMethod,
  PullRequestReaction,
  PullRequestReactionContent,
  PullRequestReviewDecision,
  PullRequestReviewPosition,
  PullRequestReviewState,
  PullRequestState,
  PullRequestUpdateMethod,
  PullRequestWriteAccess,
  SourceControlProviderKind,
  VcsStatusResult,
} from "@threadlines/contracts";
import {
  canonicalHostFromUrl,
  canonicalSourceControlHost,
  changeRequestRepositoryName,
  defaultSourceControlHost,
  parseAzureDevOpsPullRequestUrlRepository,
  parseChangeRequestUrl,
  repositoryHostOf,
  toChangeRequestProviderKind,
} from "@threadlines/shared/sourceControl";
import { pullRequestRequiresBranchUpdate } from "@threadlines/shared/pullRequestAutoMerge";
import { quotePullRequestBody } from "@threadlines/shared/pullRequestAutoFix";
import {
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  GitPullRequestIcon,
} from "lucide-react";
import { MergeQueueIcon } from "../Icons";
import type { ElementType } from "react";

import { keyedMemo } from "../../lib/derivationMemo";
import { compareNames } from "../../lib/nameSort";
import type { Project, SidebarThreadSummary } from "../../types";
import type { PullRequestRecordLookup } from "../../environments/pullRequests/pullRequestRecordsStore";

/**
 * A listing row plus the environment it came from. The wire type leaves the
 * environment implicit because one call only ever covers one server, and the
 * page merges several.
 */
export type PullRequestEntry = PullRequestListEntry & {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
};

/**
 * A project's release tags, scoped to the environment that read them: two
 * computers can hold the same project id, and their checkouts can disagree.
 */
export type PullRequestReleaseTrack = PullRequestProjectReleaseTrack & {
  readonly environmentId: EnvironmentId;
};

/** A project the host refused to list, scoped the same way as an entry. */
export type PullRequestProjectFailure = PullRequestListProjectError & {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
};

/** The reasons a row is put in front of the user, in priority order. */
export type PullRequestNeedsYouReason =
  | "Review required"
  | "Changes requested"
  | "Conflicts"
  | "Checks failing"
  | "Queue failed"
  | "Missing checks"
  | "Update branch"
  | "Approved";

export type PullRequestGroupId = PullRequestInvolvement | "all";

/**
 * Where an open row stands with the viewer, from what they can act on down to
 * what they can only watch. `yours` and `incoming` are on repositories the
 * viewer can merge; `contributions` and `elsewhere` are the same two split on
 * repositories they cannot.
 */
export type PullRequestInvolvement =
  | "needs-you"
  | "yours"
  | "incoming"
  | "contributions"
  | "elsewhere";

export const PULL_REQUEST_INVOLVEMENTS: readonly PullRequestInvolvement[] = [
  "needs-you",
  "yours",
  "incoming",
  "contributions",
  "elsewhere",
];

function isPullRequestInvolvement(value: unknown): value is PullRequestInvolvement {
  return (
    typeof value === "string" && (PULL_REQUEST_INVOLVEMENTS as readonly string[]).includes(value)
  );
}

export interface PullRequestGroup {
  readonly id: PullRequestGroupId;
  /** Null when the list is one flat group, where a heading would say nothing. */
  readonly label: string | null;
  readonly entries: readonly PullRequestEntry[];
}

/** Which pull request the page has open beside the list. */
export interface PullRequestSelection {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  /**
   * Canonical host (`github.com`, `github.acme.internal`, etc.) when present,
   * so identically named repositories on different hosts stay distinct.
   */
  readonly host?: string | null;
  /**
   * The repository the number belongs to: one project reads more than one
   * remote, and #214 is a different pull request on each. Null only for a link
   * written before the param carried it.
   */
  readonly repository: string | null;
  readonly number: number;
}

/** Whether the list keeps drafts, only drafts, or none of them. */
export type PullRequestDraftFilter = "any" | "only" | "hide";
/** `none` is a row no reviewer has answered on yet, which the host omits. */
export type PullRequestReviewFilter = "any" | "none" | PullRequestReviewDecision;
export type PullRequestChecksFilter = "any" | "passing" | "failing" | "running";
/** The same groups the open list heads, as a narrowing of its own. */
export type PullRequestInvolvementFilter = "all" | PullRequestInvolvement;
export type PullRequestSort =
  | "readiness"
  | "updated"
  | "newest"
  | "oldest"
  | "largest"
  | "smallest";

/**
 * What the Filters menu holds. The two text fields keep the user's own
 * spelling rather than a parsed list, so the URL, the field and the chips all
 * agree and typing a comma is never undone underneath the cursor.
 */
export interface PullRequestFilters {
  readonly involvement: PullRequestInvolvementFilter;
  readonly author: string;
  /** Comma separated; a row must carry every one of them. */
  readonly labels: string;
  readonly draft: PullRequestDraftFilter;
  readonly review: PullRequestReviewFilter;
  readonly checks: PullRequestChecksFilter;
  /** One project, spelled {@link pullRequestProjectKey}; empty for all of them. */
  readonly project: string;
  /**
   * One release bucket on the Merged tab. Only read while the release summary
   * offers that bucket, since that is the only control that sets or clears it.
   */
  readonly release?: PullRequestReleaseChannel;
}

export const EMPTY_PULL_REQUEST_FILTERS: PullRequestFilters = {
  involvement: "all",
  author: "",
  labels: "",
  draft: "any",
  review: "any",
  checks: "any",
  project: "",
};

export const DEFAULT_PULL_REQUEST_SORT: PullRequestSort = "updated";

export interface PullRequestsSearch {
  readonly state: PullRequestListState;
  /**
   * `<environmentId>:<projectId>:<number>:<repository>`, absent when the list
   * is alone; see {@link formatPullRequestSelection}.
   */
  readonly pr?: string;
  readonly author?: string;
  readonly labels?: string;
  readonly project?: string;
  /** Absent while the filter is off, so a plain link stays plain. */
  readonly involvement?: Exclude<PullRequestInvolvementFilter, "all">;
  readonly draft?: Exclude<PullRequestDraftFilter, "any">;
  readonly review?: Exclude<PullRequestReviewFilter, "any">;
  readonly checks?: Exclude<PullRequestChecksFilter, "any">;
  readonly release?: PullRequestReleaseChannel;
  readonly sort?: Exclude<PullRequestSort, "updated">;
}

/**
 * The route's params. Anything unrecognised falls back to the resting value
 * rather than being rendered as a filter nobody asked for: a hand-edited link
 * lands on the Open tab with the full list.
 */
export function parsePullRequestsSearch(search: Record<string, unknown>): PullRequestsSearch {
  const state = search["state"];
  const pr = search["pr"];
  const selection = typeof pr === "string" ? parsePullRequestSelection(pr) : null;
  const involvement = search["involvement"];
  const draft = search["draft"];
  const review = search["review"];
  const checks = search["checks"];
  const release = search["release"];
  const sort = parseSort(search["sort"]);
  return {
    state: state === "merged" || state === "closed" ? state : "open",
    ...(selection ? { pr: formatPullRequestSelection(selection) } : {}),
    ...searchText(search["author"], "author"),
    ...searchText(search["labels"], "labels"),
    ...searchText(search["project"], "project"),
    ...(isPullRequestInvolvement(involvement) ? { involvement } : {}),
    ...(draft === "only" || draft === "hide" ? { draft } : {}),
    ...(review === "approved" ||
    review === "changes-requested" ||
    review === "review-required" ||
    review === "none"
      ? { review }
      : {}),
    ...(checks === "passing" || checks === "failing" || checks === "running" ? { checks } : {}),
    ...(release === "unreleased" || release === "prerelease" || release === "stable"
      ? { release }
      : {}),
    ...(sort === null ? {} : { sort }),
  };
}

/**
 * The sort a link asks for. The first spelling of this page offered `created`
 * and `size`, which are now the first of a pair each, so an old link lands on
 * the sort it used to mean rather than on the default.
 */
function parseSort(value: unknown): Exclude<PullRequestSort, "updated"> | null {
  if (value === "created") return "newest";
  if (value === "size") return "largest";
  return value === "readiness" ||
    value === "newest" ||
    value === "oldest" ||
    value === "largest" ||
    value === "smallest"
    ? value
    : null;
}

/** One text param, dropped when it is missing or says nothing. */
function searchText<Key extends string>(value: unknown, key: Key): Partial<Record<Key, string>> {
  if (typeof value !== "string") {
    return {};
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? {} : ({ [key]: trimmed } as Partial<Record<Key, string>>);
}

export function pullRequestFiltersFromSearch(search: PullRequestsSearch): PullRequestFilters {
  return {
    involvement: search.involvement ?? "all",
    author: search.author ?? "",
    labels: search.labels ?? "",
    draft: search.draft ?? "any",
    review: search.review ?? "any",
    checks: search.checks ?? "any",
    project: search.project ?? "",
    ...(search.release === undefined ? {} : { release: search.release }),
  };
}

/** The params a set of filters and a sort write back, resting values omitted. */
export function pullRequestFiltersToSearch(
  filters: PullRequestFilters,
  sort: PullRequestSort,
): Omit<PullRequestsSearch, "state" | "pr"> {
  return {
    ...searchText(filters.author, "author"),
    ...searchText(filters.labels, "labels"),
    ...searchText(filters.project, "project"),
    ...(filters.involvement === "all" ? {} : { involvement: filters.involvement }),
    ...(filters.draft === "any" ? {} : { draft: filters.draft }),
    ...(filters.review === "any" ? {} : { review: filters.review }),
    ...(filters.checks === "any" ? {} : { checks: filters.checks }),
    ...(filters.release === undefined ? {} : { release: filters.release }),
    ...(sort === "updated" ? {} : { sort }),
  };
}

/** The filters with no release bucket chosen. */
export function withoutPullRequestReleaseFilter(filters: PullRequestFilters): PullRequestFilters {
  if (filters.release === undefined) return filters;
  const { release: _release, ...rest } = filters;
  return rest;
}

/**
 * The filters a tab carries over. A release bucket only means something on the
 * Merged tab, so it stays behind rather than waiting in the URL to come back.
 */
export function pullRequestFiltersForState(
  filters: PullRequestFilters,
  state: PullRequestListState,
): PullRequestFilters {
  return state === "merged" ? filters : withoutPullRequestReleaseFilter(filters);
}

/**
 * The filters a change in the Filters menu or the chips leaves in force. A
 * release bucket belongs to the one project whose summary set it, so choosing
 * another project, or all of them, lets it go.
 */
export function reconcilePullRequestFilters(
  previous: PullRequestFilters,
  next: PullRequestFilters,
): PullRequestFilters {
  return next.project.trim() === previous.project.trim()
    ? next
    : withoutPullRequestReleaseFilter(next);
}

/** A whole positive number and nothing else, which is what a segment must be. */
const DIGITS = /^\d+$/;

/**
 * `environment:project:number:repository[@host]`, the repository last and
 * percent-encoded so `/` and `:` cannot be read as separators, followed by an
 * optional `@<host>` suffix (`encodeURIComponent` encodes `@` inside names).
 * A link written before the param carried a repository ends in its number
 * instead, which is how {@link parsePullRequestSelection} tells them apart.
 */
export function formatPullRequestSelection(selection: PullRequestSelection): string {
  const base = `${selection.environmentId}:${selection.projectId}:${selection.number}`;
  if (selection.repository === null) {
    return base;
  }
  const encodedRepo = encodeURIComponent(selection.repository);
  const host = canonicalSourceControlHost(selection.host);
  return host === null
    ? `${base}:${encodedRepo}`
    : `${base}:${encodedRepo}@${encodeURIComponent(host)}`;
}

/**
 * Read from the right, so an environment id carrying a colon of its own still
 * parses, and the three-part form old links carry is still read (with no
 * repository, which the page then falls back to the project's remote for). A
 * value that does not resolve to a positive number is dropped rather than
 * rendered as a broken selection.
 */
export function parsePullRequestSelection(value: string): PullRequestSelection | null {
  const parts = value.split(":");
  const last = parts[parts.length - 1] ?? "";
  // The last segment is the number in the old form and the repository (with
  // optional `@host`) in the new one; only a number is ever all digits.
  const carriesRepository = !DIGITS.test(last);
  const parsedTarget = carriesRepository ? decodeRepositoryTargetSegment(last) : null;
  if (carriesRepository && parsedTarget === null) {
    return null;
  }
  const numberIndex = parts.length - (carriesRepository ? 2 : 1);
  if (numberIndex < 2) {
    return null;
  }
  const numberPart = parts[numberIndex] ?? "";
  const projectId = parts[numberIndex - 1] ?? "";
  const environmentId = parts.slice(0, numberIndex - 1).join(":");
  const number = Number(numberPart);
  if (environmentId.length === 0 || projectId.length === 0 || !DIGITS.test(numberPart)) {
    return null;
  }
  if (!Number.isSafeInteger(number) || number <= 0) {
    return null;
  }
  return {
    environmentId: EnvironmentId.make(environmentId),
    projectId: ProjectId.make(projectId),
    ...(parsedTarget?.host ? { host: parsedTarget.host } : {}),
    repository: parsedTarget?.repository ?? null,
    number,
  };
}

/** The repository (and optional host) the param spells, or null when unreadable. */
function decodeRepositoryTargetSegment(
  value: string,
): { readonly repository: string; readonly host: string | null } | null {
  if (value.length === 0) {
    return null;
  }
  const segments = value.split("@");
  if (segments.length > 2) {
    return null;
  }
  const repoSegment = segments[0] ?? "";
  const hostSegment = segments[1];
  const repository = decodeSegment(repoSegment);
  if (repository === null) {
    return null;
  }
  if (hostSegment === undefined) {
    return { repository, host: null };
  }
  const rawHost = decodeSegment(hostSegment);
  const host = canonicalSourceControlHost(rawHost);
  if (host === null) {
    return null;
  }
  return { repository, host };
}

function decodeSegment(value: string): string | null {
  if (value.length === 0) {
    return null;
  }
  try {
    const decoded = decodeURIComponent(value);
    return decoded.length === 0 ? null : decoded;
  } catch {
    return null;
  }
}

/**
 * Whether a row is the one the route names. The host, repository and number say
 * which pull request; the environment in the link only says which computer
 * reads it, and the row keeps matching after another one takes that seat. A
 * link written before the param carried a repository names none, and then the
 * project and the number are all there is to go on.
 */
export function matchesPullRequestSelection(
  selection: PullRequestSelection,
  entry: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly provider?: SourceControlProviderKind;
    readonly host?: string | null;
    readonly url?: string | null;
    readonly repository: string;
    readonly number: number;
  },
): boolean {
  if (selection.number !== entry.number) {
    return false;
  }
  if (selection.repository === null) {
    return (
      selection.environmentId === entry.environmentId && selection.projectId === entry.projectId
    );
  }
  const entryRepository =
    entry.provider === "azure-devops" && !entry.repository.includes("/") && entry.url
      ? (parseAzureDevOpsPullRequestUrlRepository(entry.url) ?? entry.repository)
      : entry.repository;
  if (entry.provider === "azure-devops" && !selection.repository.includes("/")) {
    if (
      selection.environmentId !== entry.environmentId ||
      selection.projectId !== entry.projectId
    ) {
      return false;
    }
    const bareSelection = repositoryKey(selection.repository);
    const matchesBare =
      repositoryKey(entry.repository) === bareSelection ||
      repositoryKey(entryRepository).endsWith(`/${bareSelection}`);
    if (!matchesBare) {
      return false;
    }
  } else if (repositoryKey(selection.repository) !== repositoryKey(entryRepository)) {
    return false;
  }
  const selectionHost = canonicalSourceControlHost(selection.host);
  if (selectionHost !== null) {
    const entryHost =
      canonicalSourceControlHost(entry.host) ??
      canonicalHostFromUrl(entry.url) ??
      (entry.provider ? defaultSourceControlHost(entry.provider) : null);
    if (entryHost !== null && entryHost !== selectionHost) {
      return false;
    }
  }
  return true;
}

/** Canonical host for a listed pull request (explicit host, URL host, or provider default). */
export function pullRequestEntryHost(
  entry: Pick<PullRequestListEntry, "provider"> & {
    readonly host?: string | null;
    readonly url?: string | null;
  },
): string {
  return (
    canonicalSourceControlHost(entry.host) ??
    canonicalHostFromUrl(entry.url) ??
    defaultSourceControlHost(entry.provider) ??
    entry.provider
  );
}

/**
 * Canonical repository name for a listed pull request. Older servers sent bare
 * Azure DevOps repository names (`tools`) instead of `org/project/tools`;
 * recover the qualified path from the PR URL so two repos sharing a name never collide.
 */
export function pullRequestEntryRepository(
  entry: Pick<PullRequestListEntry, "provider" | "repository"> & {
    readonly url?: string | null;
  },
): string {
  if (entry.provider === "azure-devops" && !entry.repository.includes("/") && entry.url) {
    return parseAzureDevOpsPullRequestUrlRepository(entry.url) ?? entry.repository;
  }
  return entry.repository;
}

/**
 * Identifies one pull request whichever environment or checkout listed it. The
 * project is deliberately left out: a checkout and its worktrees are separate
 * projects on one remote, and the pull request is the same one from any of
 * them. So is the environment: two computers pointed at one remote read the
 * same pull request, and {@link mergePullRequestListResults} keeps one row.
 */
export function pullRequestEntryKey(entry: PullRequestEntry): string {
  return `${pullRequestRepositoryScope(entry)}:${entry.number}`;
}

/** Repository names are case-insensitive on every host here, so comparisons are too. */
function repositoryKey(repository: string): string {
  return repository.toLowerCase();
}

/** One repository on one host: `owner/name` means something else on another host. */
function repositoryScopeKey(
  provider: SourceControlProviderKind,
  host: string,
  repository: string,
): string {
  return `${provider}:${host.toLowerCase()}:${repositoryKey(repository)}`;
}

/**
 * The repository name the server lists this project under, or null when its
 * remote is not one we can read pull requests from.
 */
export function projectRepository(project: Project): string | null {
  return changeRequestRepositoryName(project.repositoryIdentity);
}

/** The host a project's remote sits on, or null when it has none we can read. */
export function projectProviderKind(project: Project): SourceControlProviderKind | null {
  return toChangeRequestProviderKind(project.repositoryIdentity?.provider);
}

/** Canonical hostname for a project's PR remote, or null when it has none we can read. */
export const projectRepositoryHost = keyedMemo((project: Project): string | null => {
  const provider = projectProviderKind(project);
  if (provider === null) {
    return null;
  }
  return repositoryHostOf(project.repositoryIdentity) ?? defaultSourceControlHost(provider);
});

/** The project's remote as {@link repositoryScopeKey} spells it, or null when it has none we can read. */
export function projectRepositoryScope(project: Project): string | null {
  const provider = projectProviderKind(project);
  const repository = projectRepository(project);
  const host = projectRepositoryHost(project);
  return provider === null || repository === null || host === null
    ? null
    : repositoryScopeKey(provider, host, repository);
}

/** The repository a listed pull request is on, spelled the way a project's is. */
export function pullRequestRepositoryScope(
  entry: Pick<PullRequestEntry, "provider" | "repository"> & {
    readonly host?: string | null;
    readonly url?: string | null;
  },
): string {
  return repositoryScopeKey(
    entry.provider,
    pullRequestEntryHost(entry),
    pullRequestEntryRepository(entry),
  );
}

/**
 * The listed pull requests on these projects' repositories.
 *
 * Scoped by repository and host, not by the project a row names. One pull
 * request listed by two checkouts is kept as a single row naming one of them,
 * and an authored row borrows the project its host tool ran in while sitting
 * on a repository no project here points at, so the project a row names says
 * nothing reliable about where it belongs.
 */
export function pullRequestsOnProjectRepositories(
  entries: readonly PullRequestEntry[],
  projects: readonly Project[],
): readonly PullRequestEntry[] {
  const scopes = new Set(
    projects.flatMap((project) => {
      const scope = projectRepositoryScope(project);
      return scope === null ? [] : [scope];
    }),
  );
  if (scopes.size === 0) {
    return [];
  }
  return entries.filter(
    (entry) => entry.origin !== "authored" && scopes.has(pullRequestRepositoryScope(entry)),
  );
}

function updatedAtMs(value: string): number {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function byUpdatedAtDesc(left: { updatedAt: string }, right: { updatedAt: string }): number {
  return updatedAtMs(right.updatedAt) - updatedAtMs(left.updatedAt);
}

function threadActivityMs(thread: SidebarThreadSummary): number {
  return updatedAtMs(thread.updatedAt ?? thread.createdAt);
}

/**
 * One listing per environment, merged into the page's row list.
 *
 * Two environments pointed at one remote both list the same pull request, and
 * the page keeps one row for it. The first listing to carry it keeps the seat,
 * and the results arrive with this device first, so a pull request is read
 * and acted on from here whenever here can. The one exception is a row this
 * device only found by searching the viewer's own work: a listing whose
 * project actually holds the repository can check the branch out and knows
 * the threads working it, so that row takes over.
 *
 * The state filter is defensive: a host can answer a "closed" listing with a
 * merged row, and a row under the wrong tab reads as a bug in the page.
 */
export function mergePullRequestListResults(input: {
  readonly state: PullRequestListState;
  readonly results: readonly {
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
    readonly data: PullRequestListResult | undefined;
  }[];
}): {
  readonly entries: readonly PullRequestEntry[];
  readonly failures: readonly PullRequestProjectFailure[];
  readonly viewer: string | null;
  /** One per project, keyed the way {@link pullRequestProjectKey} spells it. */
  readonly releaseTracks: readonly PullRequestReleaseTrack[];
} {
  const entries = new Map<string, PullRequestEntry>();
  const failures: PullRequestProjectFailure[] = [];
  const releaseTracks = new Map<string, PullRequestReleaseTrack>();
  let viewer: string | null = null;

  for (const result of input.results) {
    if (!result.data) continue;
    viewer ??= result.data.viewer;
    for (const entry of result.data.entries) {
      if (entry.state !== input.state) continue;
      const scoped = {
        ...entry,
        environmentId: result.environmentId,
        environmentLabel: result.environmentLabel,
      };
      const key = pullRequestEntryKey(scoped);
      const seated = entries.get(key);
      if (seated === undefined || (seated.origin === "authored" && entry.origin !== "authored")) {
        entries.set(key, scoped);
      } else if (
        seated.origin !== "authored" &&
        entry.origin !== "authored" &&
        seated.release === undefined &&
        entry.release !== undefined
      ) {
        // Keep the first environment's seat so local checkouts stay primary,
        // while adopting release placement from another environment that had
        // semver tags for the same repository.
        entries.set(key, {
          ...seated,
          release: entry.release,
          ...(seated.mergeCommitSha === undefined && entry.mergeCommitSha !== undefined
            ? { mergeCommitSha: entry.mergeCommitSha }
            : {}),
        });
      }
    }
    for (const track of result.data.projectReleases ?? []) {
      const scoped = { ...track, environmentId: result.environmentId };
      const key = pullRequestProjectKey(scoped);
      if (!releaseTracks.has(key)) releaseTracks.set(key, scoped);
    }
    for (const failure of result.data.errors) {
      failures.push({
        ...failure,
        environmentId: result.environmentId,
        environmentLabel: result.environmentLabel,
      });
    }
  }

  return {
    entries: [...entries.values()],
    failures,
    viewer,
    releaseTracks: [...releaseTracks.values()],
  };
}

/**
 * The threads working each pull request, keyed by {@link pullRequestEntryKey}.
 *
 * A thread counts when its project points at the pull request's repository and
 * it is checked out on the head branch. Matching by repository rather than
 * project lets a thread in a worktree project claim the row its sibling
 * checkout produced, and a thread on another computer claim the row this one
 * listed: the row stands for the pull request, not for the listing that found
 * it. Archived threads are past work, so they never claim a row.
 *
 * An authored row is on a repository no project here points at, and the project
 * it names is only the checkout its host tool runs in, so no thread is working
 * it and none is offered.
 */
export function linkThreadsToPullRequests(
  entries: readonly PullRequestEntry[],
  threads: readonly SidebarThreadSummary[],
  projects: readonly Project[],
): ReadonlyMap<string, readonly SidebarThreadSummary[]> {
  const linked = new Map<string, SidebarThreadSummary[]>();
  if (entries.length === 0) {
    return linked;
  }

  const repositoryByProject = new Map<string, string>();
  for (const project of projects) {
    const scope = projectRepositoryScope(project);
    if (scope !== null) {
      repositoryByProject.set(`${project.environmentId}:${project.id}`, scope);
    }
  }
  const candidates = threads.flatMap((thread) => {
    if (thread.archivedAt !== null || thread.branch === null) {
      return [];
    }
    const repository = repositoryByProject.get(`${thread.environmentId}:${thread.projectId}`);
    return repository === undefined ? [] : [{ thread, repository }];
  });
  for (const entry of entries) {
    if (entry.origin === "authored") continue;
    const entryRepository = pullRequestRepositoryScope(entry);
    const matches = candidates.flatMap((candidate) =>
      candidate.repository === entryRepository && candidate.thread.branch === entry.headBranch
        ? [candidate.thread]
        : [],
    );
    if (matches.length === 0) continue;
    linked.set(
      pullRequestEntryKey(entry),
      matches.toSorted((left, right) => threadActivityMs(right) - threadActivityMs(left)),
    );
  }

  return linked;
}

/** How one pull request state reads: its glyph, its colour, and its word. */
export interface PullRequestBadgeTone {
  /** Takes the class and `aria-hidden` every surface hands it; a Lucide glyph or one of ours. */
  readonly Icon: ElementType<{ className?: string; "aria-hidden"?: boolean }>;
  readonly className: string;
  readonly label: string;
}

/**
 * The one table for open, draft, merged and closed. The list row, the detail
 * header and the sidebar thread badge all read from it, so a state that is
 * violet in one place is never emerald in another.
 */
export function pullRequestBadgeTone(
  state: PullRequestState,
  isDraft: boolean,
  /**
   * Armed to land on its own, or already in the base's merge queue. Only an
   * open, non-draft row can be, so the settled and draft glyphs win over it.
   */
  autoMergeEnabled = false,
): PullRequestBadgeTone {
  if (state === "merged") {
    return {
      Icon: GitMergeIcon,
      className: "text-violet-600 dark:text-violet-300/90",
      label: "Merged",
    };
  }
  if (state === "closed") {
    return {
      Icon: GitPullRequestClosedIcon,
      className: "text-zinc-500 dark:text-zinc-400/80",
      label: "Closed",
    };
  }
  if (isDraft) {
    return { Icon: GitPullRequestDraftIcon, className: "text-muted-foreground/60", label: "Draft" };
  }
  if (autoMergeEnabled) {
    // The amber of a check still running: the host is on its way to landing it.
    return {
      Icon: MergeQueueIcon,
      className: "text-amber-600/90 dark:text-amber-400/80",
      label: "Auto-merge",
    };
  }
  return {
    Icon: GitPullRequestIcon,
    className: "text-emerald-600 dark:text-emerald-300/90",
    label: "Open",
  };
}

/** The pull request a thread is working on, as its badge and its tab need it. */
export interface ThreadPullRequest {
  readonly number: number;
  readonly state: PullRequestState;
  readonly isDraft: boolean;
  readonly title: string;
  readonly url: string;
  /** Canonical host (`github.com`, `github.acme.internal`, etc.) when known. */
  readonly host?: string | null;
  /** The repository name, or null when the project sits on a host we cannot
   *  read. The detail surface needs it; the badge does not. */
  readonly repository: string | null;
  /** When it merged or closed; null while open, or where the source did not say. */
  readonly settledAt: string | null;
  /** Armed to merge on its own once its requirements pass; false where the source did not say. */
  readonly autoMergeEnabled: boolean;
  /** The branch it merges from; null where the source did not say. */
  readonly headBranch: string | null;
  /** Lines added and removed; null where the source does not count them. */
  readonly diffStat: { readonly additions: number; readonly deletions: number } | null;
  /**
   * When the read behind it began, on its computer's clock (milliseconds);
   * null where the source does not say, as a checkout's status read does not.
   * Weighed against the computer's shared record in {@link withPullRequestRecord}.
   */
  readonly observedAt: number | null;
}

/**
 * A pull request as the newest read of it says: the computer's shared record
 * of it (environments/pullRequests/pullRequestRecords.ts) where that is at
 * least as new as what this surface read itself. Every surface showing a pull
 * request goes through here, which is what keeps them agreeing.
 */
export function withPullRequestRecord(
  pullRequest: ThreadPullRequest,
  record: PullRequestObservation | undefined,
): ThreadPullRequest {
  if (record === undefined || record.number !== pullRequest.number) {
    return pullRequest;
  }
  const recordAt = Date.parse(record.observedAt);
  if (pullRequest.observedAt !== null && pullRequest.observedAt > recordAt) {
    return pullRequest;
  }
  // A merge is never undone, so a merged answer stands against a record that
  // has not seen it, whatever clock either was read by.
  if (pullRequest.state === "merged" && record.state !== "merged") {
    return pullRequest;
  }
  const open = record.state === "open";
  return {
    ...pullRequest,
    ...(record.host !== undefined ? { host: record.host } : {}),
    state: record.state,
    isDraft: open && (record.isDraft ?? pullRequest.isDraft),
    title: record.title,
    url: record.url,
    settledAt: open ? null : (record.settledAt ?? pullRequest.settledAt),
    autoMergeEnabled: open && (record.autoMergeEnabled ?? pullRequest.autoMergeEnabled),
    headBranch: record.headBranch,
    observedAt: recordAt,
  };
}

/**
 * Whether a link in a transcript points at exactly this pull request, so the
 * app can show its own Pull request tab instead of the host's page.
 *
 * Only the bare address counts: a link into the Files tab, the checks page,
 * or a particular comment names a spot our tab cannot show, and landing at the
 * top of the pull request instead would be the misleading case. The comparison
 * ignores the host's casing and a trailing slash, nothing else.
 */
export function isLinkToPullRequest(href: string, pullRequestUrl: string): boolean {
  const link = parseHttpUrl(href);
  const target = parseHttpUrl(pullRequestUrl);
  if (link === null || target === null) {
    return false;
  }
  if (link.search !== "" || link.hash !== "") {
    return false;
  }
  if (
    link.origin.toLowerCase() === target.origin.toLowerCase() &&
    stripTrailingSlash(link.pathname) === stripTrailingSlash(target.pathname)
  ) {
    return true;
  }
  // Azure DevOps serves the same PR at `dev.azure.com/{org}/{project}/_git/{repo}/pullrequest/{id}`,
  // `{org}.visualstudio.com/...`, and short `/_git/{repo}` aliases. Only match bare PR links.
  if (!/\/pullrequest\/\d+\/?$/i.test(link.pathname)) {
    return false;
  }
  const parsedLink = parseChangeRequestUrl(href, { provider: "azure-devops" });
  const parsedTarget = parseChangeRequestUrl(pullRequestUrl, { provider: "azure-devops" });
  return (
    parsedLink !== null &&
    parsedTarget !== null &&
    parsedLink.number === parsedTarget.number &&
    parsedLink.host === parsedTarget.host &&
    parsedLink.repository.toLowerCase() === parsedTarget.repository.toLowerCase()
  );
}

function parseHttpUrl(value: string): URL | null {
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

function stripTrailingSlash(pathname: string): string {
  return pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
}

/** The thread fields both the sidebar summary and the full thread record carry. */
export interface ThreadPullRequestSubject {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly branch: string | null;
  readonly archivedAt: string | null;
}

/**
 * The branch a thread's own view means by "this branch" (the composer footer,
 * the Pull request tab, the composer pull request row). A thread that owns a
 * worktree records its checkout's branch as it moves, so the record is it. A
 * thread on a shared checkout keeps the branch it began on, because other
 * threads share that checkout; its own view still shows what the checkout is
 * on now, so a branch the agent switched to from the shell finds its PR.
 * Sidebar rows and wrap-up stay on the recorded branch.
 */
export function threadViewBranch(
  thread: { readonly branch: string | null; readonly worktreePath: string | null },
  gitStatus: Pick<VcsStatusResult, "isRepo" | "refName"> | null,
): string | null {
  if (thread.worktreePath !== null) return thread.branch;
  return gitStatus?.isRepo && gitStatus.refName ? gitStatus.refName : thread.branch;
}

/**
 * What the checkout itself reports, when it is standing on the thread's own
 * branch. This is the only source that knows a pull request was merged or
 * closed: the open listing stops carrying it the moment it settles.
 */
export function pullRequestFromGitStatus(
  branch: string | null,
  gitStatus: VcsStatusResult | null,
  repository: string | null = null,
  host: string | null = null,
): ThreadPullRequest | null {
  if (branch === null || gitStatus === null || gitStatus.refName !== branch || !gitStatus.pr) {
    return null;
  }
  const providerKind = gitStatus.sourceControlProvider?.kind;
  const supportedUrlProvider =
    providerKind === "github" ||
    providerKind === "gitlab" ||
    providerKind === "bitbucket" ||
    providerKind === "azure-devops" ||
    providerKind === "gitea"
      ? providerKind
      : null;
  const statusHost =
    canonicalSourceControlHost(host) ??
    (supportedUrlProvider !== null ? canonicalHostFromUrl(gitStatus.pr.url) : null);
  const parsed = parseChangeRequestUrl(gitStatus.pr.url, {
    ...(supportedUrlProvider !== null ? { provider: supportedUrlProvider } : {}),
    ...(statusHost ? { allowedHosts: new Set([statusHost]) } : {}),
  });
  const resolvedHost = parsed?.host ?? statusHost ?? canonicalHostFromUrl(gitStatus.pr.url);
  return {
    number: gitStatus.pr.number,
    state: gitStatus.pr.state,
    // The status read carries no draft flag, and a draft that reads as open is
    // a smaller lie than an open one that reads as a draft.
    isDraft: false,
    title: gitStatus.pr.title,
    url: gitStatus.pr.url,
    ...(resolvedHost ? { host: resolvedHost } : {}),
    // The address names the repository the pull request lives in, which for a
    // fork's checkout is not the project's own; the project's is the fallback
    // for a host whose addresses this cannot read.
    repository: parsed?.repository ?? repository,
    // The status read carries no dates.
    settledAt: null,
    autoMergeEnabled: gitStatus.pr.autoMergeEnabled === true,
    headBranch: gitStatus.pr.headRef,
    // The status read does not count lines.
    diffStat: null,
    // Nor say when it was read: it may be an answer kept from an earlier one.
    observedAt: null,
  };
}

/**
 * A listing row as the newest read of its pull request says: the computer's
 * shared record of it where that is at least as new as the listing, its
 * checks too where a full read since has seen them. What the pull requests
 * page, its counts and every list built on the listings show.
 */
export function withPullRequestRecordOnEntry(
  entry: PullRequestEntry,
  record: PullRequestObservation | undefined,
): PullRequestEntry {
  if (record === undefined || record.number !== entry.number) {
    return entry;
  }
  const entryAt = entry.observedAt === undefined ? null : Date.parse(entry.observedAt);
  const recordAt = Date.parse(record.observedAt);
  const checksAt = record.checks === undefined ? null : Date.parse(record.checks.observedAt);
  const takesState = entryAt === null || recordAt >= entryAt;
  const takesChecks = checksAt !== null && (entryAt === null || checksAt >= entryAt);
  if (!takesState && !takesChecks) {
    return entry;
  }
  const {
    settledAt: _settledAt,
    checksState: _checksState,
    mergeGate: _mergeGate,
    needsBranchUpdate: _needsBranchUpdate,
    mergeQueueStatus: _mergeQueueStatus,
    ...rest
  } = entry;
  const open = record.state === "open";
  const state = takesState ? record.state : entry.state;
  const settledAt = takesState
    ? open
      ? undefined
      : (record.settledAt ?? entry.settledAt)
    : entry.settledAt;
  const checksState = takesChecks ? (record.checks?.state ?? undefined) : entry.checksState;
  const mergeGate = takesState
    ? open
      ? (record.mergeGate ?? entry.mergeGate)
      : undefined
    : entry.mergeGate;
  const mergeQueueStatus = takesState
    ? open
      ? (record.mergeQueueStatus ?? entry.mergeQueueStatus)
      : undefined
    : entry.mergeQueueStatus;
  const needsBranchUpdate = takesState
    ? open
      ? (record.needsBranchUpdate ?? entry.needsBranchUpdate)
      : undefined
    : entry.needsBranchUpdate;
  return {
    ...rest,
    state,
    ...(takesState
      ? {
          isDraft: open && (record.isDraft ?? entry.isDraft),
          title: record.title,
          autoMergeEnabled: open && (record.autoMergeEnabled ?? entry.autoMergeEnabled === true),
          observedAt: record.observedAt,
        }
      : {}),
    ...(settledAt === undefined ? {} : { settledAt }),
    ...(checksState === undefined ? {} : { checksState }),
    ...(mergeGate === undefined ? {} : { mergeGate }),
    ...(needsBranchUpdate === undefined ? {} : { needsBranchUpdate }),
    ...(mergeQueueStatus === undefined ? {} : { mergeQueueStatus }),
  };
}

/**
 * A full read as a newer read elsewhere left its pull request: its state,
 * draft flag, auto-merge and when it settled, so the panel's header and
 * actions never offer what another surface already knows is over. The rest
 * (the checks list, the merge box, the timeline) only a full read can say;
 * `behind` asks for one, where the newer read saw the pull request change.
 */
export function withPullRequestRecordOnDetail(
  detail: PullRequestDetail,
  record: PullRequestObservation | undefined,
): { readonly detail: PullRequestDetail; readonly behind: boolean } {
  if (
    record === undefined ||
    record.number !== detail.number ||
    detail.observedAt === undefined ||
    Date.parse(record.observedAt) <= Date.parse(detail.observedAt)
  ) {
    return { detail, behind: false };
  }
  const open = record.state === "open";
  const isDraft = open && (record.isDraft ?? detail.isDraft);
  const autoMergeEnabled = open ? (record.autoMergeEnabled ?? detail.autoMergeEnabled) : false;
  const mergeGate = open ? (record.mergeGate ?? detail.mergeGate) : undefined;
  const currentNeedsBranchUpdate =
    detail.state === "open" && pullRequestRequiresBranchUpdate(detail);
  const needsBranchUpdateMoved =
    open &&
    record.needsBranchUpdate !== undefined &&
    record.needsBranchUpdate !== currentNeedsBranchUpdate;
  const checksMoved =
    record.checks !== undefined &&
    Date.parse(record.checks.observedAt) > Date.parse(detail.observedAt) &&
    (record.checks.headSha !== (detail.headSha ?? null) ||
      record.checks.state !== (detail.checksState ?? null));
  const behind =
    record.state !== detail.state ||
    isDraft !== detail.isDraft ||
    autoMergeEnabled !== detail.autoMergeEnabled ||
    mergeGate !== detail.mergeGate ||
    needsBranchUpdateMoved ||
    checksMoved;
  if (!behind) {
    return { detail, behind };
  }
  const settledAt = record.settledAt ?? null;
  const { mergeGate: _previousMergeGate, ...restDetail } = detail;
  return {
    detail: {
      ...restDetail,
      state: record.state,
      isDraft,
      autoMergeEnabled,
      ...(mergeGate === undefined ? {} : { mergeGate }),
      title: record.title,
      mergedAt: record.state === "merged" ? (settledAt ?? detail.mergedAt) : null,
      closedAt: open ? null : (detail.closedAt ?? settledAt),
      observedAt: record.observedAt,
    },
    behind,
  };
}

/**
 * Whether a surface takes a pull request's state from its detail read rather
 * than from what the thread's resolution, a listing or the computer's shared
 * record said: the newer read wins. A detail or a resolution from a server too
 * old to say when it read keeps the earlier rule: the detail wins unless it is
 * one remembered from before and the other has seen a merge or a close since.
 */
export function pullRequestDetailOutranksListing(input: {
  readonly listed: Pick<ThreadPullRequest, "state" | "observedAt">;
  readonly detail: Pick<PullRequestDetail, "state" | "observedAt"> | undefined;
  /** The detail was read since the surface opened, or is fresh enough not to need it. */
  readonly detailCurrent: boolean;
}): boolean {
  if (input.detail === undefined) {
    return false;
  }
  // A merge is never undone: whichever has seen one says so, whatever clock
  // either was read by, or whether either can say when it read.
  const listedMerged = input.listed.state === "merged";
  if (listedMerged !== (input.detail.state === "merged")) {
    return !listedMerged;
  }
  if (input.detail.observedAt !== undefined && input.listed.observedAt !== null) {
    return Date.parse(input.detail.observedAt) >= input.listed.observedAt;
  }
  return input.detailCurrent || input.listed.state === "open";
}

/**
 * Which pull request a thread is working on: the checkout's own status first,
 * then the open listing, then the merged and closed ones. The listings cover a
 * thread whose checkout is standing somewhere else, or whose status has not
 * arrived yet; the settled ones are the only way such a thread ever learns its
 * branch landed, since the open listing simply stops carrying it.
 */
export function resolveThreadPullRequest(input: {
  readonly thread: ThreadPullRequestSubject;
  readonly gitStatus: VcsStatusResult | null;
  readonly openEntries: readonly PullRequestEntry[];
  /** Merged and closed rows, consulted only when the open ones say nothing. */
  readonly settledEntries?: readonly PullRequestEntry[];
  /** What lookups found for branches the open listing does not carry; see `newerSettledAnswer`. */
  readonly lookups?: PullRequestLookupAnswers;
  readonly projects: readonly Project[];
  /** The thread's computer's shared records; see {@link withPullRequestRecord}. */
  readonly records?: PullRequestRecordLookup;
}): ThreadPullRequest | null {
  const resolved = resolveThreadPullRequestFromSources(input);
  return resolved === null ? null : withPullRequestRecord(resolved, input.records?.(resolved));
}

function resolveThreadPullRequestFromSources(
  input: Parameters<typeof resolveThreadPullRequest>[0],
): ThreadPullRequest | null {
  const { thread } = input;
  if (thread.branch === null || thread.archivedAt !== null) {
    return null;
  }
  const project = findThreadProject(thread, input.projects);
  if (!project) {
    return null;
  }
  const repository = projectRepository(project);
  const host = projectRepositoryHost(project);

  const fromStatus = pullRequestFromGitStatus(thread.branch, input.gitStatus, repository, host);
  if (fromStatus) {
    return fromStatus;
  }
  const scope = projectRepositoryScope(project);
  if (scope === null) {
    return null;
  }

  const open = findThreadListEntry(thread, scope, input.openEntries);
  if (open) {
    return threadPullRequestFromEntry(open, thread.environmentId);
  }
  return (
    newerSettledAnswer(
      thread.environmentId,
      findThreadListEntry(thread, scope, input.settledEntries ?? []),
      input.lookups?.get(pullRequestLookupKey(scope, { branch: thread.branch })),
    ) ?? null
  );
}

/** The project a thread belongs to, unless it is one with no pull requests (a general chat). */
function findThreadProject(
  thread: Pick<ThreadPullRequestSubject, "environmentId" | "projectId">,
  projects: readonly Project[],
): Project | undefined {
  const project = projects.find(
    (candidate) =>
      candidate.environmentId === thread.environmentId && candidate.id === thread.projectId,
  );
  return project?.kind === "general-chat" ? undefined : project;
}

/**
 * A listing row as a thread's badge, row and tab read it. A row another
 * computer read keeps no read time: that computer's clock says nothing next
 * to the thread computer's records.
 */
function threadPullRequestFromEntry(
  entry: PullRequestEntry,
  environmentId: EnvironmentId,
): ThreadPullRequest {
  return {
    number: entry.number,
    state: entry.state,
    isDraft: entry.isDraft,
    title: entry.title,
    url: entry.url,
    host: pullRequestEntryHost(entry),
    repository: entry.repository,
    // A host that does not date the landing gets the row's last update, which
    // is at or after it.
    settledAt: entry.settledAt ?? (entry.state === "open" ? null : entry.updatedAt),
    autoMergeEnabled: entry.autoMergeEnabled === true,
    headBranch: entry.headBranch,
    diffStat: { additions: entry.additions, deletions: entry.deletions },
    observedAt:
      entry.observedAt === undefined || entry.environmentId !== environmentId
        ? null
        : Date.parse(entry.observedAt),
  };
}

/** A thread's pull request as a lookup reads it, on the repository it was asked about. */
export function threadPullRequestFromLookup(
  entry: PullRequestLookupEntry,
  repository: string,
  /** When the read behind the answer began, on its computer's clock; null where it did not say. */
  observedAt: number | null,
  host?: string | null,
): ThreadPullRequest {
  const resolvedHost = canonicalSourceControlHost(host) ?? canonicalHostFromUrl(entry.url);
  return {
    number: entry.number,
    state: entry.state,
    isDraft: entry.isDraft,
    title: entry.title,
    url: entry.url,
    ...(resolvedHost ? { host: resolvedHost } : {}),
    repository,
    settledAt: entry.settledAt ?? (entry.state === "open" ? null : entry.updatedAt),
    autoMergeEnabled: entry.autoMergeEnabled,
    headBranch: entry.headBranch,
    diffStat: { additions: entry.additions, deletions: entry.deletions },
    observedAt,
  };
}

/** What a lookup found for one pull request a thread points at. Null is the host saying there is none. */
export interface PullRequestLookupAnswer {
  readonly pullRequest: ThreadPullRequest | null;
  /** When the host last changed that pull request; null for a none. */
  readonly updatedAt: number | null;
  /** When the lookup was answered. */
  readonly answeredAt: number;
}

/** By {@link pullRequestLookupKey}. Absent: not asked, or not answered yet. */
export type PullRequestLookupAnswers = ReadonlyMap<string, PullRequestLookupAnswer>;

/**
 * One item on one repository, whichever computer asked: the same branch or
 * number on the same remote is the same pull request.
 */
export function pullRequestLookupKey(scope: string, item: PullRequestLookupItem): string {
  return "number" in item
    ? `${scope}\u0000n\u0000${item.number}`
    : `${scope}\u0000b\u0000${item.branch}`;
}

/** One lookup a surface keeps going: what it asks, and where. */
export interface PullRequestLookupRequest {
  /** {@link pullRequestLookupKey}, which its answer is filed under. */
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly host?: string | null;
  readonly repository: string;
  readonly item: PullRequestLookupItem;
  readonly pinned?: boolean;
}

/**
 * The lookups a set of threads needs: each one's own branch, and each pull
 * request its agent opened elsewhere, wherever the open listing does not carry
 * it. The merged and closed listings keep only the newest few, so on a busy
 * repository a thread's merge falls off them within a day; the lookup is what
 * still knows. A pull request leaving the open listing is also the moment it
 * may have just landed, and starting its lookup then is what reads it at once.
 */
export function threadPullRequestLookupRequests(input: {
  readonly threads: ReadonlyArray<
    ThreadPullRequestSubject & {
      readonly pinnedAt?: string | null;
      readonly linkedPullRequests?: ReadonlyArray<
        Pick<OrchestrationThreadLinkedPullRequest, "number"> & {
          readonly url?: string | null;
        }
      >;
    }
  >;
  readonly projects: readonly Project[];
  readonly openEntries: readonly PullRequestEntry[];
}): PullRequestLookupRequest[] {
  const requests = new Map<string, PullRequestLookupRequest>();
  for (const thread of input.threads) {
    if (
      thread.archivedAt !== null ||
      (thread.branch === null && !thread.linkedPullRequests?.length)
    ) {
      continue;
    }
    const project = findThreadProject(thread, input.projects);
    const repository = project ? projectRepository(project) : null;
    const host = project ? projectRepositoryHost(project) : null;
    const scope = project ? projectRepositoryScope(project) : null;
    if (project === undefined || repository === null || scope === null) {
      continue;
    }
    const add = (item: PullRequestLookupItem) => {
      const key = pullRequestLookupKey(scope, item);
      if (!requests.has(key) || thread.pinnedAt) {
        requests.set(key, {
          key,
          environmentId: thread.environmentId,
          projectId: project.id,
          ...(host ? { host } : {}),
          repository,
          item,
          ...(thread.pinnedAt ? { pinned: true } : {}),
        });
      }
    };
    if (thread.branch !== null && !findThreadListEntry(thread, scope, input.openEntries)) {
      add({ branch: thread.branch });
    }
    for (const linked of thread.linkedPullRequests ?? []) {
      const linkedHost = canonicalHostFromUrl(linked.url);
      if (linkedHost !== null && host !== null && linkedHost !== host) {
        continue;
      }
      if (!findNumberedListEntry(scope, linked.number, input.openEntries)) {
        add({ number: linked.number });
      }
    }
  }
  return [...requests.values()];
}

/**
 * What the merged and closed listings and a lookup say about one pull request
 * or branch, each read on its own schedule. About the same pull request,
 * whichever saw it change last. Otherwise the lookup, which chose by the
 * branch's own rule (open first, from this repository, never history on the
 * default branch), stands against any row the listings matched by name; a
 * row only outranks it by being opened after the lookup answered. Undefined
 * when neither knows anything.
 */
function newerSettledAnswer(
  environmentId: EnvironmentId,
  listed: PullRequestEntry | undefined,
  looked: PullRequestLookupAnswer | undefined,
): ThreadPullRequest | null | undefined {
  if (looked === undefined) {
    return listed ? threadPullRequestFromEntry(listed, environmentId) : undefined;
  }
  if (listed === undefined) {
    return looked.pullRequest;
  }
  const listedWins =
    looked.pullRequest?.number === listed.number
      ? updatedAtMs(listed.updatedAt) > (looked.updatedAt ?? 0)
      : updatedAtMs(listed.createdAt) > looked.answeredAt;
  return listedWins ? threadPullRequestFromEntry(listed, environmentId) : looked.pullRequest;
}

/**
 * A lookup's answer for a number the thread recorded. The thread saw that
 * pull request, so a lookup finding none says nothing new and is left out.
 */
function lookedUpNumber(
  lookups: PullRequestLookupAnswers | undefined,
  scope: string,
  number: number,
): PullRequestLookupAnswer | undefined {
  const answer = lookups?.get(pullRequestLookupKey(scope, { number }));
  return answer?.pullRequest === null ? undefined : answer;
}

/** The listing row for one pull request number on a project's own repository. */
function findNumberedListEntry(
  scope: string,
  number: number,
  entries: readonly PullRequestEntry[],
): PullRequestEntry | undefined {
  return entries.find(
    (candidate) =>
      candidate.origin !== "authored" &&
      candidate.number === number &&
      pullRequestRepositoryScope(candidate) === scope,
  );
}

/**
 * The open listing's row for one of a thread's pull requests, found by the
 * thread's repository and the pull request's number, so a pull request its
 * agent opened on another branch is found as well as its own. The row is
 * where the review decision and the checks live, which the thread's own
 * reading does not carry.
 */
export function findThreadOpenPullRequestEntry(input: {
  readonly thread: Pick<ThreadPullRequestSubject, "environmentId" | "projectId">;
  readonly number: number;
  readonly projects: readonly Project[];
  readonly openEntries: readonly PullRequestEntry[];
}): PullRequestEntry | undefined {
  const project = findThreadProject(input.thread, input.projects);
  const scope = project === undefined ? null : projectRepositoryScope(project);
  return scope === null ? undefined : findNumberedListEntry(scope, input.number, input.openEntries);
}

/**
 * The pull requests a thread's agent opened on other branches (its
 * `linkedPullRequests`), as the composer rows, the Pull request tab and the
 * sidebar tag draw them: what the listings and lookups know about each, or
 * until they know anything, the number and address the thread recorded, read
 * as open. The thread's own pull request is left out however it came to be
 * linked; it is found from the branch.
 */
export function resolveLinkedThreadPullRequests(input: {
  readonly thread: Pick<ThreadPullRequestSubject, "environmentId" | "projectId"> & {
    readonly linkedPullRequests?: ReadonlyArray<
      Pick<OrchestrationThreadLinkedPullRequest, "number" | "url">
    >;
  };
  readonly ownNumber: number | null;
  readonly projects: readonly Project[];
  readonly openEntries: readonly PullRequestEntry[];
  /** Merged and closed rows, consulted only when the open ones say nothing. */
  readonly settledEntries?: readonly PullRequestEntry[];
  /** What lookups found for numbers the open listing does not carry; see `newerSettledAnswer`. */
  readonly lookups?: PullRequestLookupAnswers;
  /** The thread's computer's shared records; see {@link withPullRequestRecord}. */
  readonly records?: PullRequestRecordLookup;
}): ThreadPullRequest[] {
  return resolveLinkedFromSources(input).map((pullRequest) =>
    withPullRequestRecord(pullRequest, input.records?.(pullRequest)),
  );
}

function resolveLinkedFromSources(
  input: Parameters<typeof resolveLinkedThreadPullRequests>[0],
): ThreadPullRequest[] {
  const linked = (input.thread.linkedPullRequests ?? []).filter(
    (candidate) => candidate.number !== input.ownNumber,
  );
  const project = linked.length === 0 ? undefined : findThreadProject(input.thread, input.projects);
  if (!project) {
    return [];
  }
  const repository = projectRepository(project);
  const host = projectRepositoryHost(project);
  const scope = projectRepositoryScope(project);
  return linked.map((candidate) => {
    const linkedHost = canonicalHostFromUrl(candidate.url);
    const sameHost = linkedHost === null || host === null || linkedHost === host;
    const open =
      scope === null || !sameHost
        ? undefined
        : findNumberedListEntry(scope, candidate.number, input.openEntries);
    const known = open
      ? threadPullRequestFromEntry(open, input.thread.environmentId)
      : scope === null || !sameHost
        ? undefined
        : newerSettledAnswer(
            input.thread.environmentId,
            findNumberedListEntry(scope, candidate.number, input.settledEntries ?? []),
            lookedUpNumber(input.lookups, scope, candidate.number),
          );
    const fallbackHost = sameHost ? (host ?? linkedHost) : linkedHost;
    return (
      known ?? {
        number: candidate.number,
        state: "open",
        isDraft: false,
        title: `#${candidate.number}`,
        url: candidate.url,
        ...(fallbackHost ? { host: fallbackHost } : {}),
        repository: sameHost ? repository : null,
        settledAt: null,
        autoMergeEnabled: false,
        headBranch: null,
        diffStat: null,
        observedAt: null,
      }
    );
  });
}

/**
 * A thread's pull request as its checkout's status reads it, with the landing
 * date a listing row for the same pull request has. The status is usually
 * first to see a merge but carries no dates, and `leadThreadPullRequest` ranks
 * by landing. A merge is final, so where a listing or lookup saw this pull
 * request merge, a status still calling it open or closed is the older read
 * (one remembered through a failed refresh, say) and the merge stands.
 */
export function withListedLanding(
  pullRequest: ThreadPullRequest,
  listed: ThreadPullRequest | null,
): ThreadPullRequest {
  if (listed === null || listed.number !== pullRequest.number) {
    return pullRequest;
  }
  const prHost =
    canonicalSourceControlHost(pullRequest.host) ?? canonicalHostFromUrl(pullRequest.url);
  const listedHost = canonicalSourceControlHost(listed.host) ?? canonicalHostFromUrl(listed.url);
  if (prHost !== null && listedHost !== null && prHost !== listedHost) {
    return pullRequest;
  }
  if (
    pullRequest.repository !== null &&
    listed.repository !== null &&
    repositoryKey(pullRequest.repository) !== repositoryKey(listed.repository)
  ) {
    return pullRequest;
  }
  if (listed.state === "merged" && pullRequest.state !== "merged") {
    return listed;
  }
  return pullRequest.state !== "open" && pullRequest.settledAt === null && listed.settledAt !== null
    ? { ...pullRequest, settledAt: listed.settledAt }
    : pullRequest;
}

/**
 * The one of a thread's pull requests that speaks for all of them, where there
 * is room for one: the sidebar's tag, and the Pull request tab until something
 * else is chosen. One still open comes first, since it is the one that still
 * needs something; among those, the order given (the thread's own, then the
 * ones its agent opened elsewhere). Once all have landed, the one that landed
 * last, which is the latest news. An undated landing (read from the checkout's
 * status before any listing caught up with it, see `withListedLanding`) counts
 * as just now, as it does for the thread's wrap-up, and a tie keeps the order
 * given.
 */
export function leadThreadPullRequest<T extends Pick<ThreadPullRequest, "state" | "settledAt">>(
  pullRequests: readonly T[],
): T | null {
  const open = pullRequests.find((pullRequest) => pullRequest.state === "open");
  if (open !== undefined) {
    return open;
  }
  const landedMs = (pullRequest: T) =>
    pullRequest.settledAt === null ? Number.POSITIVE_INFINITY : updatedAtMs(pullRequest.settledAt);
  return pullRequests.reduce<T | null>(
    (latest, pullRequest) =>
      latest === null || landedMs(pullRequest) > landedMs(latest) ? pullRequest : latest,
    null,
  );
}

/**
 * When every pull request a thread has is merged or closed, the moment the
 * last one settled; null while any is still open, or while it has none. The
 * thread's own pull request counts the way it always has. A linked one counts
 * as `resolveLinkedThreadPullRequests` reads it: settled once a merged or
 * closed listing or a lookup says so, and holding the thread open until then,
 * whether it is open or simply not known yet.
 */
export function resolveThreadPullRequestsSettledAt(input: {
  readonly own: ThreadPullRequest | undefined;
  /** The pull requests the thread's agent opened elsewhere, own one left out. */
  readonly linked: readonly ThreadPullRequest[];
  /** Stands in for a landing the host did not date. */
  readonly now: string;
}): string | null {
  const pullRequests = input.own === undefined ? input.linked : [input.own, ...input.linked];
  if (pullRequests.length === 0) {
    return null;
  }
  const settledAt: string[] = [];
  for (const pullRequest of pullRequests) {
    if (pullRequest.state === "open") {
      return null;
    }
    settledAt.push(pullRequest.settledAt ?? input.now);
  }
  return settledAt.reduce<string | null>(
    (latest, at) => (latest === null || updatedAtMs(at) > updatedAtMs(latest) ? at : latest),
    null,
  );
}

/**
 * The listing row for a thread's branch on its own repository, whichever
 * computer listed it: the merged list keeps one row per pull request, and it
 * may sit with another environment than the thread's. An authored row is on a
 * repository no project here points at, so it is never a thread's own work
 * however its branch happens to be spelled.
 */
function findThreadListEntry(
  thread: ThreadPullRequestSubject,
  scope: string,
  entries: readonly PullRequestEntry[],
): PullRequestEntry | undefined {
  return entries.find(
    (candidate) =>
      candidate.origin !== "authored" &&
      candidate.headBranch === thread.branch &&
      pullRequestRepositoryScope(candidate) === scope,
  );
}

function resolveEntryWriteAccess(
  entry: Pick<PullRequestListEntry, "viewerCanWrite" | "viewerWriteAccess">,
): PullRequestWriteAccess {
  if (entry.viewerWriteAccess !== undefined) {
    return entry.viewerWriteAccess;
  }
  if (entry.viewerCanWrite === true) {
    return "allowed";
  }
  if (entry.viewerCanWrite === false) {
    return "denied";
  }
  return "unknown";
}

/**
 * Why this row is waiting on the user, or null when it is only news. First
 * match wins so a row states one thing rather than a list of conditions.
 *
 * Reviewing needs nothing but an account, so a review request always counts.
 * When a host confirms the viewer cannot push, the author-side signals stay
 * quiet because the row is a contribution elsewhere. When push access is
 * unknown, author-side fixes (changes requested, failing checks) still count,
 * while merge-ready grouping ("Approved") requires confirmed write access so
 * rows the viewer may not be able to merge do not inflate Needs you.
 */
export function resolveNeedsYouReason(entry: PullRequestEntry): PullRequestNeedsYouReason | null {
  if (entry.state !== "open") {
    return null;
  }
  if (entry.viewerReviewRequested) {
    return "Review required";
  }
  const writeAccess = resolveEntryWriteAccess(entry);
  if (!entry.viewerIsAuthor || writeAccess === "denied") {
    return null;
  }
  if (entry.reviewDecision === "changes-requested") {
    return "Changes requested";
  }
  if (!entry.isDraft && entry.mergeability === "conflicting") {
    return "Conflicts";
  }
  if (entry.checksState === "failure") {
    return "Checks failing";
  }
  const alert = pullRequestMergeAlert(entry);
  if (alert !== null) return alert;
  // An approval doesn't require a second merge action once the queue is armed.
  if (hasMergeQueue(entry) && entry.autoMergeEnabled) return null;
  if (entry.reviewDecision === "approved" && !entry.isDraft && writeAccess === "allowed") {
    return "Approved";
  }
  return null;
}

/** How many open rows are waiting on the user. Drives the sidebar count. */
export function countNeedsYou(entries: readonly PullRequestEntry[]): number {
  let count = 0;
  for (const entry of entries) {
    if (resolveNeedsYouReason(entry) !== null) {
      count += 1;
    }
  }
  return count;
}

/**
 * Which of the open list's groups a row belongs to. A host that does not say
 * whether the viewer may push is left under Yours or Incoming rather than
 * demoted on silence.
 */
export function pullRequestInvolvement(entry: PullRequestEntry): PullRequestInvolvement {
  if (resolveNeedsYouReason(entry) !== null) {
    return "needs-you";
  }
  const canMerge = resolveEntryWriteAccess(entry) !== "denied";
  if (entry.viewerIsAuthor) {
    return canMerge ? "yours" : "contributions";
  }
  return canMerge ? "incoming" : "elsewhere";
}

/**
 * The open list answers "what needs me" first, then what the user can land
 * (their own work, then other people's work on their repositories), then what
 * is out of their hands (their contributions elsewhere, then everything they
 * only follow); a row belongs to exactly one group. Without a signed-in viewer
 * none of that is knowable, so the list stays flat, as it does for the merged
 * and closed tabs where the question does not apply.
 */
export function groupPullRequests(input: {
  readonly entries: readonly PullRequestEntry[];
  readonly viewer: string | null;
  readonly state: PullRequestListState;
  /** The order inside every group; the last update when nothing is asked for. */
  readonly sort?: PullRequestSort;
  /**
   * The involvement the list is already narrowed to. Only one group can be
   * left, and heading a list with the filter the user just set says nothing.
   */
  readonly involvement?: PullRequestInvolvementFilter;
}): readonly PullRequestGroup[] {
  const sorted = sortPullRequests(input.entries, input.sort ?? DEFAULT_PULL_REQUEST_SORT);
  if (
    input.state !== "open" ||
    input.viewer === null ||
    (input.involvement !== undefined && input.involvement !== "all")
  ) {
    return sorted.length === 0 ? [] : [{ id: "all", label: null, entries: sorted }];
  }

  const byInvolvement = new Map<PullRequestInvolvement, PullRequestEntry[]>(
    PULL_REQUEST_INVOLVEMENTS.map((involvement) => [involvement, []]),
  );
  for (const entry of sorted) {
    byInvolvement.get(pullRequestInvolvement(entry))?.push(entry);
  }

  return PULL_REQUEST_INVOLVEMENTS.map((id) => ({
    id,
    label: PULL_REQUEST_INVOLVEMENT_WORDS[id],
    entries: byInvolvement.get(id) ?? [],
  })).filter((group) => group.entries.length > 0);
}

/**
 * Local search over what the row already shows plus what a user would type
 * looking for it. Words are ANDed so typing more narrows.
 */
export function matchesPullRequestQuery(entry: PullRequestEntry, query: string): boolean {
  const words = query
    .toLowerCase()
    .split(/\s+/u)
    .filter((word) => word.length > 0);
  if (words.length === 0) {
    return true;
  }
  const haystack = entryHaystack(entry);
  return words.every((word) => haystack.includes(word));
}

/** Whether a row counts toward a bucket. Older stable releases are past all three. */
export function isInPullRequestReleaseBucket(
  entry: PullRequestEntry,
  channel: PullRequestReleaseChannel,
): boolean {
  return entry.release?.channel === channel && entry.release.superseded !== true;
}

/** A comma separated field as the list of names it stands for. */
function parseNameList(value: string): readonly string[] {
  return value
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name.length > 0);
}

/**
 * The filters the page applies after its search and before its groups. Every
 * one of them narrows, so an empty field or an "any" choice says nothing at
 * all; a row has to satisfy all of them at once.
 */
export function narrowPullRequests(
  entries: readonly PullRequestEntry[],
  filters: PullRequestFilters,
  options?: {
    /**
     * Whether the release bucket applies. It does only while the release
     * summary offers it on screen: otherwise nothing visible would say why
     * rows were missing, or offer a way to bring them back.
     */
    readonly applyRelease?: boolean;
  },
): readonly PullRequestEntry[] {
  const author = filters.author.trim().toLowerCase();
  const included = parseNameList(filters.labels);
  const project = filters.project.trim();
  const release = options?.applyRelease === true ? filters.release : undefined;
  if (
    release === undefined &&
    filters.involvement === "all" &&
    author.length === 0 &&
    included.length === 0 &&
    project.length === 0 &&
    filters.draft === "any" &&
    filters.review === "any" &&
    filters.checks === "any"
  ) {
    return entries;
  }
  return entries.filter((entry) => {
    if (filters.involvement !== "all" && pullRequestInvolvement(entry) !== filters.involvement) {
      return false;
    }
    if (author.length > 0 && (entry.author?.login ?? "").toLowerCase() !== author) {
      return false;
    }
    if (included.length > 0) {
      const labels = new Set(entry.labels.map((label) => label.name.toLowerCase()));
      if (!included.every((name) => labels.has(name))) {
        return false;
      }
    }
    // An authored row belongs to no project here, so naming one hides it.
    if (
      project.length > 0 &&
      (entry.origin === "authored" || pullRequestProjectKey(entry) !== project)
    ) {
      return false;
    }
    if (filters.draft === "only" && !entry.isDraft) return false;
    if (filters.draft === "hide" && entry.isDraft) return false;
    if (filters.review === "none" && entry.reviewDecision !== undefined) return false;
    if (
      filters.review !== "any" &&
      filters.review !== "none" &&
      entry.reviewDecision !== filters.review
    ) {
      return false;
    }
    if (filters.checks === "passing" && entry.checksState !== "success") return false;
    if (filters.checks === "failing" && entry.checksState !== "failure") return false;
    if (filters.checks === "running" && entry.checksState !== "pending") return false;
    if (release !== undefined && !isInPullRequestReleaseBucket(entry, release)) return false;
    return true;
  });
}

function createdAtMs(value: string): number {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function entrySize(entry: PullRequestEntry): number {
  return entry.additions + entry.deletions;
}

/**
 * How close an open row is to being merged, smallest first. Read from the far
 * end: a draft is furthest away whatever else is true of it, then a row that
 * cannot merge at all, then one the checks or a reviewer turned down, then one
 * still running. What is left is waiting on a reviewer, and a row that is
 * approved and green is the next thing to merge.
 */
function readinessRank(entry: PullRequestEntry): number {
  if (entry.state !== "open") return 9;
  if (entry.isDraft) return 8;
  if (entry.mergeability === "conflicting") return 7;
  if (entry.checksState === "failure") return 6;
  if (entry.reviewDecision === "changes-requested") return 5;
  if (pullRequestMergeAlert(entry) !== null) return 4;
  if (entry.checksState === "pending") return 3;
  if (entry.mergeGate === "blocked") return 2;
  if (entry.reviewDecision === "approved" && entry.checksState === "success") return 0;
  return 1;
}

/**
 * The list's order. Every sort falls back to the last update, so two rows that
 * tie never swap places between reads.
 */
export function sortPullRequests(
  entries: readonly PullRequestEntry[],
  sort: PullRequestSort,
): readonly PullRequestEntry[] {
  if (sort === "readiness") {
    return entries.toSorted(
      (left, right) => readinessRank(left) - readinessRank(right) || byUpdatedAtDesc(left, right),
    );
  }
  if (sort === "newest" || sort === "oldest") {
    const opened = (left: PullRequestEntry, right: PullRequestEntry) =>
      createdAtMs(right.createdAt) - createdAtMs(left.createdAt);
    return entries.toSorted(
      (left, right) =>
        (sort === "newest" ? opened(left, right) : opened(right, left)) ||
        byUpdatedAtDesc(left, right),
    );
  }
  if (sort === "largest" || sort === "smallest") {
    const sized = (left: PullRequestEntry, right: PullRequestEntry) =>
      entrySize(right) - entrySize(left);
    return entries.toSorted(
      (left, right) =>
        (sort === "largest" ? sized(left, right) : sized(right, left)) ||
        byUpdatedAtDesc(left, right),
    );
  }
  return entries.toSorted(byUpdatedAtDesc);
}

/** How each sort reads in the Sort menu, in the order it is offered. */
export const PULL_REQUEST_SORT_LABELS: Readonly<Record<PullRequestSort, string>> = {
  readiness: "Merge readiness",
  updated: "Recently updated",
  newest: "Newest",
  oldest: "Oldest",
  largest: "Largest",
  smallest: "Smallest",
};

/** One narrowing, as a line of text and the filters without it. */
export interface PullRequestFilterChip {
  readonly id: string;
  readonly label: string;
  readonly next: PullRequestFilters;
}

const DRAFT_CHIP_WORDS: Readonly<Record<Exclude<PullRequestDraftFilter, "any">, string>> = {
  only: "Drafts only",
  hide: "No drafts",
};

const REVIEW_CHIP_WORDS: Readonly<Record<Exclude<PullRequestReviewFilter, "any">, string>> = {
  approved: "Approved",
  "changes-requested": "Changes requested",
  "review-required": "Review required",
  none: "No reviews",
};

const CHECKS_CHIP_WORDS: Readonly<Record<Exclude<PullRequestChecksFilter, "any">, string>> = {
  passing: "Checks passing",
  failing: "Checks failing",
  running: "Checks running",
};

/** How each involvement reads, as a menu line and as a chip. */
export const PULL_REQUEST_INVOLVEMENT_WORDS: Readonly<
  Record<PullRequestInvolvementFilter, string>
> = {
  all: "All",
  "needs-you": "Needs you",
  yours: "Yours",
  incoming: "Incoming",
  contributions: "Contributions",
  elsewhere: "Elsewhere",
};

/**
 * Every narrowing in force, each carrying the filters it would leave behind.
 * The page can then render one row of removable chips without knowing how any
 * single filter is spelled.
 */
export function pullRequestFilterChips(
  filters: PullRequestFilters,
  /** What the chosen project is called; the key stands in until the rows arrive. */
  projectLabel?: string,
): readonly PullRequestFilterChip[] {
  const chips: PullRequestFilterChip[] = [];
  if (filters.involvement !== "all") {
    chips.push({
      id: "involvement",
      label: PULL_REQUEST_INVOLVEMENT_WORDS[filters.involvement],
      next: { ...filters, involvement: "all" },
    });
  }
  const author = filters.author.trim();
  if (author.length > 0) {
    chips.push({ id: "author", label: `Author: ${author}`, next: { ...filters, author: "" } });
  }
  for (const [index, name] of parseNameList(filters.labels).entries()) {
    chips.push({
      id: `label:${name}`,
      label: `Label: ${name}`,
      next: { ...filters, labels: withoutNameAt(filters.labels, index) },
    });
  }
  const project = filters.project.trim();
  if (project.length > 0) {
    chips.push({
      id: "project",
      label: `Project: ${projectLabel ?? project}`,
      next: { ...filters, project: "" },
    });
  }
  if (filters.draft !== "any") {
    chips.push({
      id: "draft",
      label: DRAFT_CHIP_WORDS[filters.draft],
      next: { ...filters, draft: "any" },
    });
  }
  if (filters.review !== "any") {
    chips.push({
      id: "review",
      label: REVIEW_CHIP_WORDS[filters.review],
      next: { ...filters, review: "any" },
    });
  }
  if (filters.checks !== "any") {
    chips.push({
      id: "checks",
      label: CHECKS_CHIP_WORDS[filters.checks],
      next: { ...filters, checks: "any" },
    });
  }
  return chips;
}

/**
 * A label's own colour, or nothing when the host did not give one we can
 * paint with. Hosts spell it as six hexadecimal characters, sometimes with the
 * `#` and sometimes without; anything else is not worth guessing at, and the
 * dot falls back to the muted fill it already wears.
 */
export function pullRequestLabelColor(color: string | null | undefined): string | null {
  const hex = color?.replace(/^#/u, "") ?? "";
  return /^[0-9a-f]{6}$/iu.test(hex) ? `#${hex}` : null;
}

/**
 * The words for a row whose branch no longer merges, or null when it does. A
 * draft is not ready to merge in the first place, so it says draft instead,
 * and a merged or closed row has nothing left to conflict with.
 */
export function pullRequestConflictLabel(entry: PullRequestEntry): string | null {
  return entry.state === "open" && !entry.isDraft && entry.mergeability === "conflicting"
    ? `Conflicts with ${entry.baseBranch}`
    : null;
}

function hasMergeQueue(entry: Pick<PullRequestEntry, "mergeQueueStatus">): boolean {
  return entry.mergeQueueStatus !== undefined && entry.mergeQueueStatus !== "disabled";
}

/** A queue checks the combined result even when GitHub reports the head as behind. */
export function pullRequestMergeAlert(
  entry: Pick<
    PullRequestEntry,
    | "state"
    | "isDraft"
    | "mergeability"
    | "mergeGate"
    | "needsBranchUpdate"
    | "mergeQueueStatus"
    | "autoMergeEnabled"
  >,
): "Update branch" | "Queue failed" | "Missing checks" | null {
  if (entry.state !== "open" || entry.isDraft || entry.mergeability === "conflicting") return null;
  if (entry.mergeQueueStatus === "failed" && !entry.autoMergeEnabled) return "Queue failed";
  if (entry.mergeQueueStatus === "missing-checks") return "Missing checks";
  if (hasMergeQueue(entry)) return null;
  return entry.needsBranchUpdate === true || entry.mergeGate === "behind" ? "Update branch" : null;
}

/**
 * Quiet indicator for a row blocked by branch rules when no other row icon
 * (conflicts, failing/running checks, review needed, or branch update) already
 * explains why it cannot merge.
 */
export function pullRequestBlockedLabel(
  entry: Pick<
    PullRequestEntry,
    | "state"
    | "isDraft"
    | "mergeability"
    | "mergeGate"
    | "needsBranchUpdate"
    | "mergeQueueStatus"
    | "autoMergeEnabled"
    | "checksState"
    | "reviewDecision"
  >,
): string | null {
  return entry.state === "open" &&
    !entry.isDraft &&
    entry.mergeability !== "conflicting" &&
    pullRequestMergeAlert(entry) === null &&
    entry.mergeQueueStatus !== "queued" &&
    entry.mergeGate === "blocked" &&
    entry.checksState !== "failure" &&
    entry.checksState !== "pending" &&
    entry.reviewDecision !== "changes-requested" &&
    entry.reviewDecision !== "review-required"
    ? "Blocked"
    : null;
}

/**
 * The word for a row the host will merge on its own, or null where it will
 * not. Only an open row can still be armed: the host drops the instruction the
 * moment the pull request settles, and a draft cannot be armed at all.
 */
export function pullRequestAutoMergeLabel(
  entry: Pick<PullRequestEntry, "state" | "isDraft" | "autoMergeEnabled">,
): string | null {
  return entry.state === "open" && !entry.isDraft && entry.autoMergeEnabled === true
    ? "Auto-merge"
    : null;
}

/** One author the loaded rows have seen, and how many of them they wrote. */
export interface PullRequestAuthorFacet {
  readonly login: string;
  readonly avatarUrl: string | null;
  readonly count: number;
}

/**
 * The logins worth offering as an author filter, busiest first. Built from the
 * rows the page already holds, so opening the menu never costs a read; the
 * chosen author is kept even when this tab carries none of their work.
 */
export function pullRequestAuthorFacets(
  entries: readonly PullRequestEntry[],
): readonly PullRequestAuthorFacet[] {
  const byLogin = new Map<string, { login: string; avatarUrl: string | null; count: number }>();
  for (const entry of entries) {
    const author = entry.author;
    if (!author) continue;
    const seen = byLogin.get(author.login.toLowerCase());
    if (seen) {
      seen.count += 1;
      seen.avatarUrl ??= author.avatarUrl;
    } else {
      byLogin.set(author.login.toLowerCase(), {
        login: author.login,
        avatarUrl: author.avatarUrl,
        count: 1,
      });
    }
  }
  return [...byLogin.values()].toSorted(
    (left, right) => right.count - left.count || left.login.localeCompare(right.login),
  );
}

/** One label the loaded rows have seen, with the colour the host paints it. */
export interface PullRequestLabelFacet {
  readonly name: string;
  readonly color: string | null;
  readonly count: number;
}

/** The labels worth offering, most used first. */
export function pullRequestLabelFacets(
  entries: readonly PullRequestEntry[],
): readonly PullRequestLabelFacet[] {
  const byName = new Map<string, { name: string; color: string | null; count: number }>();
  for (const entry of entries) {
    for (const label of entry.labels) {
      const seen = byName.get(label.name.toLowerCase());
      if (seen) {
        seen.count += 1;
        seen.color ??= label.color;
      } else {
        byName.set(label.name.toLowerCase(), { name: label.name, color: label.color, count: 1 });
      }
    }
  }
  return [...byName.values()].toSorted(
    (left, right) => right.count - left.count || left.name.localeCompare(right.name),
  );
}

/** One project with pull requests in it, as the Project filter names it. */
export interface PullRequestProjectFacet {
  readonly key: string;
  readonly label: string;
  readonly count: number;
}

/**
 * A project across environments: two computers can hold the same project id,
 * and they are not the same checkout.
 */
export function pullRequestProjectKey(entry: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}): string {
  return `${entry.environmentId}:${entry.projectId}`;
}

/**
 * The projects the loaded rows came from, alphabetically. A pull request the
 * user authored somewhere outside the workspace is left out: the project on it
 * is only the checkout whose host answered the search, so filing it under that
 * project would put strangers' repositories inside it.
 */
export function pullRequestProjectFacets(
  entries: readonly PullRequestEntry[],
): readonly PullRequestProjectFacet[] {
  const byKey = new Map<string, { key: string; label: string; count: number }>();
  for (const entry of entries) {
    if (entry.origin === "authored") {
      continue;
    }
    const key = pullRequestProjectKey(entry);
    const seen = byKey.get(key);
    if (seen) {
      seen.count += 1;
    } else {
      byKey.set(key, { key, label: entry.projectTitle, count: 1 });
    }
  }
  return [...byKey.values()].toSorted((left, right) => compareNames(left.label, right.label));
}

/** The field with one of its names lifted out, respelled as a plain list. */
function withoutNameAt(value: string, index: number): string {
  return parseNameList(value)
    .filter((_, position) => position !== index)
    .join(", ");
}

/**
 * The labels field with one name added or taken out, which is what a checklist
 * of labels writes back. Names are compared the way the filter reads them, so
 * a differently cased label never lands in the list twice.
 */
export function togglePullRequestLabel(value: string, name: string): string {
  const names = parseNameList(value);
  const target = name.trim().toLowerCase();
  return names.includes(target)
    ? names.filter((entry) => entry !== target).join(", ")
    : [...names, target].join(", ");
}

/** Whether the labels field already asks for this name. */
export function hasPullRequestLabel(value: string, name: string): boolean {
  return parseNameList(value).includes(name.trim().toLowerCase());
}

function entryHaystack(entry: PullRequestEntry): string {
  return [
    entry.title,
    `#${entry.number}`,
    String(entry.number),
    entry.author?.login ?? "",
    entry.headBranch,
    pullRequestEntryHost(entry),
    entry.repository,
    ...entry.labels.map((label) => label.name),
  ]
    .join(" ")
    .toLowerCase();
}

/**
 * Which optional columns the second line earns. A repository or an environment
 * name is only worth the space when the list actually spans more than one.
 */
export function resolvePullRequestListSpan(entries: readonly PullRequestEntry[]): {
  readonly multipleRepositories: boolean;
  readonly multipleEnvironments: boolean;
  readonly multipleHosts: boolean;
} {
  const repositories = new Set<string>();
  const environments = new Set<EnvironmentId>();
  const hosts = new Set<string>();
  for (const entry of entries) {
    repositories.add(pullRequestRepositoryScope(entry));
    environments.add(entry.environmentId);
    hosts.add(pullRequestEntryHost(entry));
  }
  return {
    multipleRepositories: repositories.size > 1,
    multipleEnvironments: environments.size > 1,
    multipleHosts: hosts.size > 1,
  };
}

/** Whether any workspace project sits on a host we can list pull requests from. */
export function hasPullRequestProject(projects: readonly Project[]): boolean {
  return projects.some((project) => projectRepository(project) !== null);
}

/**
 * True when nothing came back and every project failed for a reason the user
 * fixes by signing the server's own tool in, which is a different page from an
 * empty list.
 */
export function requiresHostSignIn(input: {
  readonly entries: readonly PullRequestEntry[];
  readonly failures: readonly PullRequestProjectFailure[];
}): boolean {
  return (
    input.entries.length === 0 &&
    input.failures.length > 0 &&
    input.failures.every(
      (failure) => failure.reason === "missing-tool" || failure.reason === "unauthenticated",
    )
  );
}

/**
 * The one host every failing project sits on, so the sign-in page can name the
 * tool to sign in with. Null when the failures span more than one host, or when
 * no project answers for them, which leaves the copy speaking generally.
 */
export function resolveSignInHost(input: {
  readonly failures: readonly PullRequestProjectFailure[];
  readonly projects: readonly Project[];
}): SourceControlProviderKind | null {
  const byKey = new Map(
    input.projects.map((project) => [`${project.environmentId}:${project.id}`, project]),
  );
  const hosts = new Set<SourceControlProviderKind>();
  for (const failure of input.failures) {
    const project = byKey.get(`${failure.environmentId}:${failure.projectId}`);
    const host = project === undefined ? null : projectProviderKind(project);
    if (host === null) {
      return null;
    }
    hosts.add(host);
  }
  return hosts.size === 1 ? ([...hosts][0] ?? null) : null;
}

/** The one-line reading of a check rollup, and which rows still deserve a row. */
export interface PullRequestChecksSummary {
  readonly total: number;
  readonly failing: number;
  readonly pending: number;
  /** Required checks that have not reported yet (a subset of `pending`). */
  readonly expected: number;
  readonly passing: number;
  readonly skipped: number;
  /** Failures first, then running, then expected required checks: the rows worth listing on their own. */
  readonly attention: readonly PullRequestCheck[];
  readonly state: "failure" | "pending" | "success" | "none";
}

/**
 * Collapses a check list to its counts. A run with sixteen green checks is one
 * line; a run with one red one is that row and one line. The summary mirrors
 * the list decoder's rollup rule: any failure outranks running/expected, which
 * outranks passing.
 */
export function summarizePullRequestChecks(
  checks: readonly PullRequestCheck[],
): PullRequestChecksSummary {
  let failing = 0;
  let pending = 0;
  let expected = 0;
  let passing = 0;
  let skipped = 0;
  for (const check of checks) {
    switch (check.status) {
      case "failure":
        failing += 1;
        break;
      case "pending":
        pending += 1;
        if (check.expected === true) {
          expected += 1;
        }
        break;
      case "success":
        passing += 1;
        break;
      case "skipped":
        skipped += 1;
        break;
    }
  }
  const attention = [
    ...checks.filter((check) => check.status === "failure"),
    ...checks.filter((check) => check.status === "pending" && check.expected !== true),
    ...checks.filter((check) => check.status === "pending" && check.expected === true),
  ];
  return {
    total: checks.length,
    failing,
    pending,
    expected,
    passing,
    skipped,
    attention,
    state:
      checks.length === 0 ? "none" : failing > 0 ? "failure" : pending > 0 ? "pending" : "success",
  };
}

/** "2 failing, 3 running, 1 expected, 11 passed" and so on; only the non-zero parts. */
export function formatPullRequestChecksSummary(summary: PullRequestChecksSummary): string {
  const running = summary.pending - summary.expected;
  const parts = [
    summary.failing > 0 ? `${summary.failing} failing` : null,
    running > 0 ? `${running} running` : null,
    summary.expected > 0 ? `${summary.expected} expected` : null,
    summary.passing > 0 ? `${summary.passing} passed` : null,
    summary.skipped > 0 ? `${summary.skipped} skipped` : null,
  ].filter((part) => part !== null);
  return parts.length === 0 ? "No checks reported." : parts.join(", ");
}

/**
 * The check rollup in one phrase, for the header's tab strip: what is wrong if
 * anything is, and otherwise how far along the run is. Failures outrank running
 * and expected checks the way the glyph beside it does, and skipped checks
 * count towards the total without ever being the thing the phrase is about.
 */
export function formatPullRequestChecksHeadline(summary: PullRequestChecksSummary): string {
  if (summary.total === 0) {
    return "No checks reported";
  }
  if (summary.failing > 0) {
    return `${summary.failing} of ${summary.total} failing`;
  }
  const running = summary.pending - summary.expected;
  if (running > 0) {
    return `${running} of ${summary.total} running`;
  }
  if (summary.expected > 0) {
    return `${summary.expected} of ${summary.total} expected`;
  }
  return summary.passing === summary.total
    ? "All checks passed"
    : `${summary.passing} of ${summary.total} passing`;
}

/** How each merge method reads in a menu item and in the confirm dialog. */
export const PULL_REQUEST_MERGE_METHOD_LABELS: Readonly<Record<PullRequestMergeMethod, string>> = {
  merge: "Create a merge commit",
  squash: "Squash and merge",
  rebase: "Rebase and merge",
};

/** The one word the Merge button itself wears for each method. */
export const PULL_REQUEST_MERGE_METHOD_WORDS: Readonly<Record<PullRequestMergeMethod, string>> = {
  merge: "Merge",
  squash: "Squash",
  rebase: "Rebase",
};

/**
 * The method the Merge button runs without being asked: the one last used on
 * this repository while the repository still allows it, the way the host's own
 * site remembers a choice. Before any choice, the repository lists what it
 * allows in its own order and the first one is its default; a host that reports
 * nothing still gets a plain merge offered, and refuses it itself if it really
 * is off.
 */
export function resolveDefaultMergeMethod(
  mergeMethods: readonly PullRequestMergeMethod[],
  remembered: PullRequestMergeMethod | null = null,
): PullRequestMergeMethod {
  if (remembered !== null && mergeMethods.includes(remembered)) {
    return remembered;
  }
  return mergeMethods[0] ?? "merge";
}

/**
 * Why merging is off the table right now, or null when it is available. Every
 * answer is something the user fixes elsewhere or waits out, so the button
 * stays visible and says what is in the way rather than disappearing. The
 * host's own gate comes last: a draft or a conflict is the more useful thing
 * to say when both hold.
 */
export function resolvePullRequestMergeBlock(
  detail: Pick<PullRequestDetail, "mergeability" | "isDraft"> &
    Partial<
      Pick<
        PullRequestDetail,
        | "mergeGate"
        | "mergeQueue"
        | "checks"
        | "reviewDecision"
        | "baseComparison"
        | "requiresUpToDateBranch"
        | "requiresConversationResolution"
        | "unresolvedThreadCount"
      >
    >,
  options?: { readonly unresolvedThreadCount?: number },
): string | null {
  if (detail.isDraft) {
    return "Mark as ready first";
  }
  if (detail.mergeability === "conflicting") {
    return "Resolve the conflicts first";
  }
  if (detail.mergeGate === "behind" && detail.mergeQueue === undefined) {
    return "Update the branch first";
  }
  if (detail.mergeGate === "blocked" || detail.mergeGate === "behind") {
    const summary = summarizePullRequestChecks(detail.checks ?? []);
    const running = summary.pending - summary.expected;
    if (running > 0) {
      return running === 1 ? "Waiting on 1 check" : `Waiting on ${running} checks`;
    }
    if (summary.failing > 0) {
      return summary.failing === 1 ? "A check failed" : "Checks failed";
    }
    if (pullRequestRequiresBranchUpdate(detail)) {
      return "Update the branch first";
    }
    if (summary.expected > 0) {
      return summary.expected === 1
        ? "Waiting on 1 required check"
        : `Waiting on ${summary.expected} required checks`;
    }
    const unresolved = options?.unresolvedThreadCount ?? detail.unresolvedThreadCount ?? 0;
    if (detail.requiresConversationResolution === true && unresolved > 0) {
      return unresolved === 1
        ? "Resolve 1 review conversation first"
        : `Resolve ${unresolved} review conversations first`;
    }
    if (
      detail.reviewDecision === "review-required" ||
      detail.reviewDecision === "changes-requested"
    ) {
      return "Needs an approving review";
    }
    return detail.mergeGate === "behind" ? null : "Blocked by branch rules";
  }
  return null;
}

/**
 * Why "Merge when ready" is off the table right now, or null when it is
 * available. Only the two things a merge queue cannot fix for itself: the queue
 * builds its own merge on top of the latest base, so a branch that is behind or
 * waiting on a rule is exactly what it is for.
 */
export function resolveMergeWhenReadyBlock(
  detail: Pick<PullRequestDetail, "mergeability" | "isDraft">,
): string | null {
  if (detail.isDraft) {
    return "Mark as ready first";
  }
  if (detail.mergeability === "conflicting") {
    return "Resolve the conflicts first";
  }
  return null;
}

/** Auto-merge is unnecessary when GitHub or GitLab reports the merge gate is already clear. */
export function resolvePullRequestAutoMergeBlock(detail: PullRequestDetail): string | null {
  const block = resolveMergeWhenReadyBlock(detail);
  if (block !== null) {
    return block;
  }
  if (
    (detail.provider === "github" || detail.provider === "gitlab") &&
    detail.mergeQueue === undefined &&
    detail.mergeGate === "clear"
  ) {
    return detail.provider === "gitlab"
      ? "This merge request can merge right now. Use Merge instead."
      : "This pull request can merge right now. Use Merge instead.";
  }
  return null;
}

/** `1` reads as first and needs no ordinal; the rest are 2nd, 3rd, 4th… */
function englishOrdinal(value: number): string {
  const remainderOfTen = value % 10;
  const remainderOfHundred = value % 100;
  if (remainderOfTen === 1 && remainderOfHundred !== 11) {
    return `${value}st`;
  }
  if (remainderOfTen === 2 && remainderOfHundred !== 12) {
    return `${value}nd`;
  }
  if (remainderOfTen === 3 && remainderOfHundred !== 13) {
    return `${value}rd`;
  }
  return `${value}th`;
}

/**
 * The header's word for a pull request whose base runs a merge queue, or null
 * where there is nothing to say. Queued leads with where it stands, since that
 * is the only part that moves; armed says what it is waiting to do. One the
 * queue gave back after its own run failed says so, as a failure, until
 * something is set to queue it again. Outside a queue this says nothing and
 * the plain auto-merge word stands.
 */
export function pullRequestMergeQueueLabel(
  detail: Pick<PullRequestDetail, "mergeQueue" | "autoMergeEnabled" | "baseBranch">,
): { readonly label: string; readonly tooltip: string; readonly failed: boolean } | null {
  if (detail.mergeQueue === undefined) {
    return null;
  }
  const position = detail.mergeQueue.position;
  if (position !== null) {
    return {
      label: position <= 1 ? "Queued" : `Queued, ${englishOrdinal(position)}`,
      tooltip: `In the merge queue for ${detail.baseBranch}`,
      failed: false,
    };
  }
  if (detail.autoMergeEnabled === true) {
    return {
      label: "Merge when ready",
      tooltip: "Joins the merge queue once every requirement passes",
      failed: false,
    };
  }
  const removal = detail.mergeQueue.removal;
  if (removal === undefined) {
    return null;
  }
  const failedNames = removal.failedChecks.map((check) => check.name);
  return {
    label: "Queue failed",
    tooltip:
      failedNames.length === 0
        ? "The merge queue took it out after a check failed"
        : `The merge queue took it out after ${failedNames.join(", ")} failed`,
    failed: true,
  };
}

/**
 * The prompt a review comment becomes when it is handed to the thread working
 * the branch. The comment is quoted rather than restated, so the agent reads
 * the reviewer's own words and the user still sends it themselves.
 */
export function buildReviewCommentHandoff(input: {
  readonly number: number;
  readonly author: string | null;
  readonly body: string;
}): string {
  const by = input.author === null ? "" : ` by ${input.author}`;
  return `Address this review comment on pull request #${input.number}.\n\nReview comment${by}:\n${quotePullRequestBody(input.body)}`;
}

/**
 * A hand-off never overwrites what the user was already typing: it lands under
 * their draft, separated by a blank line. A second hand-off into the same
 * composer replaces the first one's words and only those, so pressing two
 * actions in a row leaves one prompt rather than two stacked ones.
 */
export function appendHandoffToDraft(
  existingPrompt: string,
  handoff: string,
  previousHandoff?: string,
): string {
  const existing =
    previousHandoff === undefined || previousHandoff.length === 0
      ? existingPrompt.trimEnd()
      : withoutHandoff(existingPrompt, previousHandoff);
  return existing.length === 0 ? handoff : `${existing}\n\n${handoff}`;
}

/** The draft with one hand-off lifted out, leaving the user's words joined up. */
function withoutHandoff(prompt: string, handoff: string): string {
  const index = prompt.lastIndexOf(handoff);
  if (index < 0) {
    return prompt.trimEnd();
  }
  const before = prompt.slice(0, index).trimEnd();
  const after = prompt.slice(index + handoff.length).trim();
  if (before.length === 0) return after;
  if (after.length === 0) return before;
  return `${before}\n\n${after}`;
}

/** The picker's order, which is the host's: the two verdicts first, then the rest. */
export const PULL_REQUEST_REACTION_ORDER: readonly PullRequestReactionContent[] = [
  "thumbs-up",
  "thumbs-down",
  "laugh",
  "hooray",
  "confused",
  "heart",
  "rocket",
  "eyes",
];

const REACTION_EMOJI: Readonly<Record<PullRequestReactionContent, string>> = {
  "thumbs-up": "\u{1F44D}",
  "thumbs-down": "\u{1F44E}",
  laugh: "\u{1F604}",
  hooray: "\u{1F389}",
  confused: "\u{1F615}",
  heart: "❤️",
  rocket: "\u{1F680}",
  eyes: "\u{1F440}",
};

/** The spoken name, which is what a screen reader reads out instead of the glyph. */
const REACTION_NAME: Readonly<Record<PullRequestReactionContent, string>> = {
  "thumbs-up": "thumbs up",
  "thumbs-down": "thumbs down",
  laugh: "laugh",
  hooray: "hooray",
  confused: "confused",
  heart: "heart",
  rocket: "rocket",
  eyes: "eyes",
};

export function pullRequestReactionEmoji(content: PullRequestReactionContent): string {
  return REACTION_EMOJI[content];
}

export function pullRequestReactionName(content: PullRequestReactionContent): string {
  return REACTION_NAME[content];
}

/**
 * The bar as it should read while a press is still in flight. Re-reading a
 * pull request takes seconds, and a chip that does not move until then reads
 * as a press that did nothing; a failed press drops its entry, so the host's
 * own counts come back.
 */
export function applyPendingPullRequestReactions(
  reactions: readonly PullRequestReaction[],
  pending: ReadonlyMap<PullRequestReactionContent, boolean>,
): readonly PullRequestReaction[] {
  if (pending.size === 0) {
    return reactions;
  }
  const byContent = new Map(reactions.map((reaction) => [reaction.content, reaction] as const));
  for (const [content, reacted] of pending) {
    const current = byContent.get(content);
    if (current === undefined) {
      if (reacted) {
        byContent.set(content, { content, count: 1, viewerReacted: true });
      }
      continue;
    }
    if (current.viewerReacted === reacted) continue;
    const count = current.count + (reacted ? 1 : -1);
    if (count <= 0) {
      byContent.delete(content);
    } else {
      byContent.set(content, { ...current, count, viewerReacted: reacted });
    }
  }
  return PULL_REQUEST_REACTION_ORDER.flatMap((content) => byContent.get(content) ?? []);
}

/**
 * The hunk geometry a line position needs, and nothing else. A parsed
 * `FileDiffMetadata` satisfies it, so the viewer's files go straight in while
 * this stays testable without one.
 */
export type PullRequestDiffSegment =
  | { readonly type: "context"; readonly lines: number }
  | { readonly type: "change"; readonly deletions: number; readonly additions: number };

export interface PullRequestDiffHunk {
  /** The first line number this hunk covers in the old file. */
  readonly deletionStart: number;
  /** The first line number this hunk covers in the new file. */
  readonly additionStart: number;
  readonly hunkContent: readonly PullRequestDiffSegment[];
}

export interface PullRequestDiffFile {
  readonly hunks: readonly PullRequestDiffHunk[];
}

/** One rendered row of a diff: what it is, and its number on each side. */
interface PullRequestDiffRow {
  readonly change: "context" | "added" | "deleted";
  readonly oldLine: number | null;
  readonly newLine: number | null;
}

/**
 * Every row the patch draws, in order. A context row counts on both sides, an
 * added row only in the new file and a deleted row only in the old one, which
 * is what decides whether a remark has a side to choose.
 */
function* readPullRequestDiffRows(fileDiff: PullRequestDiffFile): Generator<PullRequestDiffRow> {
  for (const hunk of fileDiff.hunks) {
    let oldLine = hunk.deletionStart;
    let newLine = hunk.additionStart;
    for (const segment of hunk.hunkContent) {
      if (segment.type === "context") {
        for (let index = 0; index < segment.lines; index += 1) {
          yield { change: "context", oldLine, newLine };
          oldLine += 1;
          newLine += 1;
        }
        continue;
      }
      for (let index = 0; index < segment.deletions; index += 1) {
        yield { change: "deleted", oldLine, newLine: null };
        oldLine += 1;
      }
      for (let index = 0; index < segment.additions; index += 1) {
        yield { change: "added", oldLine: null, newLine };
        newLine += 1;
      }
    }
  }
}

/**
 * Where a line comment hangs, from the line the reader marked and the side it
 * was marked on. Null when that line is not drawn at all: a conversation under
 * a hunk the host withheld has no row to be pinned to, however much its file
 * looks like a match.
 */
export function resolvePullRequestReviewPosition(
  fileDiff: PullRequestDiffFile,
  lineNumber: number,
  side: PullRequestDiffSide,
): PullRequestReviewPosition | null {
  for (const row of readPullRequestDiffRows(fileDiff)) {
    const rowLine = side === "left" ? row.oldLine : row.newLine;
    if (rowLine !== lineNumber) continue;
    if (row.change === "added") {
      return row.newLine === null ? null : { kind: "added", newLine: row.newLine };
    }
    if (row.change === "deleted") {
      return row.oldLine === null ? null : { kind: "deleted", oldLine: row.oldLine };
    }
    return row.oldLine === null || row.newLine === null
      ? null
      : { kind: "context", oldLine: row.oldLine, newLine: row.newLine, side };
  }
  return null;
}

/** The line a position hangs on, and the side it hangs there from. */
export function pullRequestReviewPositionAnchor(position: PullRequestReviewPosition): {
  readonly line: number;
  readonly side: PullRequestDiffSide;
} {
  switch (position.kind) {
    case "added":
      return { line: position.newLine, side: "right" };
    case "deleted":
      return { line: position.oldLine, side: "left" };
    case "context":
      return {
        line: position.side === "left" ? position.oldLine : position.newLine,
        side: position.side,
      };
  }
}

/** "L12" for one line, "L12–L18" for a run of them. */
export function formatPullRequestLineRangeLabel(start: number, end: number): string {
  const first = Math.min(start, end);
  const last = Math.max(start, end);
  return first === last ? `L${first}` : `L${first}–L${last}`;
}

/** One entry on the timeline, whatever it happens to be. */
export interface PullRequestTimelineEvent {
  readonly id: string;
  readonly at: string;
  readonly kind: "opened" | "commit" | "comment" | "review" | "merged" | "closed";
  readonly actor: PullRequestActor | null;
  /** A commit's headline or a remark's words. Null where the row is only a fact. */
  readonly body: string | null;
  /** Whether `body` is markdown; a commit headline is not, and is not parsed as one. */
  readonly markdown: boolean;
  readonly url: string | null;
  /** Set on a review, which is the only entry that carries a verdict. */
  readonly reviewState: PullRequestReviewState | null;
  readonly reactions: readonly PullRequestReaction[];
  /** The file a remark was written on, for the ones pinned to a diff line. */
  readonly path: string | null;
  /** The line inside {@link path}, which an outdated conversation no longer has. */
  readonly line: number | null;
}

export type PullRequestTimelineRow =
  | { readonly kind: "event"; readonly event: PullRequestTimelineEvent }
  | { readonly kind: "comments"; readonly events: readonly PullRequestTimelineEvent[] };

/**
 * A verdict earns a row of its own. Whether the change was approved is the
 * question a reader opens the timeline with, and folding the answer into a
 * collapsed "9 comments" group hides it behind a press. A review that only
 * commented carries no verdict, so it reads as one of the comments.
 */
export function isPullRequestVerdict(state: PullRequestReviewState | null): boolean {
  return state === "approved" || state === "changes-requested";
}

/**
 * Everything that happened, newest first: opened, each commit, the
 * conversation on the pull request and on its diff lines, and how it ended.
 * Merged wins over closed, since a host sets both timestamps on a merge and
 * reporting "closed" would misstate it.
 */
export function buildPullRequestTimeline(
  detail: Pick<PullRequestDetail, "createdAt" | "author" | "mergedAt" | "closedAt" | "url">,
  activity: Pick<PullRequestActivity, "comments" | "commits" | "reviewThreads"> | null,
): readonly PullRequestTimelineEvent[] {
  const events: PullRequestTimelineEvent[] = [
    {
      id: "opened",
      at: detail.createdAt,
      kind: "opened",
      actor: detail.author,
      body: null,
      markdown: false,
      url: null,
      reviewState: null,
      reactions: [],
      path: null,
      line: null,
    },
    ...(activity?.commits ?? []).map((commit): PullRequestTimelineEvent => ({
      id: commit.oid,
      at: commit.committedDate,
      kind: "commit",
      actor:
        commit.authorLogin === null
          ? null
          : { login: commit.authorLogin, isBot: false, avatarUrl: null },
      body: commit.messageHeadline.trim().length > 0 ? commit.messageHeadline : null,
      markdown: false,
      url: `${detail.url}/commits/${commit.oid}`,
      reviewState: null,
      reactions: [],
      path: null,
      line: null,
    })),
    ...(activity?.comments ?? []).map((comment): PullRequestTimelineEvent => ({
      id: comment.id,
      at: comment.createdAt,
      kind: comment.kind === "review" ? "review" : "comment",
      actor: comment.author,
      body: comment.body.trim().length > 0 ? comment.body : null,
      markdown: true,
      url: comment.url,
      reviewState: comment.reviewState,
      reactions: comment.reactions,
      path: null,
      line: null,
    })),
    // A remark on a diff line is part of the same conversation, so the timeline
    // carries it too; where it was written rides along, because a line comment
    // read away from its line says nothing without it.
    ...(activity?.reviewThreads ?? []).flatMap((thread) =>
      thread.comments.map((comment): PullRequestTimelineEvent => ({
        id: comment.id,
        at: comment.createdAt,
        kind: "comment",
        actor: comment.author,
        body: comment.body.trim().length > 0 ? comment.body : null,
        markdown: true,
        url: comment.url,
        reviewState: null,
        reactions: comment.reactions,
        path: thread.path,
        line: thread.line,
      })),
    ),
    ...(detail.mergedAt === null
      ? []
      : [
          {
            id: "merged",
            at: detail.mergedAt,
            kind: "merged" as const,
            actor: null,
            body: null,
            markdown: false,
            url: null,
            reviewState: null,
            reactions: [],
            path: null,
            line: null,
          },
        ]),
    ...(detail.closedAt === null || detail.mergedAt !== null
      ? []
      : [
          {
            id: "closed",
            at: detail.closedAt,
            kind: "closed" as const,
            actor: null,
            body: null,
            markdown: false,
            url: null,
            reviewState: null,
            reactions: [],
            path: null,
            line: null,
          },
        ]),
  ];
  return events.toSorted((left, right) => Date.parse(right.at) - Date.parse(left.at));
}

/**
 * Consecutive remarks fold into one group. Commits, the lifecycle rows and the
 * verdicts stay first-class and split those groups, so expanding a
 * conversation never hides the work that happened between two review rounds.
 */
export function groupTimelineRows(
  events: readonly PullRequestTimelineEvent[],
): readonly PullRequestTimelineRow[] {
  const rows: PullRequestTimelineRow[] = [];
  for (const event of events) {
    const foldable =
      (event.kind === "comment" || event.kind === "review") &&
      !isPullRequestVerdict(event.reviewState);
    const last = rows.at(-1);
    if (foldable && last?.kind === "comments") {
      rows[rows.length - 1] = { kind: "comments", events: [...last.events, event] };
    } else if (foldable) {
      rows.push({ kind: "comments", events: [event] });
    } else {
      rows.push({ kind: "event", event });
    }
  }
  return rows;
}

/**
 * How far behind its base the branch is, or null when it is current or the
 * host could not say. The line sits under the meta with the update control.
 */
export function formatPullRequestBaseFreshness(
  detail: Pick<PullRequestDetail, "baseComparison" | "behindBy" | "baseBranch"> &
    Partial<Pick<PullRequestDetail, "mergeGate">>,
): string | null {
  if (detail.baseComparison !== "behind" && detail.mergeGate !== "behind") {
    return null;
  }
  // A host that will not say how far behind gets the bare fact rather than a
  // count it cannot fill in.
  if (detail.behindBy === null || detail.behindBy <= 0) {
    return `Behind ${detail.baseBranch}`;
  }
  return `Behind ${detail.baseBranch} by ${detail.behindBy} ${detail.behindBy === 1 ? "commit" : "commits"}`;
}

/**
 * The same fact as {@link formatPullRequestBaseFreshness}, short enough for the
 * branch line to carry it after the head branch. The line already names the
 * base, so this says only how far behind it the branch is.
 */
export function formatPullRequestBehindLabel(
  detail: Pick<PullRequestDetail, "baseComparison" | "behindBy"> &
    Partial<Pick<PullRequestDetail, "mergeGate">>,
): string | null {
  if (detail.baseComparison !== "behind" && detail.mergeGate !== "behind") {
    return null;
  }
  return detail.behindBy === null || detail.behindBy <= 0
    ? "behind"
    : `behind by ${detail.behindBy}`;
}

/** How each way of bringing a branch up to date reads in the update menu. */
export function pullRequestUpdateMethodLabel(
  method: PullRequestUpdateMethod,
  baseBranch: string,
): string {
  return method === "rebase" ? `Rebase onto ${baseBranch}` : `Merge ${baseBranch} in`;
}
