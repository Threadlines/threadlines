/**
 * The commits behind a release bucket on the Pull requests page, read the same
 * way by the server that lists them and the page that counts them.
 *
 * @module pullRequestReleases
 */
import type {
  PullRequestProjectReleaseTrack,
  PullRequestReleaseChannel,
} from "@threadlines/contracts";

export interface PullRequestReleaseBucketRange {
  /** The newest commit in the bucket. */
  readonly sha: string;
  /** How far that commit is from the branch tip. */
  readonly commitIndex: number;
  /** Absent where Git could not count them, and from older servers. */
  readonly commitCount?: number;
}

/** Null when the project has no such bucket: no prerelease, or no stable release yet. */
export function pullRequestReleaseBucketRange(
  track: Pick<
    PullRequestProjectReleaseTrack,
    "headSha" | "unreleasedCommitCount" | "prereleaseCommitCount" | "prereleases" | "latestStable"
  >,
  channel: PullRequestReleaseChannel,
): PullRequestReleaseBucketRange | null {
  switch (channel) {
    case "unreleased":
      return { sha: track.headSha, commitIndex: 0, commitCount: track.unreleasedCommitCount };
    case "prerelease": {
      const newest = track.prereleases[0];
      return newest === undefined
        ? null
        : {
            sha: newest.sha,
            commitIndex: newest.commitIndex,
            commitCount: track.prereleaseCommitCount,
          };
    }
    case "stable":
      return track.latestStable ?? null;
  }
}

/**
 * Names what is in a bucket across projects. It changes when a tag or a commit
 * moves the bucket, so rows read for the old one are not shown as the new one.
 */
export function pullRequestReleaseBucketId(
  tracks: ReadonlyArray<Parameters<typeof pullRequestReleaseBucketRange>[0]>,
  channel: PullRequestReleaseChannel,
): string {
  return tracks
    .map((track) => {
      const range = pullRequestReleaseBucketRange(track, channel);
      return range === null ? "none" : `${range.sha}-${range.commitCount ?? "unknown"}`;
    })
    .join(",");
}
