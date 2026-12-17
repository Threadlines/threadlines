import { useSurfaceAttended } from "~/lib/pageAttention";
import {
  PULL_REQUEST_LOOKUP_LIMIT,
  PULL_REQUEST_LOOKUP_SHARED_TTL_MS,
  type EnvironmentId,
  type ProjectId,
  type PullRequestListResult,
  type PullRequestLookupEntry,
  type PullRequestLookupItem,
} from "@threadlines/contracts";
import { canonicalSourceControlHost } from "@threadlines/shared/sourceControl";
import {
  queryOptions,
  useQueries,
  type QueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";
import { useCallback } from "react";

import {
  threadPullRequestFromLookup,
  type PullRequestLookupAnswer,
  type PullRequestLookupAnswers,
  type PullRequestLookupRequest,
} from "~/components/pull-requests/pullRequests.logic";
import { ensureEnvironmentApi } from "~/environmentApi";
import { readPullRequestRecord } from "~/environments/pullRequests/pullRequestRecordsStore";
import { useKept } from "~/hooks/useStableIdentity";

import {
  PULL_REQUEST_COUNT_REFETCH_INTERVAL_MS,
  PULL_REQUEST_SETTLED_REFETCH_INTERVAL_MS,
  pullRequestQueryKeys,
  supportsHostScopedPullRequests,
} from "./pullRequestsReactQuery";

/** What one lookup holds: the host's answer, or word that this host cannot be asked. */
export type PullRequestLookupData =
  | {
      readonly supported: true;
      readonly pullRequest: PullRequestLookupEntry | null;
      /** When the host gave the answer; the server may have kept it a while. */
      readonly answeredAt: string;
      readonly cacheAgeMs?: number;
      /** When the read behind it began; absent from older servers. */
      readonly observedAt?: string;
    }
  | { readonly supported: false };

/**
 * How long an answer that can still move holds when a surface mounts: the
 * server keeps one this long for every surface asking at about the same time.
 * Open pull requests and branches without one stay this short, since a merge
 * or a new pull request should show soon after it happens.
 */
const PULL_REQUEST_LOOKUP_STALE_TIME_MS = PULL_REQUEST_LOOKUP_SHARED_TTL_MS;

/** A thread nobody has on screen keeps its answer, so coming back to it shows it at once. */
const PULL_REQUEST_LOOKUP_GC_TIME_MS = 30 * 60_000;

/** Lookups asked for within this long of each other travel in one request. */
const PULL_REQUEST_LOOKUP_BATCH_WINDOW_MS = 25;
const MAX_ACTIVE_LOOKUP_BATCHES = 4;

/**
 * How soon an answer is asked for again: an open pull request at the open
 * listing's pace, anything settled or missing at the settled listings' pace. A
 * merged number never changes, and a host that cannot be asked never will be.
 * A branch can always take a new pull request, so its answer is never final.
 */
function lookupRefetchIntervalMs(
  item: PullRequestLookupItem,
  data: PullRequestLookupData | undefined,
): number | false {
  if (data?.supported === false) {
    return false;
  }
  const state = data?.pullRequest?.state;
  if ("number" in item && state === "merged") {
    return false;
  }
  return state === "open"
    ? PULL_REQUEST_COUNT_REFETCH_INTERVAL_MS
    : PULL_REQUEST_SETTLED_REFETCH_INTERVAL_MS;
}

/**
 * How long an answer counts as current, so a surface mounting or remounting
 * does not ask the host again for something that cannot have moved: anything
 * {@link lookupRefetchIntervalMs} never polls again is current for good, and
 * a closed pull request until its next poll. Each one costs a `gh` run, and a
 * long thread list asks about every row it shows.
 */
function lookupStaleTimeMs(
  item: PullRequestLookupItem,
  data: PullRequestLookupData | undefined,
): number {
  const refetchIntervalMs = lookupRefetchIntervalMs(item, data);
  if (refetchIntervalMs === false) {
    return Number.POSITIVE_INFINITY;
  }
  const lifetime =
    "number" in item && data?.supported === true && data.pullRequest?.state === "closed"
      ? refetchIntervalMs
      : PULL_REQUEST_LOOKUP_STALE_TIME_MS;
  return Math.max(0, lifetime - (data?.supported ? (data.cacheAgeMs ?? 0) : 0));
}

interface PendingLookup {
  readonly item: PullRequestLookupItem;
  readonly signal: AbortSignal;
  readonly recheck: () => PullRequestLookupData | undefined;
  readonly resolve: (data: PullRequestLookupData) => void;
  readonly reject: (error: Error) => void;
}

interface PendingLookupBatch {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly host?: string | null;
  readonly repository: string;
  readonly lookups: PendingLookup[];
}

/** An item as the server's answers name it. */
const itemKey = (item: PullRequestLookupItem) =>
  "number" in item ? `n\u0000${item.number}` : `b\u0000${item.branch}`;

const pendingLookupBatches = new Map<string, PendingLookupBatch>();
const activeLookupBatches = new Map<EnvironmentId, number>();
let pendingLookupFlush: ReturnType<typeof setTimeout> | null = null;

// Only reuse answers that arrived while this request was waiting. A poll or
// explicit refresh must never satisfy itself with the value it set out to replace.
function queuedAnswer(client: QueryClient, request: PullRequestLookupRequest) {
  const { environmentId, projectId, repository, item, host } = request;
  const key = pullRequestQueryKeys.lookup(environmentId, projectId, repository, item, host);
  const before = client.getQueryState(key)?.dataUpdateCount ?? 0;
  const canonicalHost = canonicalSourceControlHost(host);
  const repositoryKey = repository.toLowerCase();
  const lists =
    "number" in item
      ? (["merged", "open"] as const).map((state) => {
          const listKey = pullRequestQueryKeys.list(environmentId, state);
          return { listKey, updates: client.getQueryState(listKey)?.dataUpdateCount ?? 0 };
        })
      : [];
  return (): PullRequestLookupData | undefined => {
    const current = client.getQueryState<PullRequestLookupData>(key);
    if (current?.isInvalidated) return;
    if (current?.data && current.dataUpdateCount > before) {
      const elapsed = Date.now() - current.dataUpdatedAt;
      if (elapsed < lookupStaleTimeMs(item, current.data)) {
        return current.data.supported
          ? { ...current.data, cacheAgeMs: (current.data.cacheAgeMs ?? 0) + elapsed }
          : current.data;
      }
    }
    // A capped list cannot tell which fork owns a branch. When a list covers
    // the thread, useQueries drops that observer and aborts its pending read.
    if (!("number" in item) || canonicalHost === null) return;
    for (const { listKey, updates } of lists) {
      const list = client.getQueryState<PullRequestListResult>(listKey);
      if (!list?.data || list.isInvalidated || list.dataUpdateCount <= updates) continue;
      const row = list.data.entries.find(
        (entry) =>
          entry.number === item.number &&
          entry.origin === "workspace" &&
          canonicalSourceControlHost(entry.host) === canonicalHost &&
          entry.repository.toLowerCase() === repositoryKey,
      );
      if (!row?.observedAt) continue;
      const observedAt = Date.parse(row.observedAt);
      const age = Date.now() - observedAt;
      if (!Number.isFinite(age)) continue;
      if (row.state !== "merged") {
        if (
          row.state !== "open" ||
          row.provider !== "github" ||
          row.autoMergeEnabled === undefined ||
          row.mergeQueueStatus === undefined ||
          age < 0 ||
          age >= PULL_REQUEST_LOOKUP_STALE_TIME_MS
        ) {
          continue;
        }
        const record = readPullRequestRecord(environmentId, row);
        if (record && Date.parse(record.observedAt) > observedAt) continue;
        const previous = current?.data;
        if (
          previous?.supported &&
          (previous.pullRequest?.state === "merged" ||
            Date.parse(previous.observedAt ?? previous.answeredAt) >= observedAt)
        ) {
          continue;
        }
      }
      return {
        supported: true,
        answeredAt: row.observedAt,
        observedAt: row.observedAt,
        cacheAgeMs: Math.max(0, age),
        pullRequest: { ...row, autoMergeEnabled: row.autoMergeEnabled === true },
      };
    }
  };
}

/**
 * Each pull request is its own query, so an answer keeps its identity however
 * the set of threads changes around it, and follows its own schedule. The
 * reads still travel together: whatever is asked for within the batch window
 * goes to the server as one request per host and repository, at most
 * {@link PULL_REQUEST_LOOKUP_LIMIT} at a time.
 */
function requestPullRequestLookup(
  request: PullRequestLookupRequest,
  client: QueryClient,
  signal: AbortSignal,
): Promise<PullRequestLookupData> {
  return new Promise((resolve, reject) => {
    const hostKey = canonicalSourceControlHost(request.host) ?? "";
    const batchKey = `${request.environmentId}\u0000${request.projectId}\u0000${hostKey}\u0000${request.repository.toLowerCase()}`;
    const batch = pendingLookupBatches.get(batchKey) ?? {
      environmentId: request.environmentId,
      projectId: request.projectId,
      ...(request.host ? { host: request.host } : {}),
      repository: request.repository,
      lookups: [],
    };
    batch.lookups.push({
      item: request.item,
      signal,
      recheck: queuedAnswer(client, request),
      resolve,
      reject,
    });
    pendingLookupBatches.set(batchKey, batch);
    pendingLookupFlush ??= setTimeout(flushPullRequestLookups, PULL_REQUEST_LOOKUP_BATCH_WINDOW_MS);
  });
}

function flushPullRequestLookups(): void {
  pendingLookupFlush = null;
  // Focus and watch timers can make every repository due at once. Keep
  // waiting items in the same map so later arrivals can still join them.
  for (const [key, batch] of pendingLookupBatches) {
    const active = activeLookupBatches.get(batch.environmentId) ?? 0;
    if (active >= MAX_ACTIVE_LOOKUP_BATCHES) continue;
    pendingLookupBatches.delete(key);
    const items = new Map<string, PullRequestLookupItem>();
    const lookups: PendingLookup[] = [];
    const remaining: PendingLookup[] = [];
    for (const lookup of batch.lookups) {
      if (lookup.signal.aborted) {
        lookup.reject(new Error("Pull request lookup cancelled."));
        continue;
      }
      const answer = lookup.recheck();
      if (answer) {
        lookup.resolve(answer);
        continue;
      }
      const id = itemKey(lookup.item);
      if (items.size < PULL_REQUEST_LOOKUP_LIMIT || items.has(id)) {
        items.set(id, lookup.item);
        lookups.push(lookup);
      } else {
        remaining.push(lookup);
      }
    }
    if (remaining.length > 0) pendingLookupBatches.set(key, { ...batch, lookups: remaining });
    if (items.size === 0) continue;
    activeLookupBatches.set(batch.environmentId, active + 1);
    void sendPullRequestLookups(batch, lookups, [...items.values()]).finally(() => {
      const count = activeLookupBatches.get(batch.environmentId)!;
      if (count === 1) activeLookupBatches.delete(batch.environmentId);
      else activeLookupBatches.set(batch.environmentId, count - 1);
      if (pendingLookupFlush === null) flushPullRequestLookups();
    });
  }
}

/**
 * One request's worth. An item the host left unanswered fails on its own and
 * is retried with its query, without holding back the ones that were answered.
 */
async function sendPullRequestLookups(
  batch: PendingLookupBatch,
  lookups: readonly PendingLookup[],
  items: PullRequestLookupItem[],
): Promise<void> {
  try {
    const hostScoped = supportsHostScopedPullRequests(batch.environmentId);
    const canonicalHost = canonicalSourceControlHost(batch.host);
    const wireRepository =
      !hostScoped && canonicalHost === "dev.azure.com"
        ? (() => {
            const parts = batch.repository.split("/").filter((part) => part.length > 0);
            return parts.length === 3 ? parts[2]! : batch.repository;
          })()
        : batch.repository;
    const result = await ensureEnvironmentApi(batch.environmentId).pullRequests.lookup({
      projectId: batch.projectId,
      ...(hostScoped && canonicalHost !== null ? { host: canonicalHost } : {}),
      repository: wireRepository,
      items,
    });
    if (!result.supported) {
      for (const lookup of lookups) lookup.resolve({ supported: false });
      return;
    }
    const answers = new Map(
      result.answers.map((answer) => [itemKey(answer.item), answer] as const),
    );
    for (const lookup of lookups) {
      const answer = answers.get(itemKey(lookup.item));
      if (answer === undefined) {
        lookup.reject(new Error("The host did not answer for this pull request."));
      } else {
        lookup.resolve({
          supported: true,
          pullRequest: answer.pullRequest,
          answeredAt: answer.answeredAt,
          ...(answer.cacheAgeMs === undefined ? {} : { cacheAgeMs: answer.cacheAgeMs }),
          ...(answer.observedAt === undefined ? {} : { observedAt: answer.observedAt }),
        });
      }
    }
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    for (const lookup of lookups) lookup.reject(failure);
  }
}

export function pullRequestLookupQueryOptions(request: PullRequestLookupRequest) {
  return queryOptions({
    queryKey: pullRequestQueryKeys.lookup(
      request.environmentId,
      request.projectId,
      request.repository,
      request.item,
      request.host,
    ),
    queryFn: ({ client, signal }) => requestPullRequestLookup(request, client, signal),
    staleTime: (query) => lookupStaleTimeMs(request.item, query.state.data),
    gcTime: PULL_REQUEST_LOOKUP_GC_TIME_MS,
    refetchInterval: (query) => lookupRefetchIntervalMs(request.item, query.state.data),
    // A background tab drives no decisions, and the listings re-read on focus.
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    retry: 2,
  });
}

function sameLookupRequests(
  kept: readonly PullRequestLookupRequest[],
  next: readonly PullRequestLookupRequest[],
): boolean {
  return (
    kept.length === next.length &&
    kept.every((request, index) => {
      const other = next[index];
      return (
        other !== undefined &&
        request.key === other.key &&
        request.environmentId === other.environmentId &&
        request.projectId === other.projectId &&
        (request.host ?? null) === (other.host ?? null) &&
        request.repository === other.repository
      );
    })
  );
}

/**
 * The answers to every lookup asked for, by `pullRequestLookupKey`. A thread
 * list rebuilt on every update keeps the same queries while it asks for the
 * same things. A lookup that starts again on a pull request it has an answer
 * for re-reads past a stale one at once, which is how a pull request that just
 * left the open listing is read the moment it does.
 */
export function usePullRequestLookups(
  requests: readonly PullRequestLookupRequest[],
): PullRequestLookupAnswers {
  const keptRequests = useKept(requests, sameLookupRequests);
  const attended = useSurfaceAttended();
  const combine = useCallback(
    (results: UseQueryResult<PullRequestLookupData>[]): PullRequestLookupAnswers => {
      const answers = new Map<string, PullRequestLookupAnswer>();
      results.forEach((result, index) => {
        const request = keptRequests[index];
        const data = result.data;
        if (request === undefined || data === undefined || !data.supported) {
          return;
        }
        const answeredAt = Date.parse(data.answeredAt) || result.dataUpdatedAt;
        // Weighed against the shared record by when its read began, as the
        // record is; an older server's answer cannot say, and yields to it.
        const observedAt = data.observedAt === undefined ? null : Date.parse(data.observedAt);
        answers.set(request.key, {
          pullRequest:
            data.pullRequest === null
              ? null
              : threadPullRequestFromLookup(
                  data.pullRequest,
                  request.repository,
                  observedAt,
                  request.host,
                ),
          updatedAt: data.pullRequest === null ? null : Date.parse(data.pullRequest.updatedAt) || 0,
          answeredAt,
        });
      });
      return answers;
    },
    [keptRequests],
  );
  return useQueries({
    // Polled only while the user is looking at the app; coming back reads
    // what went stale meanwhile (startPullRequestAttentionRefresh).
    queries: keptRequests.map((request) => ({
      ...pullRequestLookupQueryOptions(request),
      ...(attended ? {} : { refetchInterval: false as const }),
    })),
    combine,
  });
}
