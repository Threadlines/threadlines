import type {
  ClientSettings,
  ClientSettingsPatch,
  GettingStarted,
  GitHubStarProgress,
  GitHubStarPromptStatus,
} from "@threadlines/contracts/settings";

/** Distinct completed turns before asking for a star. */
export const GITHUB_STAR_REQUIRED_TURNS = 5;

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

/** Keeps the later day, so a stale window never earns another ask today. */
function laterDay(current: string | null, incoming: string | null): string | null {
  if (current === null || incoming === null) return current ?? incoming;
  return incoming > current ? incoming : current;
}

/** Whether an ask is left: the first one, or a second after a first nobody answered. */
export function hasGitHubStarAskLeft(
  state: Pick<ClientSettings, "githubStarPromptStatus">,
): boolean {
  return state.githubStarPromptStatus === "pending" || state.githubStarPromptStatus === "shown";
}

/**
 * Whether it may ask on this local calendar day: an ask is left, none was used
 * today, and it isn't the day of the install's first message.
 */
export function canAskForGitHubStarOn(
  state: Pick<
    ClientSettings,
    "githubStarPromptStatus" | "githubStarPromptLastDay" | "gettingStarted"
  >,
  day: string,
): boolean {
  return (
    hasGitHubStarAskLeft(state) &&
    state.githubStarPromptLastDay !== day &&
    state.gettingStarted?.startedDay !== day
  );
}

/**
 * The status to store once it asks. The second ask is the last, so it counts as
 * dismissed at once: versions that know nothing of a second ask keep that too.
 */
export function gitHubStarStatusAfterAsk(current: GitHubStarPromptStatus): GitHubStarPromptStatus {
  return current === "pending" ? "shown" : mergeGitHubStarPromptStatus(current, "dismissed");
}

/**
 * Set-union merge for completed turn keys so concurrent windows deduplicate
 * the same turn and never drop each other's completions.
 */
export function mergeGitHubStarProgress(
  current: GitHubStarProgress,
  incoming: GitHubStarProgress,
): GitHubStarProgress {
  const turnSet = new Set<string>();
  for (const key of current.turnKeys) {
    if (key.length > 0) turnSet.add(key);
  }
  for (const key of incoming.turnKeys) {
    if (key.length > 0) turnSet.add(key);
  }
  const turnKeys = [...turnSet].slice(-MAX_STORED_TURN_KEYS);

  return { turnKeys };
}

/** Whether recorded progress satisfies the threshold to ask for a star. */
export function isGitHubStarProgressEligible(progress: GitHubStarProgress): boolean {
  return progress.turnKeys.length >= GITHUB_STAR_REQUIRED_TURNS;
}

/**
 * Keeps every step done and part closed when two windows write at once. The
 * first start wins: an install only has one.
 */
export function mergeGettingStarted(
  current: GettingStarted | undefined,
  incoming: GettingStarted,
): GettingStarted {
  if (current === undefined) return incoming;
  return {
    ...current,
    lastDay: incoming.lastDay > current.lastDay ? incoming.lastDay : current.lastDay,
    done: [...new Set([...current.done, ...incoming.done])],
    closed: [...new Set([...current.closed, ...incoming.closed])],
  };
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
    ...(patch.githubStarPromptLastDay !== undefined
      ? {
          githubStarPromptLastDay: laterDay(
            current.githubStarPromptLastDay,
            patch.githubStarPromptLastDay,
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
    ...(patch.gettingStarted !== undefined
      ? { gettingStarted: mergeGettingStarted(current.gettingStarted, patch.gettingStarted) }
      : {}),
  };
  return next;
}
