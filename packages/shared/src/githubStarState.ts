import type {
  ClientSettings,
  ClientSettingsPatch,
  GitHubStarProgress,
  GitHubStarPromptStatus,
} from "@threadlines/contracts/settings";

/** Distinct local calendar days with completed work before asking for a star. */
export const GITHUB_STAR_REQUIRED_DAYS = 2;
/** Distinct completed turns before asking for a star. */
export const GITHUB_STAR_REQUIRED_TURNS = 5;

const MAX_STORED_DAYS = 8;
const MAX_STORED_TURN_KEYS = 20;

const STATUS_RANK: Record<GitHubStarPromptStatus, number> = {
  pending: 0,
  shown: 1,
  dismissed: 2,
  starred: 3,
};

/**
 * Monotonic merge for the star prompt status: a stale tab or transient default
 * read can never move `starred`, `dismissed`, or `shown` backward.
 */
export function mergeGitHubStarPromptStatus(
  current: GitHubStarPromptStatus,
  incoming: GitHubStarPromptStatus,
): GitHubStarPromptStatus {
  return STATUS_RANK[incoming] > STATUS_RANK[current] ? incoming : current;
}

/**
 * Set-union merge for observed days and completed turn keys so concurrent
 * windows deduplicate the same turn and never drop each other's completions.
 */
export function mergeGitHubStarProgress(
  current: GitHubStarProgress,
  incoming: GitHubStarProgress,
): GitHubStarProgress {
  const daySet = new Set<string>();
  for (const day of current.days) {
    if (day.length > 0) daySet.add(day);
  }
  for (const day of incoming.days) {
    if (day.length > 0) daySet.add(day);
  }
  const days = [...daySet].toSorted().slice(-MAX_STORED_DAYS);

  const turnSet = new Set<string>();
  for (const key of current.turnKeys) {
    if (key.length > 0) turnSet.add(key);
  }
  for (const key of incoming.turnKeys) {
    if (key.length > 0) turnSet.add(key);
  }
  const turnKeys = [...turnSet].slice(-MAX_STORED_TURN_KEYS);

  return { days, turnKeys };
}

/** Whether recorded progress satisfies the threshold to ask once for a star. */
export function isGitHubStarProgressEligible(progress: GitHubStarProgress): boolean {
  return (
    progress.days.length >= GITHUB_STAR_REQUIRED_DAYS &&
    progress.turnKeys.length >= GITHUB_STAR_REQUIRED_TURNS
  );
}

/**
 * Merges a client settings patch while preserving monotonic star status and
 * set-union progress across concurrent windows.
 */
export function mergeClientSettingsPatch(
  current: ClientSettings,
  patch: ClientSettingsPatch,
): ClientSettings {
  const next: ClientSettings = {
    ...current,
    ...patch,
    ...(patch.githubStarPromptStatus !== undefined
      ? {
          githubStarPromptStatus: mergeGitHubStarPromptStatus(
            current.githubStarPromptStatus,
            patch.githubStarPromptStatus,
          ),
        }
      : {}),
    ...(patch.githubStarProgress !== undefined
      ? {
          githubStarProgress: mergeGitHubStarProgress(
            current.githubStarProgress,
            patch.githubStarProgress,
          ),
        }
      : {}),
  };
  return next;
}
