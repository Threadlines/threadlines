/**
 * What "What's new" shows, without fetching anything: which stable notes a
 * build can show, which nightly builds a list covers, and what the rail's
 * update card says about a waiting update. The fetching and the version memory
 * live in `whatsNew.ts`.
 */
import {
  parseNightlyVersion,
  parseReleaseNotesBlock,
  readReleaseBodyChanges,
  readReviewedReleaseNotes,
  type ReleaseChange,
  type ReleaseFeature,
  type ReleaseNotesEntry,
} from "@threadlines/shared/releaseNotes";
import { compareSemverVersions } from "@threadlines/shared/semver";

/** The stable notes a build can show: every release up to its own version, newest first. */
export function releaseNotesUpTo(
  entries: ReadonlyArray<ReleaseNotesEntry>,
  appVersion: string,
): ReadonlyArray<ReleaseNotesEntry> {
  return entries.filter((entry) => compareSemverVersions(entry.version, appVersion) <= 0);
}

/** A feature "What's new" leads with, and the release it came in. */
export interface ReleasedFeature {
  readonly version: string;
  readonly feature: ReleaseFeature;
}

const MAX_FEATURES = 3;

/**
 * The features to lead with, at most three, from releases newest first. Every
 * release gives its first feature before any gives its second, and a feature
 * release (x.y.0) goes ahead of the patches after it.
 */
export function pickReleaseFeatures(
  releases: ReadonlyArray<ReleaseNotesEntry>,
): ReadonlyArray<ReleasedFeature> {
  const isPatch = (version: string) => !version.endsWith(".0");
  const byRelease = releases
    .toSorted((left, right) => Number(isPatch(left.version)) - Number(isPatch(right.version)))
    .map(({ version, highlights }) =>
      highlights.flatMap(({ feature }) => (feature ? [{ version, feature }] : [])),
    );
  const rounds = Math.max(0, ...byRelease.map((features) => features.length));
  return Array.from({ length: rounds }, (_, round) =>
    byRelease.flatMap((features) => features[round] ?? []),
  )
    .flat()
    .slice(0, MAX_FEATURES);
}

/** One line under "More changes". */
export interface OtherReleaseChange {
  readonly version: string;
  readonly text: string;
}

/**
 * What the releases bring besides the features shown, a line each. Several
 * releases together list only their highlights; one alone adds its smaller
 * improvements.
 */
export function listOtherReleaseChanges(
  releases: ReadonlyArray<ReleaseNotesEntry>,
  shown: ReadonlyArray<ReleasedFeature>,
): ReadonlyArray<OtherReleaseChange> {
  const shownFeatures = new Set(shown.map(({ feature }) => feature));
  return releases.flatMap(({ version, highlights, alsoImproved }) =>
    [
      ...highlights
        .filter(({ feature }) => feature === undefined || !shownFeatures.has(feature))
        .map(({ title }) => title),
      ...(releases.length === 1 ? alsoImproved.map(({ description }) => description) : []),
    ].map((text) => ({ version, text })),
  );
}

/** An update that brought several stable releases at once. */
export interface ReleaseUpdate {
  /** The version this device ran before. */
  readonly since: string;
  /** Every release after it, newest first. */
  readonly releases: ReadonlyArray<ReleaseNotesEntry>;
}

/**
 * The releases this device skipped to, when there are several and at least one
 * has a feature to show. Null otherwise: the version's own notes say it all.
 */
export function planReleaseUpdate(input: {
  readonly entries: ReadonlyArray<ReleaseNotesEntry>;
  readonly appVersion: string;
  readonly previousVersion: string | null;
}): ReleaseUpdate | null {
  const since = input.previousVersion;
  if (since === null) return null;
  const releases = releaseNotesUpTo(input.entries, input.appVersion).filter(
    (entry) => compareSemverVersions(entry.version, since) > 0,
  );
  return releases.length > 1 && pickReleaseFeatures(releases).length > 0
    ? { since, releases }
    : null;
}

/** The post-update notice's line for several releases at once. */
export function describeReleaseUpdate({ since, releases }: ReleaseUpdate): string {
  const features = pickReleaseFeatures(releases);
  return features.length === 1
    ? features[0]!.feature.title
    : `${features.length} new features since ${describeBuild(since)}`;
}

/** A published GitHub release, the parts "What's new" reads. */
export interface PublishedRelease {
  /** The tag without its "v". */
  readonly version: string;
  readonly body: string;
  readonly url: string;
  readonly publishedAt: string | null;
}

/** One nightly build's changes, as the list shows them. */
export interface NightlyBuildChanges {
  readonly version: string;
  readonly build: number;
  readonly publishedAt: string | null;
  readonly url: string;
  readonly changes: ReadonlyArray<ReleaseChange>;
}

/** The nightly builds a list covers: after `after` (exclusive) up to `upTo`, or just `upTo` without a start. */
export interface NightlyRange {
  readonly after: string | null;
  readonly upTo: string;
}

/**
 * The nightly builds in a range, newest first, from releases newest first.
 * `complete` says the releases reached back to the range's start, so the
 * list (and any count of it) is the whole range rather than its newest part.
 * A nightly's changes count from the nightly before it, so the first one after
 * a stable release repeats some that release had; a range that starts at the
 * stable release leaves those out.
 */
export function selectNightlyBuilds(
  releases: ReadonlyArray<PublishedRelease>,
  range: NightlyRange,
): { readonly builds: ReadonlyArray<NightlyBuildChanges>; readonly complete: boolean } {
  const inRange = (version: string) =>
    range.after === null
      ? version === range.upTo
      : compareSemverVersions(version, range.after) > 0 &&
        compareSemverVersions(version, range.upTo) <= 0;
  const start = releases.find((release) => release.version === range.after);
  const alreadyHad = new Set(
    (start ? readReleaseBodyChanges(start.body) : []).flatMap(
      ({ pullRequest }) => pullRequest ?? [],
    ),
  );
  const isNew = ({ pullRequest }: ReleaseChange) =>
    pullRequest === undefined || !alreadyHad.has(pullRequest);
  const builds = releases.flatMap((release) => {
    const nightly = parseNightlyVersion(release.version);
    if (!nightly || !inRange(release.version)) return [];
    return [
      {
        version: release.version,
        build: nightly.build,
        publishedAt: release.publishedAt,
        url: release.url,
        changes: readReleaseBodyChanges(release.body).filter(isNew),
      },
    ];
  });
  const after = range.after;
  const complete =
    after === null
      ? builds.length > 0
      : releases.some((release) => compareSemverVersions(release.version, after) <= 0);
  return { builds: builds.toSorted((left, right) => right.build - left.build), complete };
}

/**
 * How many releases one page of the list should hold to reach back from
 * `upTo` to `after`: nightlies come a few a day, with a stable now and then,
 * so a short gap is one small page instead of a long one.
 */
export function nightlyReleasesPageSize(range: NightlyRange): number {
  const after = range.after === null ? null : parseNightlyVersion(range.after);
  const upTo = parseNightlyVersion(range.upTo);
  if (!after || !upTo) return 30;
  return Math.min(100, Math.max(10, upTo.build - after.build + 5));
}

export function countChanges(builds: ReadonlyArray<NightlyBuildChanges>): number {
  return builds.reduce((total, build) => total + build.changes.length, 0);
}

function changeCount(count: number): string {
  return count === 1 ? "1 change" : `${count} changes`;
}

/** "build 350" for a nightly, "v0.8.0" for anything else. */
export function describeBuild(version: string): string {
  const nightly = parseNightlyVersion(version);
  return nightly ? `build ${nightly.build}` : `v${version}`;
}

/**
 * What a nightly's list covers. `since` is the build this device ran before
 * (null when unknown, or when it was newer); the list reaches back to the
 * older of that and the last stable release, so the nightlies before it can
 * still be read.
 */
export function planNightlyList(input: {
  readonly appVersion: string;
  readonly previousVersion: string | null;
  readonly lastStableVersion: string | null;
}): { readonly since: string | null; readonly range: NightlyRange } {
  const olderThanApp = (version: string | null) =>
    version !== null && compareSemverVersions(version, input.appVersion) < 0 ? version : null;
  const since = olderThanApp(input.previousVersion);
  const starts = [since, olderThanApp(input.lastStableVersion)].filter(
    (version): version is string => version !== null,
  );
  const after = starts.toSorted(compareSemverVersions)[0] ?? null;
  return { since, range: { after, upTo: input.appVersion } };
}

/**
 * The builds new to this device (after `since`, or just this one without
 * it), and the earlier ones the list also covers, each newest first.
 */
export function splitNightlyBuilds(
  builds: ReadonlyArray<NightlyBuildChanges>,
  since: string | null,
  appVersion: string,
): {
  readonly fresh: ReadonlyArray<NightlyBuildChanges>;
  readonly earlier: ReadonlyArray<NightlyBuildChanges>;
} {
  const isFresh = (build: NightlyBuildChanges) =>
    since === null ? build.version === appVersion : compareSemverVersions(build.version, since) > 0;
  return { fresh: builds.filter(isFresh), earlier: builds.filter((build) => !isFresh(build)) };
}

/**
 * The line a nightly's list opens with, about the builds new to this device.
 * `freshComplete` says the list reached back past `since`, so the count is
 * all of them rather than the newest part. `waiting` is for a build the app
 * hasn't updated to yet, counted from the one it runs.
 */
export function describeNightlyLead(input: {
  readonly fresh: ReadonlyArray<NightlyBuildChanges>;
  readonly since: string | null;
  readonly freshComplete: boolean;
  readonly appVersion: string;
  readonly waiting?: boolean;
}): string {
  const { fresh, since } = input;
  if (fresh.length === 0) return "GitHub doesn't list this build's changes yet.";
  const count = countChanges(fresh);
  if (since !== null && !fresh.some((build) => build.version === input.appVersion)) {
    return `${changeCount(count)} since ${describeBuild(since)}. This build's own notes aren't on GitHub yet.`;
  }
  if (!input.freshComplete) {
    return `${changeCount(count)} in the newest ${fresh.length} builds. Older ones are on GitHub.`;
  }
  if (since === null) {
    return count === 0
      ? "Only internal changes in this build."
      : `${changeCount(count)} in this build`;
  }
  return count === 0
    ? `Only internal changes since ${describeBuild(since)}.`
    : `${changeCount(count)} since ${describeBuild(since)}, the one you ${input.waiting ? "have" : "had before"}`;
}

/**
 * The reason line of the notice after updating to a nightly: its one change,
 * or how many it brings ("at least" when GitHub's list stopped short or lacks
 * this build's own release). Null when it only brings internal changes, and
 * no notice shows.
 */
export function describeNightlyUpdate(input: {
  readonly fresh: ReadonlyArray<NightlyBuildChanges>;
  readonly since: string | null;
  readonly complete: boolean;
  readonly appVersion: string;
}): string | null {
  const changes = input.fresh.flatMap((build) => build.changes);
  if (changes.length === 0) return null;
  // Without this build's own release the count can only be a lower bound.
  const whole = input.complete && input.fresh.some((build) => build.version === input.appVersion);
  if (changes.length === 1 && whole) return changes[0]!.text;
  const count = whole ? changeCount(changes.length) : `At least ${changeCount(changes.length)}`;
  return input.since === null
    ? `${count} in this build`
    : `${count} since ${describeBuild(input.since)}`;
}

/** The order type groups show in the nightly list: shorter sections above Fixed. */
export const NIGHTLY_CHANGE_KIND_ORDER: ReadonlyArray<ReleaseChange["kind"]> = [
  "new",
  "faster",
  "security",
  "fixed",
  "changed",
];

/** One change in a type-grouped nightly list, keeping the build it landed in. */
export interface NightlyGroupedChange {
  readonly build: number;
  readonly change: ReleaseChange;
}

/** Changes of one kind across one or more nightly builds, in build order. */
export interface NightlyChangeGroup {
  readonly kind: ReleaseChange["kind"];
  readonly items: ReadonlyArray<NightlyGroupedChange>;
}

/**
 * Groups changes across nightly builds by kind in display order, omitting
 * empty kinds. Preserves the order of builds (newest first) and changes
 * within each build.
 */
export function groupNightlyChanges(
  builds: ReadonlyArray<NightlyBuildChanges>,
): ReadonlyArray<NightlyChangeGroup> {
  const byKind = new Map<ReleaseChange["kind"], Array<NightlyGroupedChange>>();
  for (const build of builds) {
    for (const change of build.changes) {
      let bucket = byKind.get(change.kind);
      if (!bucket) {
        bucket = [];
        byKind.set(change.kind, bucket);
      }
      bucket.push({ build: build.build, change });
    }
  }
  return NIGHTLY_CHANGE_KIND_ORDER.flatMap((kind) => {
    const items = byKind.get(kind);
    return items && items.length > 0 ? [{ kind, items }] : [];
  });
}

/** Short summary shown on the collapsed earlier-builds row. */
export function describeEarlierBuildsSummary(
  builds: ReadonlyArray<NightlyBuildChanges>,
  complete = true,
): string {
  const buildLabel = complete
    ? builds.length === 1
      ? "1 build"
      : `${builds.length} builds`
    : builds.length === 1
      ? "Newest build"
      : `Newest ${builds.length} builds`;
  return `${buildLabel} · ${changeCount(countChanges(builds))}`;
}

/** The heading a change kind wears in the nightly list. */
export function releaseChangeTag(kind: ReleaseChange["kind"]): string {
  switch (kind) {
    case "new":
      return "New";
    case "fixed":
      return "Fixed";
    case "faster":
      return "Faster";
    case "security":
      return "Security";
    case "changed":
      return "Changed";
  }
}

/** What a waiting update brings, as the rail's update card says it before the restart. */
export interface WaitingUpdateNote {
  /** A stable release's title, or how many changes a nightly brings. */
  readonly line: string;
  /** A nightly's first few changes; a stable release's title already names its own. */
  readonly changes: ReadonlyArray<string>;
  /** The button that opens the rest in "What's new"; null when there is no more to read. */
  readonly action: string | null;
}

/** A glance; the card's button opens the whole list. */
const MAX_NOTE_CHANGES = 3;

/**
 * The nightly builds a waiting update covers, in one line and the changes
 * "What's new" will open with. Null when it only brings internal changes.
 */
export function describeWaitingNightly(input: {
  /** The nightly the update brings. */
  readonly version: string;
  readonly builds: ReadonlyArray<NightlyBuildChanges>;
  /** False when GitHub's list stopped short of the running build. */
  readonly complete: boolean;
}): WaitingUpdateNote | null {
  const changes = groupNightlyChanges(input.builds).flatMap(({ items }) =>
    items.map(({ change }) => change.text),
  );
  if (changes.length === 0) return null;
  // GitHub's list can also trail a build that just came out.
  const whole = input.complete && input.builds.some((build) => build.version === input.version);
  return {
    line: `${changeCount(changes.length)} ${whole ? "since yours" : "in the newest builds"}`,
    changes: changes.slice(0, MAX_NOTE_CHANGES),
    action: changes.length > MAX_NOTE_CHANGES ? `See all ${changes.length}` : null,
  };
}

/** A waiting stable release in one line: its title. Null for one without a title. */
export function describeWaitingRelease(release: PublishedRelease): WaitingUpdateNote | null {
  const title = parseReleaseNotesBlock(release.body)?.title;
  if (!title) return null;
  return {
    line: title,
    changes: [],
    action: readPublishedReleaseNotes(release) ? "Read the notes" : null,
  };
}

/**
 * A stable release's notes as "What's new" shows them, from GitHub: the app
 * only ships the notes up to its own version. Null when it has none to show.
 */
export function readPublishedReleaseNotes(release: PublishedRelease): ReleaseNotesEntry | null {
  const title = parseReleaseNotesBlock(release.body)?.title;
  const notes = readReviewedReleaseNotes(release.body);
  if (!title || !notes) return null;
  return {
    version: release.version,
    date: release.publishedAt?.slice(0, 10) ?? "",
    title,
    githubRelease: release.url,
    ...notes,
  };
}
