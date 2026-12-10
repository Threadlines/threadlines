import {
  PULL_REQUEST_SETTLED_LIST_LIMIT,
  type PullRequestEntryRelease,
  type PullRequestListState,
  type PullRequestReleaseChannel,
} from "@threadlines/contracts";

import type { Project } from "../../types";
import {
  projectRepositoryScope,
  pullRequestProjectKey,
  pullRequestRepositoryScope,
  type PullRequestEntry,
  type PullRequestFilters,
  type PullRequestReleaseTrack,
  type PullRequestSort,
} from "./pullRequests.logic";

/**
 * The tagged project the Merged tab is about, when it is about one: the user
 * picked it under Filters, or every workspace row came from it. Null on the
 * other tabs, across several projects, and for a project with no release tags
 * (or a server too old to read them), which keeps those lists as they were.
 */
export function resolveActivePullRequestReleaseTrack(input: {
  readonly state: PullRequestListState;
  readonly filters: PullRequestFilters;
  /** Every row the listing returned, before search or filters. */
  readonly entries: readonly PullRequestEntry[];
  readonly tracks: readonly PullRequestReleaseTrack[];
  /** Distinct remote repositories across workspace PR projects; >1 suppresses the single-project strip when unfiltered. */
  readonly workspaceRepositoryCount?: number;
}): PullRequestReleaseTrack | null {
  if (input.state !== "merged" || input.tracks.length === 0) return null;
  const chosen = input.filters.project.trim();
  if (chosen.length > 0) {
    return input.tracks.find((track) => pullRequestProjectKey(track) === chosen) ?? null;
  }
  if ((input.workspaceRepositoryCount ?? 0) > 1 || input.tracks.length > 1) {
    return null;
  }
  // Rows the viewer authored outside the workspace name the checkout their
  // host answered from, not a project of theirs, so they do not count.
  const projectKeys = new Set(
    input.entries.flatMap((entry) =>
      entry.origin === "authored" ? [] : [pullRequestProjectKey(entry)],
    ),
  );
  if (projectKeys.size > 1) return null;
  const [onlyKey] = projectKeys;
  if (onlyKey !== undefined) {
    return input.tracks.find((track) => pullRequestProjectKey(track) === onlyKey) ?? null;
  }
  return input.tracks.length === 1 ? (input.tracks[0] ?? null) : null;
}

/** The rows that belong to the track's project, whatever the search says. */
export function pullRequestReleaseProjectEntries(
  entries: readonly PullRequestEntry[],
  track: PullRequestReleaseTrack,
): readonly PullRequestEntry[] {
  const key = pullRequestProjectKey(track);
  return entries.filter(
    (entry) => entry.origin !== "authored" && pullRequestProjectKey(entry) === key,
  );
}

/** One tagged project backing the release summary, with its display name when known. */
export interface PullRequestReleaseSummaryTrack {
  readonly track: PullRequestReleaseTrack;
  readonly projectLabel?: string;
  /** Canonical host + repository scope when known, used to match rows across environments. */
  readonly repositoryScope?: string;
}

/**
 * Which tagged project(s) the release summary strip represents on the Merged
 * tab. Single covers a filtered project, a single-repo workspace, or an All
 * projects view where only one workspace repo publishes release tags.
 * Aggregate covers an All projects view with two or more tagged repos.
 */
export type PullRequestReleaseSummaryScope =
  | {
      readonly mode: "single";
      readonly track: PullRequestReleaseTrack;
      /** Present when a single tagged repo is summarized inside an All projects view. */
      readonly projectLabel?: string;
      readonly entries: readonly PullRequestEntry[];
    }
  | {
      readonly mode: "aggregate";
      readonly tracks: readonly PullRequestReleaseSummaryTrack[];
      readonly entries: readonly PullRequestEntry[];
    };

function workspaceEntriesForTrack(
  entries: readonly PullRequestEntry[],
  track: PullRequestReleaseTrack,
  repositoryScope?: string,
): readonly PullRequestEntry[] {
  const key = pullRequestProjectKey(track);
  return entries.filter(
    (entry) =>
      entry.origin !== "authored" &&
      (pullRequestProjectKey(entry) === key ||
        (repositoryScope !== undefined && pullRequestRepositoryScope(entry) === repositoryScope)),
  );
}

/**
 * Resolves the release summary strip for the Merged tab. Unlike
 * {@link resolveActivePullRequestReleaseTrack}, this still resolves in an All
 * projects view whenever at least one workspace project has release tags,
 * deduplicating shared repositories across Fleet environments.
 */
export function resolvePullRequestReleaseSummaryScope(input: {
  readonly state: PullRequestListState;
  readonly filters: PullRequestFilters;
  /** Every row the listing returned, before search or filters. */
  readonly entries: readonly PullRequestEntry[];
  readonly tracks: readonly PullRequestReleaseTrack[];
  readonly projects?: readonly Project[];
  /** Distinct remote repositories across workspace PR projects. */
  readonly workspaceRepositoryCount?: number;
}): PullRequestReleaseSummaryScope | null {
  if (input.state !== "merged" || input.tracks.length === 0) return null;

  const chosen = input.filters.project.trim();
  if (chosen.length > 0) {
    const track = input.tracks.find((candidate) => pullRequestProjectKey(candidate) === chosen);
    if (!track) return null;
    return {
      mode: "single",
      track,
      entries: pullRequestReleaseProjectEntries(input.entries, track),
    };
  }

  const activeTrack = resolveActivePullRequestReleaseTrack(input);
  if (activeTrack !== null) {
    return {
      mode: "single",
      track: activeTrack,
      entries: pullRequestReleaseProjectEntries(input.entries, activeTrack),
    };
  }

  const repoScopeByProjectKey = new Map<string, string>();
  const projectLabelByKey = new Map<string, string>();
  for (const project of input.projects ?? []) {
    const key = `${project.environmentId}:${project.id}`;
    const scope = projectRepositoryScope(project);
    if (scope !== null) repoScopeByProjectKey.set(key, scope);
    const trimmedName = project.name.trim();
    if (trimmedName.length > 0) projectLabelByKey.set(key, trimmedName);
  }
  const projectKeysWithEntries = new Set<string>();
  const workspaceRepoScopesInEntries = new Set<string>();
  for (const entry of input.entries) {
    if (entry.origin === "authored") continue;
    const key = pullRequestProjectKey(entry);
    const scope = pullRequestRepositoryScope(entry);
    projectKeysWithEntries.add(key);
    workspaceRepoScopesInEntries.add(scope);
    if (!repoScopeByProjectKey.has(key)) {
      repoScopeByProjectKey.set(key, scope);
    }
    const trimmedTitle = entry.projectTitle.trim();
    if (!projectLabelByKey.has(key) && trimmedTitle.length > 0) {
      projectLabelByKey.set(key, trimmedTitle);
    }
  }

  // Deduplicate tracks pointing at the same repository across environments,
  // preferring whichever checkout seated the merged rows so commit counts and
  // PR counts always agree.
  const tracksByScope = new Map<string, PullRequestReleaseTrack[]>();
  for (const track of input.tracks) {
    const key = pullRequestProjectKey(track);
    const scope = repoScopeByProjectKey.get(key) ?? key;
    const group = tracksByScope.get(scope);
    if (group) group.push(track);
    else tracksByScope.set(scope, [track]);
  }

  const deduped: PullRequestReleaseSummaryTrack[] = [];
  for (const group of tracksByScope.values()) {
    const chosenTrack =
      group.find((candidate) => projectKeysWithEntries.has(pullRequestProjectKey(candidate))) ??
      group[0];
    if (!chosenTrack) continue;
    const key = pullRequestProjectKey(chosenTrack);
    const repositoryScope = repoScopeByProjectKey.get(key);
    const projectLabel = projectLabelByKey.get(key);
    deduped.push({
      track: chosenTrack,
      ...(projectLabel === undefined ? {} : { projectLabel }),
      ...(repositoryScope === undefined ? {} : { repositoryScope }),
    });
  }

  if (deduped.length === 0) return null;
  if (deduped.length === 1) {
    const only = deduped[0]!;
    const hasMultipleRepositories =
      (input.workspaceRepositoryCount ?? 0) > 1 || workspaceRepoScopesInEntries.size > 1;
    const projectLabel = hasMultipleRepositories ? only.projectLabel : undefined;
    return {
      mode: "single",
      track: only.track,
      ...(projectLabel === undefined ? {} : { projectLabel }),
      entries: workspaceEntriesForTrack(input.entries, only.track, only.repositoryScope),
    };
  }

  const trackKeys = new Set(deduped.map((item) => pullRequestProjectKey(item.track)));
  const trackScopes = new Set(
    deduped.flatMap((item) => (item.repositoryScope === undefined ? [] : [item.repositoryScope])),
  );
  const summaryEntries = input.entries.filter(
    (entry) =>
      entry.origin !== "authored" &&
      (trackKeys.has(pullRequestProjectKey(entry)) ||
        trackScopes.has(pullRequestRepositoryScope(entry))),
  );
  return {
    mode: "aggregate",
    tracks: deduped,
    entries: summaryEntries,
  };
}

/** One line in a summary cell's tooltip breakdown. */
export interface PullRequestReleaseBucketDetail {
  readonly key: string;
  readonly label?: string;
  readonly text: string;
  /** Optional trailing note (for example, per-project PR count alongside a tag). */
  readonly trailing?: string;
  readonly mono?: boolean;
}

/** One cell of the release summary above the merged list. */
export interface PullRequestReleaseBucket {
  readonly channel: PullRequestReleaseChannel;
  readonly label: string;
  /** Merged pull requests in the loaded listing that sit in this bucket. */
  readonly count: number;
  /** Unreleased only: first-parent commits on the default branch(es) past the newest tag. */
  readonly commitCount?: number;
  /** Unreleased only: default branch name for a single-project bucket. */
  readonly defaultBranch?: string;
  /** Project name when one tagged project is shown inside an All projects view. */
  readonly projectLabel?: string;
  /** Number of tagged projects aggregated into this bucket when more than one contributes. */
  readonly projectCount?: number;
  /** The tag the bucket is measured against, when a single track backs this bucket. */
  readonly tag?: string;
  readonly taggedAt?: string;
  /** Optional tooltip lines breaking down the project(s) behind this bucket. */
  readonly tooltipLines?: readonly PullRequestReleaseBucketDetail[];
  /** Unreleased work piling up past what a release would usually carry. */
  readonly warn: boolean;
}

/** Unreleased pull requests at which the summary starts to say so in colour. */
export const PULL_REQUEST_UNRELEASED_WARN_COUNT = 5;

const RELEASE_BUCKET_LABELS: Readonly<Record<PullRequestReleaseChannel, string>> = {
  unreleased: "Unreleased",
  prerelease: "In prerelease",
  stable: "Latest stable",
};

/**
 * The summary's cells, newest first. Unreleased always; In prerelease only
 * while a prerelease sits ahead of the latest stable; Latest stable only once
 * there is one.
 */
export function pullRequestReleaseBuckets(
  track: PullRequestReleaseTrack,
  projectEntries: readonly PullRequestEntry[],
  options?: { readonly projectLabel?: string },
): readonly PullRequestReleaseBucket[] {
  const counts: Record<PullRequestReleaseChannel, number> = {
    unreleased: 0,
    prerelease: 0,
    stable: 0,
  };
  for (const entry of projectEntries) {
    if (entry.release) counts[entry.release.channel] += 1;
  }
  const projectLabel = options?.projectLabel;
  const trackKey = pullRequestProjectKey(track);
  const unreleasedText =
    track.unreleasedCommitCount <= 0
      ? `Nothing new on ${track.defaultBranch}`
      : `${plural(track.unreleasedCommitCount, "commit")} on ${track.defaultBranch}`;
  const buckets: PullRequestReleaseBucket[] = [
    {
      channel: "unreleased",
      label: RELEASE_BUCKET_LABELS.unreleased,
      count: counts.unreleased,
      commitCount: track.unreleasedCommitCount,
      defaultBranch: track.defaultBranch,
      ...(projectLabel === undefined
        ? {}
        : {
            projectLabel,
            tooltipLines: [{ key: trackKey, label: projectLabel, text: unreleasedText }],
          }),
      warn: counts.unreleased >= PULL_REQUEST_UNRELEASED_WARN_COUNT,
    },
  ];
  const newestPrerelease = track.prereleases[0];
  if (newestPrerelease) {
    buckets.push({
      channel: "prerelease",
      label: RELEASE_BUCKET_LABELS.prerelease,
      count: counts.prerelease,
      tag: newestPrerelease.tag,
      taggedAt: newestPrerelease.taggedAt,
      ...(projectLabel === undefined
        ? {}
        : {
            projectLabel,
            tooltipLines: [
              { key: trackKey, label: projectLabel, text: newestPrerelease.tag, mono: true },
            ],
          }),
      warn: false,
    });
  }
  if (track.latestStable) {
    buckets.push({
      channel: "stable",
      label: RELEASE_BUCKET_LABELS.stable,
      count: counts.stable,
      tag: track.latestStable.tag,
      taggedAt: track.latestStable.taggedAt,
      ...(projectLabel === undefined
        ? {}
        : {
            projectLabel,
            tooltipLines: [
              { key: trackKey, label: projectLabel, text: track.latestStable.tag, mono: true },
            ],
          }),
      warn: false,
    });
  }
  return buckets;
}

/**
 * Summary buckets for either a single tagged project or an aggregate All
 * projects summary across several tagged repositories.
 */
export function pullRequestReleaseSummaryBuckets(
  scope: PullRequestReleaseSummaryScope,
): readonly PullRequestReleaseBucket[] {
  if (scope.mode === "single") {
    return pullRequestReleaseBuckets(
      scope.track,
      scope.entries,
      scope.projectLabel === undefined ? undefined : { projectLabel: scope.projectLabel },
    );
  }

  const counts: Record<PullRequestReleaseChannel, number> = {
    unreleased: 0,
    prerelease: 0,
    stable: 0,
  };
  for (const entry of scope.entries) {
    if (entry.release) counts[entry.release.channel] += 1;
  }

  let totalUnreleasedCommits = 0;
  const unreleasedLines: PullRequestReleaseBucketDetail[] = [];
  for (const item of scope.tracks) {
    totalUnreleasedCommits += item.track.unreleasedCommitCount;
    const trackEntries = workspaceEntriesForTrack(scope.entries, item.track, item.repositoryScope);
    const unreleasedPrs = trackEntries.filter(
      (entry) => entry.release?.channel === "unreleased",
    ).length;
    const commitsText = plural(item.track.unreleasedCommitCount, "commit");
    unreleasedLines.push({
      key: pullRequestProjectKey(item.track),
      ...(item.projectLabel === undefined ? {} : { label: item.projectLabel }),
      text: `${plural(unreleasedPrs, "PR")} · ${commitsText}`,
    });
  }

  const buckets: PullRequestReleaseBucket[] = [
    {
      channel: "unreleased",
      label: RELEASE_BUCKET_LABELS.unreleased,
      count: counts.unreleased,
      commitCount: totalUnreleasedCommits,
      projectCount: scope.tracks.length,
      tooltipLines: unreleasedLines,
      warn: counts.unreleased >= PULL_REQUEST_UNRELEASED_WARN_COUNT,
    },
  ];

  const prereleaseTracks = scope.tracks.filter((item) => item.track.prereleases[0] !== undefined);
  if (prereleaseTracks.length === 1) {
    const only = prereleaseTracks[0]!;
    const newest = only.track.prereleases[0]!;
    buckets.push({
      channel: "prerelease",
      label: RELEASE_BUCKET_LABELS.prerelease,
      count: counts.prerelease,
      tag: newest.tag,
      taggedAt: newest.taggedAt,
      ...(only.projectLabel === undefined ? {} : { projectLabel: only.projectLabel }),
      tooltipLines: [
        {
          key: pullRequestProjectKey(only.track),
          ...(only.projectLabel === undefined ? {} : { label: only.projectLabel }),
          text: newest.tag,
          mono: true,
        },
      ],
      warn: false,
    });
  } else if (prereleaseTracks.length > 1) {
    buckets.push({
      channel: "prerelease",
      label: RELEASE_BUCKET_LABELS.prerelease,
      count: counts.prerelease,
      projectCount: prereleaseTracks.length,
      tooltipLines: prereleaseTracks.map((item) => {
        const trackPrereleaseCount = workspaceEntriesForTrack(
          scope.entries,
          item.track,
          item.repositoryScope,
        ).filter((entry) => entry.release?.channel === "prerelease").length;
        return {
          key: pullRequestProjectKey(item.track),
          ...(item.projectLabel === undefined ? {} : { label: item.projectLabel }),
          text: item.track.prereleases[0]!.tag,
          trailing: plural(trackPrereleaseCount, "PR"),
          mono: true,
        };
      }),
      warn: false,
    });
  }

  const stableTracks = scope.tracks.filter((item) => item.track.latestStable !== undefined);
  if (stableTracks.length === 1) {
    const only = stableTracks[0]!;
    const stable = only.track.latestStable!;
    buckets.push({
      channel: "stable",
      label: RELEASE_BUCKET_LABELS.stable,
      count: counts.stable,
      tag: stable.tag,
      taggedAt: stable.taggedAt,
      ...(only.projectLabel === undefined ? {} : { projectLabel: only.projectLabel }),
      tooltipLines: [
        {
          key: pullRequestProjectKey(only.track),
          ...(only.projectLabel === undefined ? {} : { label: only.projectLabel }),
          text: stable.tag,
          mono: true,
        },
      ],
      warn: false,
    });
  } else if (stableTracks.length > 1) {
    buckets.push({
      channel: "stable",
      label: RELEASE_BUCKET_LABELS.stable,
      count: counts.stable,
      projectCount: stableTracks.length,
      tooltipLines: stableTracks.map((item) => {
        const trackStableCount = workspaceEntriesForTrack(
          scope.entries,
          item.track,
          item.repositoryScope,
        ).filter((entry) => entry.release?.channel === "stable").length;
        return {
          key: pullRequestProjectKey(item.track),
          ...(item.projectLabel === undefined ? {} : { label: item.projectLabel }),
          text: item.track.latestStable!.tag,
          trailing: plural(trackStableCount, "PR"),
          mono: true,
        };
      }),
      warn: false,
    });
  }

  return buckets;
}

/**
 * The release bucket the list honours: the one in the filters, but only while
 * the summary offers it, so a bucket left in a link from another project or a
 * tag that has since gone never hides rows without a control to clear it.
 */
export function effectivePullRequestReleaseFilter(
  filters: PullRequestFilters,
  buckets: readonly PullRequestReleaseBucket[] | null,
): PullRequestReleaseChannel | undefined {
  const release = filters.release;
  if (release === undefined || buckets === null) return undefined;
  return buckets.some((bucket) => bucket.channel === release) ? release : undefined;
}

/**
 * Whether the merged list reads as a timeline under tag dividers. The sorts by
 * age of activity do; oldest first and the size sorts put rows out of release
 * order, so those keep a flat list with a word per row instead.
 */
export function isPullRequestReleaseTimelineSort(sort: PullRequestSort): boolean {
  return sort === "updated" || sort === "newest" || sort === "readiness";
}

/** What sits above a run of rows in the release timeline. */
export type PullRequestReleaseHeading =
  | {
      readonly kind: "tag";
      readonly channel: "prerelease" | "stable";
      readonly tag: string;
      readonly taggedAt: string | null;
    }
  | { readonly kind: "group"; readonly label: string };

export interface PullRequestReleaseSection {
  readonly id: string;
  /** Null for the unreleased rows at the top, which sit above every tag. */
  readonly heading: PullRequestReleaseHeading | null;
  /** One muted line under the heading, for what the rows alone cannot say. */
  readonly note: string | null;
  readonly entries: readonly PullRequestEntry[];
}

function settledAtMs(entry: PullRequestEntry): number {
  const parsed = Date.parse(entry.settledAt ?? entry.updatedAt);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Newest landing first by the commit it landed as, so an old pull request that
 * picked up a comment yesterday stays where it merged. A row the commit walk
 * did not reach falls back to when it merged, after the ones it did.
 */
function byLandingOrder(left: PullRequestEntry, right: PullRequestEntry): number {
  const leftIndex = left.release?.commitIndex;
  const rightIndex = right.release?.commitIndex;
  if (leftIndex !== undefined && rightIndex !== undefined && leftIndex !== rightIndex) {
    return leftIndex - rightIndex;
  }
  if (leftIndex !== undefined && rightIndex === undefined) return -1;
  if (leftIndex === undefined && rightIndex !== undefined) return 1;
  return settledAtMs(right) - settledAtMs(left);
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/**
 * "3 direct commits on main" when every merged PR fits in the listing, or a
 * plain commit note when the 30-row cap may have pushed unreleased PRs out.
 */
export function formatDirectCommitsNote(
  count: number,
  defaultBranch: string,
  loadedCount = 0,
): string {
  if (loadedCount >= PULL_REQUEST_SETTLED_LIST_LIMIT) {
    return `${plural(count, "commit")} on ${defaultBranch} since the last tag · none in the ${PULL_REQUEST_SETTLED_LIST_LIMIT} most recent merged pull requests`;
  }
  return `${plural(count, "direct commit")} on ${defaultBranch}`;
}

/**
 * Why the latest stable tag has no rows under it: it is older than every
 * merged pull request the listing carries.
 */
export function formatStableBeyondListNote(input: {
  readonly track: PullRequestReleaseTrack;
  readonly loadedCount: number;
}): string | null {
  const stable = input.track.latestStable;
  if (!stable) return null;
  const since = `${plural(stable.commitIndex, "commit")} since ${stable.tag}`;
  return input.loadedCount >= PULL_REQUEST_SETTLED_LIST_LIMIT
    ? `${since} · showing the ${PULL_REQUEST_SETTLED_LIST_LIMIT} most recent merged pull requests`
    : since;
}

/**
 * The merged list for one tagged project, cut by the tags its rows shipped in:
 * what has not shipped first, then each prerelease newest first, then the
 * latest stable, then rows that never land on the default branch. Every
 * prerelease with rows keeps its own section, open.
 *
 * `entries` is what the search and filters left; `projectEntries` is every
 * row of the project, which is what says whether an empty stretch is hidden
 * by the search or simply has no pull requests in it.
 */
export function buildPullRequestReleaseSections(input: {
  readonly track: PullRequestReleaseTrack;
  readonly entries: readonly PullRequestEntry[];
  readonly projectEntries: readonly PullRequestEntry[];
  /** The bucket in force; notes about other buckets stay out of a narrowed list. */
  readonly release?: PullRequestReleaseChannel;
}): readonly PullRequestReleaseSection[] {
  const { track } = input;
  const unreleased: PullRequestEntry[] = [];
  const prereleaseByTag = new Map<string, PullRequestEntry[]>();
  const untaggedPrerelease: PullRequestEntry[] = [];
  const stable: PullRequestEntry[] = [];
  const otherBranches: PullRequestEntry[] = [];
  const unplaced: PullRequestEntry[] = [];

  for (const entry of input.entries) {
    const release = entry.release;
    if (release === undefined) {
      if (entry.origin !== "authored" && entry.baseBranch !== track.defaultBranch) {
        otherBranches.push(entry);
      } else {
        unplaced.push(entry);
      }
      continue;
    }
    if (release.channel === "unreleased") {
      unreleased.push(entry);
    } else if (release.channel === "stable") {
      stable.push(entry);
    } else if (release.tag === undefined) {
      untaggedPrerelease.push(entry);
    } else {
      const rows = prereleaseByTag.get(release.tag);
      if (rows) rows.push(entry);
      else prereleaseByTag.set(release.tag, [entry]);
    }
  }

  const sections: PullRequestReleaseSection[] = [];
  const showsEverything = input.release === undefined;

  if (unreleased.length > 0) {
    sections.push({
      id: "unreleased",
      heading: null,
      note: null,
      entries: unreleased.toSorted(byLandingOrder),
    });
  } else if (
    showsEverything &&
    track.unreleasedCommitCount > 0 &&
    !input.projectEntries.some((entry) => entry.release?.channel === "unreleased")
  ) {
    // Work landed without a pull request (or before the listing reaches), so
    // the summary's commits would otherwise have nothing in the list to match.
    sections.push({
      id: "direct-commits",
      heading: null,
      note: formatDirectCommitsNote(
        track.unreleasedCommitCount,
        track.defaultBranch,
        input.projectEntries.length,
      ),
      entries: [],
    });
  }

  // Known prereleases in the track's own order (newest first), then any older
  // ones the walk did not reach, newest landing first.
  const knownTags = new Set(track.prereleases.map((prerelease) => prerelease.tag));
  for (const prerelease of track.prereleases) {
    const rows = prereleaseByTag.get(prerelease.tag);
    if (!rows || rows.length === 0) continue;
    sections.push({
      id: `prerelease:${prerelease.tag}`,
      heading: {
        kind: "tag",
        channel: "prerelease",
        tag: prerelease.tag,
        taggedAt: prerelease.taggedAt,
      },
      note: null,
      entries: rows.toSorted(byLandingOrder),
    });
  }
  const olderPrereleases = [...prereleaseByTag.entries()]
    .filter(([tag]) => !knownTags.has(tag))
    .map(([tag, rows]) => ({ tag, rows: rows.toSorted(byLandingOrder) }))
    .toSorted((left, right) => byLandingOrder(left.rows[0]!, right.rows[0]!));
  for (const { tag, rows } of olderPrereleases) {
    sections.push({
      id: `prerelease:${tag}`,
      heading: { kind: "tag", channel: "prerelease", tag, taggedAt: null },
      note: null,
      entries: rows,
    });
  }
  if (untaggedPrerelease.length > 0) {
    sections.push({
      id: "prerelease",
      heading: { kind: "group", label: "In prerelease" },
      note: null,
      entries: untaggedPrerelease.toSorted(byLandingOrder),
    });
  }

  const latestStable = track.latestStable;
  if (stable.length > 0) {
    const tag = latestStable?.tag ?? stable[0]?.release?.tag ?? "Stable";
    sections.push({
      id: "stable",
      heading: {
        kind: "tag",
        channel: "stable",
        tag,
        taggedAt: latestStable?.taggedAt ?? null,
      },
      note: null,
      entries: stable.toSorted(byLandingOrder),
    });
  } else if (
    latestStable &&
    showsEverything &&
    !input.projectEntries.some((entry) => entry.release?.channel === "stable")
  ) {
    // The latest stable tag is older than every row the listing carries, so
    // the divider stands alone with the count Git knows.
    sections.push({
      id: "stable",
      heading: {
        kind: "tag",
        channel: "stable",
        tag: latestStable.tag,
        taggedAt: latestStable.taggedAt,
      },
      note: formatStableBeyondListNote({
        track,
        loadedCount: input.projectEntries.length,
      }),
      entries: [],
    });
  }

  if (otherBranches.length > 0) {
    sections.push({
      id: "other-branches",
      heading: { kind: "group", label: "Other branches" },
      note: null,
      entries: otherBranches.toSorted((left, right) => settledAtMs(right) - settledAtMs(left)),
    });
  }
  if (unplaced.length > 0) {
    sections.push({
      id: "unplaced",
      heading: { kind: "group", label: "Not matched to a release" },
      note: null,
      entries: unplaced.toSorted((left, right) => settledAtMs(right) - settledAtMs(left)),
    });
  }
  return sections;
}

/**
 * What an empty bucket says in place of the list. A bucket the search or the
 * other filters emptied gets the usual line; one that is empty in the listing
 * itself says why, with the counts Git has.
 */
export function describeEmptyPullRequestReleaseBucket(input: {
  readonly release: PullRequestReleaseChannel;
  readonly track: PullRequestReleaseTrack;
  readonly projectEntries: readonly PullRequestEntry[];
}): string {
  const { track } = input;
  if (input.projectEntries.some((entry) => entry.release?.channel === input.release)) {
    return "No pull requests match.";
  }
  if (input.release === "unreleased") {
    if (track.unreleasedCommitCount <= 0) {
      return "Everything merged is in a release.";
    }
    const loaded = input.projectEntries.length;
    return loaded >= PULL_REQUEST_SETTLED_LIST_LIMIT
      ? `${plural(track.unreleasedCommitCount, "commit")} landed on ${track.defaultBranch} since the last tag, none in the ${PULL_REQUEST_SETTLED_LIST_LIMIT} most recent merged pull requests.`
      : `No unreleased pull requests. ${formatDirectCommitsNote(track.unreleasedCommitCount, track.defaultBranch, loaded)} since the last tag.`;
  }
  if (input.release === "prerelease") {
    return "No merged pull requests are waiting in a prerelease.";
  }
  const stable = track.latestStable;
  if (!stable) return "No pull requests match.";
  const loaded = input.projectEntries.length;
  const reach =
    loaded >= PULL_REQUEST_SETTLED_LIST_LIMIT
      ? `the ${PULL_REQUEST_SETTLED_LIST_LIMIT} most recent merged pull requests`
      : "every merged pull request listed";
  return `${stable.tag} is older than ${reach}. ${plural(stable.commitIndex, "commit")} landed on ${track.defaultBranch} since.`;
}

/**
 * What an empty bucket says in place of the list for either a single tagged
 * project or an aggregate All projects summary.
 */
export function describeEmptyPullRequestReleaseSummaryBucket(input: {
  readonly release: PullRequestReleaseChannel;
  readonly scope: PullRequestReleaseSummaryScope;
}): string {
  const { scope } = input;
  if (scope.mode === "single") {
    if (
      input.release === "unreleased" &&
      scope.projectLabel !== undefined &&
      !scope.entries.some((entry) => entry.release?.channel === "unreleased") &&
      scope.track.unreleasedCommitCount <= 0
    ) {
      return `Everything merged on ${scope.track.defaultBranch} in ${scope.projectLabel} is in a release.`;
    }
    return describeEmptyPullRequestReleaseBucket({
      release: input.release,
      track: scope.track,
      projectEntries: scope.entries,
    });
  }
  if (scope.entries.some((entry) => entry.release?.channel === input.release)) {
    return "No pull requests match.";
  }
  if (input.release === "unreleased") {
    const tracksWithCommits = scope.tracks.filter((item) => item.track.unreleasedCommitCount > 0);
    const totalCommits = tracksWithCommits.reduce(
      (sum, item) => sum + item.track.unreleasedCommitCount,
      0,
    );
    if (totalCommits <= 0) {
      return "Everything merged on default branches in tagged projects is in a release.";
    }
    if (tracksWithCommits.length === 1) {
      const only = tracksWithCommits[0]!;
      const where = only.projectLabel
        ? `on ${only.track.defaultBranch} in ${only.projectLabel}`
        : `on ${only.track.defaultBranch}`;
      return `No unreleased pull requests. ${plural(totalCommits, "commit")} landed ${where} since the last tag.`;
    }
    return `No unreleased pull requests. ${plural(totalCommits, "commit")} landed across ${plural(tracksWithCommits.length, "project")} since the last tag.`;
  }
  if (input.release === "prerelease") {
    return "No merged pull requests are waiting in a prerelease.";
  }
  const stableTracks = scope.tracks.filter((item) => item.track.latestStable !== undefined);
  if (stableTracks.length === 1) {
    const only = stableTracks[0]!;
    return describeEmptyPullRequestReleaseBucket({
      release: "stable",
      track: only.track,
      projectEntries: workspaceEntriesForTrack(scope.entries, only.track, only.repositoryScope),
    });
  }
  return "No recent merged pull requests are in a latest stable release.";
}

const SEMVER_PRERELEASE = /^v?\d+\.\d+\.\d+-([^+]+)/u;

/**
 * A prerelease tag as a row has room for: its prerelease part
 * (`nightly.20261208.437` for `v0.14.0-nightly.20261208.437`), or the whole
 * tag when it does not read as semver.
 */
export function shortPrereleaseTag(tag: string): string {
  return SEMVER_PRERELEASE.exec(tag)?.[1] ?? tag;
}

/** The one quiet word a merged row carries about its release, and what it means. */
export function pullRequestReleaseWord(release: PullRequestEntryRelease): {
  readonly word: string;
  readonly description: string;
} {
  if (release.channel === "unreleased") {
    return { word: "unreleased", description: "Merged, not in a release yet" };
  }
  if (release.channel === "prerelease") {
    return release.tag === undefined
      ? { word: "prerelease", description: "In a prerelease" }
      : { word: shortPrereleaseTag(release.tag), description: `In ${release.tag}` };
  }
  return release.tag === undefined
    ? { word: "released", description: "In the latest stable release" }
    : { word: release.tag, description: `In ${release.tag}` };
}
