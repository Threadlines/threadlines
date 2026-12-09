import {
  PULL_REQUEST_SETTLED_LIST_LIMIT,
  type PullRequestEntryRelease,
  type PullRequestListState,
  type PullRequestReleaseChannel,
} from "@threadlines/contracts";

import {
  pullRequestProjectKey,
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

/** One cell of the release summary above the merged list. */
export interface PullRequestReleaseBucket {
  readonly channel: PullRequestReleaseChannel;
  readonly label: string;
  /** Merged pull requests in the loaded listing that sit in this bucket. */
  readonly count: number;
  /** Unreleased only: first-parent commits on the default branch past the newest tag. */
  readonly commitCount?: number;
  /** The tag the bucket is measured against: the newest prerelease, or the latest stable. */
  readonly tag?: string;
  readonly taggedAt?: string;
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
): readonly PullRequestReleaseBucket[] {
  const counts: Record<PullRequestReleaseChannel, number> = {
    unreleased: 0,
    prerelease: 0,
    stable: 0,
  };
  for (const entry of projectEntries) {
    if (entry.release) counts[entry.release.channel] += 1;
  }
  const buckets: PullRequestReleaseBucket[] = [
    {
      channel: "unreleased",
      label: RELEASE_BUCKET_LABELS.unreleased,
      count: counts.unreleased,
      commitCount: track.unreleasedCommitCount,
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
