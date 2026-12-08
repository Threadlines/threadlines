/**
 * Tracks the latest seen issue activity watermark per local workspace
 * repository so the navigation rail can show an unread dot when a workspace
 * repo gets new issues or comments without false positives on first launch,
 * page-boundary shifts, clock skew, or the user's own edits inside Threadlines.
 */
import type {
  EnvironmentId,
  IssueListResult,
  SourceControlProviderKind,
} from "@threadlines/contracts";
import { canonicalSourceControlHost } from "@threadlines/shared/sourceControl";
import { create } from "zustand";

export const ISSUES_SEEN_STORAGE_KEY = "threadlines:issues:seen:v1";
const LOCAL_MUTATION_GRACE_MS = 60_000;
const MAX_STORED_CONTAINERS = 500;
const MAX_NUMBERS_PER_WATERMARK = 50;

export interface WorkspaceIssueContainerTarget {
  readonly provider: SourceControlProviderKind;
  readonly host: string;
  readonly container: string;
}

export interface WorkspaceIssueTarget extends WorkspaceIssueContainerTarget {
  readonly number: number;
}

export interface IssueSeenWatermark {
  /** Host-provided ISO timestamp of the newest seen issue update, or `""` when seen empty. */
  readonly at: string;
  /** Issue numbers already seen at timestamp `at` (handles same-second updates on distinct issues). */
  readonly numbers: readonly number[];
}

export interface WorkspaceIssueActivityEntry {
  readonly number: number;
  readonly updatedAt: string;
}

export interface WorkspaceContainerActivity {
  /**
   * Baseline floor when no entries from this container appear on the page:
   * `""` when the container has 0 open issues (or `!hasMore`), or the oldest
   * entry timestamp on page 1 when `hasMore` is true so older page-2 issues
   * shifting onto page 1 do not look unread.
   */
  readonly floorAt: string;
  readonly entries: readonly WorkspaceIssueActivityEntry[];
}

export interface ExtractedWorkspaceIssueActivity {
  readonly activityByKey: ReadonlyMap<string, WorkspaceContainerActivity>;
  /**
   * Authoritative set of active maintained workspace container keys for this
   * environment when the poll completed with zero errors and at least one
   * ready host; `null` when partial errors or unauthenticated status mean
   * stored watermarks should not be pruned.
   */
  readonly authoritativeContainerKeys: ReadonlySet<string> | null;
}

function normalizeHost(host: string): string {
  return canonicalSourceControlHost(host) ?? host.trim().toLowerCase();
}

export function workspaceIssueContainerKey(
  environmentId: EnvironmentId,
  target: WorkspaceIssueContainerTarget,
): string {
  return `${environmentId}:${target.provider}:${normalizeHost(target.host)}:${target.container.trim().toLowerCase()}`;
}

function workspaceIssueItemKey(environmentId: EnvironmentId, target: WorkspaceIssueTarget): string {
  return `${workspaceIssueContainerKey(environmentId, target)}#${target.number}`;
}

export function compareIssueTimestamps(a: string, b: string): number {
  const left = a.trim();
  const right = b.trim();
  if (left === right) return 0;
  if (left.length === 0) return -1;
  if (right.length === 0) return 1;
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs)) {
    return leftMs === rightMs ? 0 : leftMs > rightMs ? 1 : -1;
  }
  return left > right ? 1 : -1;
}

export function isIssueTimestampNewer(candidate: string, baseline: string): boolean {
  return compareIssueTimestamps(candidate, baseline) > 0;
}

function advanceWatermarkWithTimestamp(
  current: IssueSeenWatermark,
  updatedAt: string,
  issueNumber?: number,
): IssueSeenWatermark {
  const trimmed = updatedAt.trim();
  if (trimmed.length === 0) return current;
  const cmp = compareIssueTimestamps(trimmed, current.at);
  if (cmp > 0) {
    return {
      at: trimmed,
      numbers: issueNumber !== undefined ? [issueNumber] : [],
    };
  }
  if (cmp === 0 && issueNumber !== undefined && !current.numbers.includes(issueNumber)) {
    const nextNumbers = [...current.numbers, issueNumber];
    return {
      at: current.at,
      numbers:
        nextNumbers.length > MAX_NUMBERS_PER_WATERMARK
          ? nextNumbers.slice(nextNumbers.length - MAX_NUMBERS_PER_WATERMARK)
          : nextNumbers,
    };
  }
  return current;
}

function advanceWatermarkWithActivity(
  current: IssueSeenWatermark,
  activity: WorkspaceContainerActivity,
): IssueSeenWatermark {
  let next = advanceWatermarkWithTimestamp(current, activity.floorAt);
  for (const entry of activity.entries) {
    next = advanceWatermarkWithTimestamp(next, entry.updatedAt, entry.number);
  }
  return next;
}

function watermarksEqual(a: IssueSeenWatermark, b: IssueSeenWatermark): boolean {
  if (a.at !== b.at || a.numbers.length !== b.numbers.length) return false;
  for (let i = 0; i < a.numbers.length; i += 1) {
    if (a.numbers[i] !== b.numbers[i]) return false;
  }
  return true;
}

function mergeWatermarks(a: IssueSeenWatermark, b: IssueSeenWatermark): IssueSeenWatermark {
  const cmp = compareIssueTimestamps(a.at, b.at);
  if (cmp > 0) return a;
  if (cmp < 0) return b;
  const mergedNumbers = [...new Set([...a.numbers, ...b.numbers])];
  return {
    at: a.at,
    numbers:
      mergedNumbers.length > MAX_NUMBERS_PER_WATERMARK
        ? mergedNumbers.slice(mergedNumbers.length - MAX_NUMBERS_PER_WATERMARK)
        : mergedNumbers,
  };
}

function isEntryUnreadAgainstWatermark(
  entry: WorkspaceIssueActivityEntry,
  watermark: IssueSeenWatermark,
): boolean {
  const updatedAt = entry.updatedAt.trim();
  if (updatedAt.length === 0) return false;
  if (watermark.at.length === 0) return true;
  const cmp = compareIssueTimestamps(updatedAt, watermark.at);
  if (cmp > 0) return true;
  if (cmp === 0) {
    return !watermark.numbers.includes(entry.number);
  }
  return false;
}

/**
 * Extracts per-workspace-container open issue activity from an `issues.list`
 * response. Skips seeding when no host is ready, protects against page-1 cap
 * shifts when `hasMore` is true, and reports the authoritative set of active
 * workspace containers so removed repos can be pruned cleanly.
 */
export function extractWorkspaceIssueActivity(
  environmentId: EnvironmentId,
  result: IssueListResult,
): ExtractedWorkspaceIssueActivity {
  const hasReadyHost = result.hosts.some((host) => host.status === "ready");
  if (result.hosts.length > 0 && !hasReadyHost) {
    return { activityByKey: new Map(), authoritativeContainerKeys: null };
  }

  const erroredProviderHosts = new Set<string>();
  const erroredContainers = new Set<string>();
  for (const error of result.errors) {
    const host = normalizeHost(error.host);
    if (error.container) {
      erroredContainers.add(`${error.provider}|${host}|${error.container.trim().toLowerCase()}`);
    } else {
      erroredProviderHosts.add(`${error.provider}|${host}`);
    }
  }

  let pageFloorAt = "";
  if (result.hasMore) {
    for (const entry of result.entries) {
      const updated = entry.updatedAt.trim();
      if (updated.length === 0) continue;
      if (pageFloorAt.length === 0 || compareIssueTimestamps(updated, pageFloorAt) < 0) {
        pageFloorAt = updated;
      }
    }
  }

  const entriesByKey = new Map<string, WorkspaceIssueActivityEntry[]>();
  for (const entry of result.entries) {
    if (!entry.inWorkspace) continue;
    const key = workspaceIssueContainerKey(environmentId, entry);
    const list = entriesByKey.get(key) ?? [];
    list.push({ number: entry.number, updatedAt: entry.updatedAt });
    entriesByKey.set(key, list);
  }

  const activityByKey = new Map<string, WorkspaceContainerActivity>();
  const activeWorkspaceContainerKeys = new Set<string>();

  for (const container of result.containers) {
    if (!container.inWorkspace) continue;
    const key = workspaceIssueContainerKey(environmentId, container);
    activeWorkspaceContainerKeys.add(key);

    const host = normalizeHost(container.host);
    const providerHostKey = `${container.provider}|${host}`;
    const containerScopeKey = `${providerHostKey}|${container.container.trim().toLowerCase()}`;
    if (erroredProviderHosts.has(providerHostKey) || erroredContainers.has(containerScopeKey)) {
      continue;
    }

    const entries = entriesByKey.get(key) ?? [];
    const floorAt =
      entries.length === 0 && result.hasMore && container.openIssueCount !== 0 ? pageFloorAt : "";
    const existing = activityByKey.get(key);
    if (!existing) {
      activityByKey.set(key, { floorAt, entries });
    } else if (compareIssueTimestamps(floorAt, existing.floorAt) > 0) {
      activityByKey.set(key, { floorAt, entries: existing.entries });
    }
  }

  for (const [key, entries] of entriesByKey) {
    activeWorkspaceContainerKeys.add(key);
    if (!activityByKey.has(key)) {
      activityByKey.set(key, { floorAt: "", entries });
    }
  }

  const authoritativeContainerKeys =
    result.errors.length === 0 && (result.hosts.length === 0 || hasReadyHost)
      ? activeWorkspaceContainerKeys
      : null;

  return { activityByKey, authoritativeContainerKeys };
}

export function hasUnreadWorkspaceIssueActivity(
  activityByKey: ReadonlyMap<string, WorkspaceContainerActivity>,
  seenByKey: Readonly<Record<string, IssueSeenWatermark>>,
  pendingLocalMutationIssues: Readonly<Record<string, number>> = {},
  nowMs: number = Date.now(),
): boolean {
  for (const [key, activity] of activityByKey) {
    const watermark = seenByKey[key];
    // First time observing this workspace repo: baseline is seeded quietly.
    if (watermark === undefined) continue;
    for (const entry of activity.entries) {
      if ((pendingLocalMutationIssues[`${key}#${entry.number}`] ?? 0) > nowMs) {
        continue;
      }
      if (isEntryUnreadAgainstWatermark(entry, watermark)) {
        return true;
      }
    }
  }
  return false;
}

function parseWatermark(raw: unknown): IssueSeenWatermark | null {
  if (typeof raw === "string") {
    return { at: raw, numbers: [] };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const candidate = raw as { readonly at?: unknown; readonly numbers?: unknown };
  if (typeof candidate.at !== "string") return null;
  const numbers = Array.isArray(candidate.numbers)
    ? candidate.numbers.filter((n): n is number => typeof n === "number" && Number.isFinite(n))
    : [];
  return {
    at: candidate.at,
    numbers:
      numbers.length > MAX_NUMBERS_PER_WATERMARK
        ? numbers.slice(numbers.length - MAX_NUMBERS_PER_WATERMARK)
        : numbers,
  };
}

function readStoredSeenMap(): Readonly<Record<string, IssueSeenWatermark>> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(ISSUES_SEEN_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, IssueSeenWatermark> = {};
    for (const [key, value] of Object.entries(parsed)) {
      const watermark = parseWatermark(value);
      if (watermark) {
        result[key] = watermark;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function writeStoredSeenMap(map: Readonly<Record<string, IssueSeenWatermark>>): void {
  if (typeof window === "undefined") return;
  try {
    const entries = Object.entries(map);
    const bounded =
      entries.length > MAX_STORED_CONTAINERS
        ? Object.fromEntries(entries.slice(entries.length - MAX_STORED_CONTAINERS))
        : map;
    window.localStorage.setItem(ISSUES_SEEN_STORAGE_KEY, JSON.stringify(bounded));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

interface IssuesUnreadState {
  readonly seenByKey: Readonly<Record<string, IssueSeenWatermark>>;
  readonly pendingLocalMutationIssues: Readonly<Record<string, number>>;
  readonly observeWorkspaceActivity: (
    activityByKey: ReadonlyMap<string, WorkspaceContainerActivity>,
    options: {
      readonly markAllSeen: boolean;
      readonly authoritativeContainersByEnv?: ReadonlyMap<EnvironmentId, ReadonlySet<string>>;
      readonly nowMs?: number;
    },
  ) => void;
  readonly noteLocalMutation: (
    environmentId: EnvironmentId,
    target: WorkspaceIssueTarget,
    nowMs?: number,
  ) => void;
  readonly clearForEnvironment: (environmentId: EnvironmentId | null | undefined) => void;
  readonly syncFromStorage: () => void;
}

export const useIssuesUnreadStore = create<IssuesUnreadState>((set, get) => ({
  seenByKey: readStoredSeenMap(),
  pendingLocalMutationIssues: {},

  observeWorkspaceActivity: (activityByKey, options) => {
    const hasAuthoritative = (options.authoritativeContainersByEnv?.size ?? 0) > 0;
    if (activityByKey.size === 0 && !hasAuthoritative) return;

    const nowMs = options.nowMs ?? Date.now();
    const current = get();
    let seenChanged = false;
    let pendingChanged = false;
    const nextSeen: Record<string, IssueSeenWatermark> = { ...current.seenByKey };
    const nextPending: Record<string, number> = { ...current.pendingLocalMutationIssues };

    for (const [issueKey, until] of Object.entries(nextPending)) {
      if (until <= nowMs) {
        delete nextPending[issueKey];
        pendingChanged = true;
      }
    }

    // Prune watermarks for repos removed from a workspace so re-adding a repo
    // later starts fresh instead of replaying an older stored timestamp.
    if (options.authoritativeContainersByEnv) {
      for (const [envId, activeKeys] of options.authoritativeContainersByEnv) {
        const prefix = `${envId}:`;
        for (const storedKey of Object.keys(nextSeen)) {
          if (storedKey.startsWith(prefix) && !activeKeys.has(storedKey)) {
            delete nextSeen[storedKey];
            seenChanged = true;
          }
        }
      }
    }

    for (const [key, activity] of activityByKey) {
      const existing = nextSeen[key];
      if (existing === undefined) {
        nextSeen[key] = advanceWatermarkWithActivity({ at: "", numbers: [] }, activity);
        seenChanged = true;
        continue;
      }

      if (options.markAllSeen) {
        const advanced = advanceWatermarkWithActivity(existing, activity);
        if (!watermarksEqual(advanced, existing)) {
          nextSeen[key] = advanced;
          seenChanged = true;
        }
        const issuePrefix = `${key}#`;
        for (const pendingKey of Object.keys(nextPending)) {
          if (pendingKey.startsWith(issuePrefix)) {
            delete nextPending[pendingKey];
            pendingChanged = true;
          }
        }
        continue;
      }

      // Absorb only the exact issue(s) mutated locally in Threadlines so
      // another person's update on a different issue in the same repo still
      // lights the unread dot.
      let updatedWatermark = existing;
      for (const entry of activity.entries) {
        const itemKey = `${key}#${entry.number}`;
        if ((nextPending[itemKey] ?? 0) > nowMs) {
          updatedWatermark = advanceWatermarkWithTimestamp(
            updatedWatermark,
            entry.updatedAt,
            entry.number,
          );
          if (isEntryUnreadAgainstWatermark(entry, existing)) {
            delete nextPending[itemKey];
            pendingChanged = true;
          }
        }
      }
      if (!watermarksEqual(updatedWatermark, existing)) {
        nextSeen[key] = updatedWatermark;
        seenChanged = true;
      }
    }

    if (seenChanged || pendingChanged) {
      set({
        ...(seenChanged ? { seenByKey: nextSeen } : {}),
        ...(pendingChanged ? { pendingLocalMutationIssues: nextPending } : {}),
      });
      if (seenChanged) {
        writeStoredSeenMap(nextSeen);
      }
    }
  },

  noteLocalMutation: (environmentId, target, nowMs = Date.now()) => {
    const key = workspaceIssueItemKey(environmentId, target);
    set((state) => ({
      pendingLocalMutationIssues: {
        ...state.pendingLocalMutationIssues,
        [key]: nowMs + LOCAL_MUTATION_GRACE_MS,
      },
    }));
  },

  clearForEnvironment: (environmentId) => {
    const current = get();
    if (!environmentId) {
      if (
        Object.keys(current.seenByKey).length === 0 &&
        Object.keys(current.pendingLocalMutationIssues).length === 0
      ) {
        return;
      }
      set({ seenByKey: {}, pendingLocalMutationIssues: {} });
      writeStoredSeenMap({});
      return;
    }

    const prefix = `${environmentId}:`;
    let changed = false;
    const nextSeen: Record<string, IssueSeenWatermark> = {};
    for (const [key, value] of Object.entries(current.seenByKey)) {
      if (key.startsWith(prefix)) {
        changed = true;
      } else {
        nextSeen[key] = value;
      }
    }
    const nextPending: Record<string, number> = {};
    let pendingChanged = false;
    for (const [key, value] of Object.entries(current.pendingLocalMutationIssues)) {
      if (key.startsWith(prefix)) {
        pendingChanged = true;
      } else {
        nextPending[key] = value;
      }
    }
    if (changed || pendingChanged) {
      set({ seenByKey: nextSeen, pendingLocalMutationIssues: nextPending });
      if (changed) {
        writeStoredSeenMap(nextSeen);
      }
    }
  },

  syncFromStorage: () => {
    const stored = readStoredSeenMap();
    const current = get().seenByKey;
    const merged: Record<string, IssueSeenWatermark> = { ...stored };
    for (const [key, value] of Object.entries(current)) {
      const fromStorage = merged[key];
      if (fromStorage !== undefined) {
        merged[key] = mergeWatermarks(fromStorage, value);
      }
    }
    set({ seenByKey: merged });
  },
}));

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("storage", (event) => {
    if (event.key === ISSUES_SEEN_STORAGE_KEY || event.key === null) {
      useIssuesUnreadStore.getState().syncFromStorage();
    }
  });
}

export function __resetIssuesUnreadStoreForTests(): void {
  useIssuesUnreadStore.setState({ seenByKey: {}, pendingLocalMutationIssues: {} });
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(ISSUES_SEEN_STORAGE_KEY);
    } catch {
      // Ignore unavailable storage in tests.
    }
  }
}
