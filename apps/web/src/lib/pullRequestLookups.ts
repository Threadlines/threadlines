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
  hashKey,
  onlineManager,
  replaceEqualDeep,
  queryOptions,
  useQueryClient,
  useQueries,
  type QueryClient,
  type Query,
  type UseQueryResult,
} from "@tanstack/react-query";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef } from "react";

import {
  pullRequestLookupKey,
  pullRequestRepositoryScope,
  threadPullRequestFromLookup,
  type PullRequestEntry,
  type PullRequestLookupAnswer,
  type PullRequestLookupAnswers,
  type PullRequestLookupRequest,
} from "~/components/pull-requests/pullRequests.logic";
import { ensureEnvironmentApi } from "~/environmentApi";
import {
  readPullRequestRecord,
  pullRequestRecordKey,
  usePullRequestRecordsStore,
} from "~/environments/pullRequests/pullRequestRecordsStore";
import { useKept } from "~/hooks/useStableIdentity";

import {
  PULL_REQUEST_COUNT_REFETCH_INTERVAL_MS,
  PULL_REQUEST_SETTLED_REFETCH_INTERVAL_MS,
  pullRequestQueryKeys,
  inboxLookupReset,
  type PullRequestListSnapshot,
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
      /** Consecutive unchanged host reads, capped at the last backoff step. */
      readonly unchanged?: number;
      /** When the read behind it began; absent from older servers. */
      readonly observedAt?: string;
    }
  | { readonly supported: false };

const PULL_REQUEST_LOOKUP_STALE_TIME_MS = PULL_REQUEST_LOOKUP_SHARED_TTL_MS;

/** A thread nobody has on screen keeps its answer, so coming back to it shows it at once. */
const PULL_REQUEST_LOOKUP_GC_TIME_MS = 30 * 60_000;

/** Lookups asked for within this long of each other travel in one request. */
const PULL_REQUEST_LOOKUP_BATCH_WINDOW_MS = 25;
const MAX_ACTIVE_LOOKUP_BATCHES = 4;
const LOOKUP_POLL_TICK_MS = 60_000;

// First check when the shared server answer expires. Repeated identical reads
// back off, but even a branch absent from every capped list gets checked again.
const HISTORY_MINUTES = [15, 30, 60, 240] as const;
type LookupMode = "background" | "active";

function lookupRefetchIntervalMs(
  item: PullRequestLookupItem,
  data: PullRequestLookupData | undefined,
  mode: LookupMode,
): number | false {
  if (data?.supported === false) return false;
  const state = data?.pullRequest?.state;
  if ("number" in item && state === "merged") return false;
  if (state === "open") return PULL_REQUEST_COUNT_REFETCH_INTERVAL_MS;
  if (mode === "active" || !data || ("number" in item && !state)) {
    return PULL_REQUEST_SETTLED_REFETCH_INTERVAL_MS;
  }
  const step = (state ? 1 : 0) + (data.unchanged ?? 0);
  return HISTORY_MINUTES[Math.min(step, HISTORY_MINUTES.length - 1)]! * 60_000;
}

function lookupStaleTimeMs(
  item: PullRequestLookupItem,
  data: PullRequestLookupData | undefined,
  mode: LookupMode = "background",
): number {
  const interval = lookupRefetchIntervalMs(item, data, mode);
  if (interval === false) return Number.POSITIVE_INFINITY;
  if (!data?.supported) return 0;
  const lifetime =
    data.pullRequest?.state === "open" || ("number" in item && !data.pullRequest)
      ? PULL_REQUEST_LOOKUP_STALE_TIME_MS
      : interval;
  return Math.max(0, lifetime - (data.cacheAgeMs ?? 0));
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
  readonly force: boolean;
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
  force: boolean,
): Promise<PullRequestLookupData> {
  return new Promise((resolve, reject) => {
    const hostKey = canonicalSourceControlHost(request.host) ?? "";
    const batchKey = `${force}\u0000${request.environmentId}\u0000${request.projectId}\u0000${hostKey}\u0000${request.repository.toLowerCase()}`;
    const batch = pendingLookupBatches.get(batchKey) ?? {
      environmentId: request.environmentId,
      projectId: request.projectId,
      ...(request.host ? { host: request.host } : {}),
      repository: request.repository,
      force,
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
      ...(batch.force ? { force: true } : {}),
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

export function pullRequestLookupQueryOptions(
  request: PullRequestLookupRequest,
  mode: LookupMode = "background",
) {
  return queryOptions({
    queryKey: pullRequestQueryKeys.lookup(
      request.environmentId,
      request.projectId,
      request.repository,
      request.item,
      request.host,
    ),
    queryFn: async ({ client, signal, queryKey }): Promise<PullRequestLookupData> => {
      const state = client.getQueryState<PullRequestLookupData>(queryKey);
      const previous = state?.data;
      // A visible closed row and the open chat refresh sooner than the server
      // expires history. A cached response there would already be overdue.
      const force =
        state?.isInvalidated === true ||
        (mode === "active" &&
          previous?.supported === true &&
          previous.pullRequest?.state !== "open");
      const next = await requestPullRequestLookup(request, client, signal, force);
      if (
        force ||
        !previous?.supported ||
        !next.supported ||
        next.pullRequest?.state === "open" ||
        replaceEqualDeep(previous.pullRequest, next.pullRequest) !== previous.pullRequest
      )
        return next;
      const unchanged = (previous.unchanged ?? 0) + Number(previous.answeredAt !== next.answeredAt);
      return { ...next, unchanged: Math.min(unchanged, HISTORY_MINUTES.length - 1) };
    },
    staleTime: (query) => lookupStaleTimeMs(request.item, query.state.data, mode),
    // Leave unanswered history to the inbox timer. An invalidation enables
    // the observer even before its first answer so writes can bypass the queue.
    enabled: ({ state }) =>
      mode === "active" ||
      state.data !== undefined ||
      state.isInvalidated ||
      (request.pinned === true && onlineManager.isOnline()),
    retryOnMount: mode === "active" || request.pinned === true,
    refetchOnMount: ({ state }) =>
      mode === "active" ||
      (state.isInvalidated && state.status !== "error") ||
      (state.data?.supported === true && state.data.pullRequest?.state === "open"),
    refetchOnReconnect: false,
    gcTime: PULL_REQUEST_LOOKUP_GC_TIME_MS,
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
        request.pinned === other.pinned &&
        request.environmentId === other.environmentId &&
        request.projectId === other.projectId &&
        (request.host ?? null) === (other.host ?? null) &&
        request.repository === other.repository
      );
    })
  );
}

// The client survives a Fleet reconnect. Remember attempts even when the
// last observer went away before the server could answer.
const historyQueues = new WeakMap<
  QueryClient,
  {
    lastBatch: number;
    lastRepository: string;
    attempts: WeakMap<object, number>;
  }
>();

// Rotate through repositories and take the oldest due items in each.
// Open PRs and active chats have independent schedules.
export function pollPullRequestLookups(
  client: QueryClient,
  keptRequests: readonly PullRequestLookupRequest[],
  queries: readonly ReturnType<typeof pullRequestLookupQueryOptions>[],
  mode: LookupMode,
  initial: boolean,
  wrapCandidates?: () => ReadonlySet<string>,
) {
  if (!onlineManager.isOnline()) return;
  const now = Date.now();
  const queue = historyQueues.get(client) ?? {
    lastBatch: -Infinity,
    lastRepository: "",
    attempts: new WeakMap<object, number>(),
  };
  const canStart = now - queue.lastBatch >= LOOKUP_POLL_TICK_MS || now < queue.lastBatch;
  let candidates: ReadonlySet<string> | undefined;
  const preferred = new Set<string>();
  const cold = new Set<string>();
  const history = new Map<
    string,
    { index: number; dueAt: number; query: Query<PullRequestLookupData> }[]
  >();
  const refresh = (index: number) => {
    void client.fetchQuery({ ...queries[index]!, staleTime: 0 }).catch(() => undefined);
  };
  for (const [index, { queryKey }] of queries.entries()) {
    const query = client.getQueryCache().get<PullRequestLookupData>(hashKey(queryKey));
    if (!query) continue;
    const { state } = query;
    if (state.fetchStatus !== "idle") continue;
    if (state.isInvalidated && state.status !== "error") {
      if (!initial) refresh(index);
      continue;
    }
    const request = keptRequests[index]!;
    const interval = lookupRefetchIntervalMs(request.item, state.data, mode);
    if (interval === false) continue;
    const open = state.data?.supported && state.data.pullRequest?.state === "open";
    const age = !open && state.data?.supported ? (state.data.cacheAgeMs ?? 0) : 0;
    const dueAt = Math.max(state.dataUpdatedAt - age, state.errorUpdatedAt) + interval;
    if (open || mode === "active") {
      if (!initial && dueAt <= now + LOOKUP_POLL_TICK_MS / 2) refresh(index);
      continue;
    }
    if (!canStart || ((state.data || state.status === "error") && (initial || dueAt > now)))
      continue;
    const repo = JSON.stringify(queryKey.slice(2, 6));
    const batch = history.get(repo) ?? [];
    const attempt = queue.attempts.get(query);
    if (!state.data && attempt === undefined) {
      cold.add(repo);
      candidates ??= wrapCandidates?.();
      if (candidates?.has(request.key)) preferred.add(repo);
    }
    batch.push({ index, query, dueAt: state.data ? dueAt : (attempt ?? -Infinity) });
    history.set(repo, batch);
  }
  if (!history.size) return;
  // Finish the first pass before a large inbox starts its second.
  const repos = [...(preferred.size ? preferred : cold.size ? cold : history.keys())].sort();
  const repo = repos.find((key) => key > queue.lastRepository) ?? repos[0]!;
  const due = history.get(repo)!;
  const batch = cold.size ? due.filter((item) => item.dueAt === -Infinity) : due;
  const priority = (item: (typeof batch)[number]) =>
    candidates?.has(keptRequests[item.index]!.key) ? 1 : 0;
  batch.sort((a, b) => priority(b) - priority(a) || a.dueAt - b.dueAt);
  queue.lastBatch = now;
  queue.lastRepository = repo;
  historyQueues.set(client, queue);
  for (const { index, query } of batch.slice(0, PULL_REQUEST_LOOKUP_LIMIT)) {
    queue.attempts.set(query, now);
    void client.fetchQuery({ ...queries[index]!, staleTime: 0, retry: false }).catch((error) => {
      // React Query marks failures invalidated too. Clear only this failed
      // attempt so a later explicit invalidation can wake a cold observer.
      if (query.state.status === "error" && query.state.error === error) {
        query.setState({ isInvalidated: false });
      }
    });
  }
}

/**
 * The answers to every lookup asked for, by `pullRequestLookupKey`. A thread
 * list rebuilt on every update keeps the same queries while it asks for the
 * same things. The selected chat refreshes independently of the inbox queue.
 */
export function usePullRequestLookups(
  requests: readonly PullRequestLookupRequest[],
  {
    mode = "background",
    openEntries,
    openList,
    settledEntries,
    wrapCandidates,
  }: {
    wrapCandidates?: () => ReadonlySet<string>;
    mode?: LookupMode;
    openEntries?: readonly PullRequestEntry[];
    openList?: PullRequestListSnapshot;
    settledEntries?: readonly PullRequestEntry[];
  } = {},
): PullRequestLookupAnswers {
  const keptRequests = useKept(requests, sameLookupRequests);
  const queries = useMemo(
    () =>
      keptRequests.map((request) => ({
        ...pullRequestLookupQueryOptions(request, mode),
        notifyOnChangeProps: ["data" as const],
      })),
    [keptRequests, mode],
  );
  const attended = useSurfaceAttended();
  const client = useQueryClient();
  // A branch or number can disappear from the open list before its
  // first lookup. Force a read even when no cached answer exists yet.
  const previousOpen = useRef(openEntries);
  useEffect(() => {
    const previous = previousOpen.current;
    previousOpen.current = openEntries;
    if (!previous?.length || previous === openEntries) return;
    const covered = new Set<string>();
    for (const entry of previous) {
      if (entry.origin === "authored") continue;
      // A failed read, auth reset or disconnected computer is not a landing.
      if (
        openList &&
        (!openList.environments.some((env) => env.environmentId === entry.environmentId) ||
          !client.getQueryData(pullRequestQueryKeys.list(entry.environmentId, "open")) ||
          openList.environmentFailures.some(
            (failure) => failure.environmentId === entry.environmentId,
          ) ||
          openList.failures.some(
            (failure) =>
              failure.environmentId === entry.environmentId &&
              failure.projectId === entry.projectId,
          ))
      )
        continue;
      const scope = pullRequestRepositoryScope(entry);
      covered.add(pullRequestLookupKey(scope, { branch: entry.headBranch }));
      covered.add(pullRequestLookupKey(scope, { number: entry.number }));
    }
    for (const request of keptRequests) {
      if (!covered.has(request.key)) continue;
      const { queryKey } = pullRequestLookupQueryOptions(request);
      void client.invalidateQueries({ queryKey, exact: true });
    }
  }, [client, keptRequests, openEntries, openList]);

  const poll = useEffectEvent((initial = false) => {
    pollPullRequestLookups(client, keptRequests, queries, mode, initial, wrapCandidates);
  });
  useEffect(() => {
    if (mode !== "background" || !keptRequests.length) return;
    // Give selected and pinned observers the first opportunity to subscribe.
    // A discarded Strict Mode mount must not consume the minute's batch.
    let mounted = true;
    const start = () =>
      queueMicrotask(() => {
        if (mounted) poll(true);
      });
    inboxLookupReset.set(client, () => {
      historyQueues.delete(client);
      start();
    });
    if (attended || !historyQueues.has(client)) start();
    const stop = onlineManager.subscribe((online) => {
      if (online && attended) start();
    });
    return () => {
      mounted = false;
      inboxLookupReset.delete(client);
      stop();
    };
  }, [attended, client, keptRequests, mode]);
  // The shared attention listener leaves history to this hook. Only the
  // selected chat should immediately recheck its own expired history.
  const refreshChat = useEffectEvent(() => {
    if (!onlineManager.isOnline()) return;
    for (const query of queries) {
      void client.fetchQuery(query).catch(() => undefined);
    }
  });
  useEffect(() => {
    if (!attended || mode !== "active") return;
    refreshChat();
    return onlineManager.subscribe((online) => {
      if (online) refreshChat();
    });
  }, [attended, mode]);

  const hasRequests = keptRequests.length > 0;
  useEffect(() => {
    if (!attended || !hasRequests) return;
    const timer = setInterval(poll, LOOKUP_POLL_TICK_MS);
    return () => clearInterval(timer);
  }, [attended, hasRequests]);

  // The chat needs every observation time for comparisons with PR details.
  // Only the inbox needs to check records across computers here.
  const records = usePullRequestRecordsStore((state) =>
    mode === "active" ? undefined : state.byEnvironmentId,
  );
  const listed = useMemo(() => {
    const byBranch = new Map<string, PullRequestEntry>();
    for (const entry of settledEntries ?? []) {
      if (entry.origin === "authored") continue;
      const key = pullRequestLookupKey(pullRequestRepositoryScope(entry), {
        branch: entry.headBranch,
      });
      if (!byBranch.has(key)) byBranch.set(key, entry);
    }
    return byBranch;
  }, [settledEntries]);
  const combineAnswers = useMemo(() => createLookupCombiner(keptRequests), [keptRequests]);
  // Reconsider the latest query timestamps when a competing source arrives,
  // even if an earlier poll had no reason to publish them.
  const combine = useCallback(
    (results: UseQueryResult<PullRequestLookupData>[]) => combineAnswers(results, listed, records),
    [combineAnswers, listed, records],
  );
  return useQueries({
    queries,
    combine,
  });
}

// React Query shares equal payloads but cannot structurally share a Map.
// Keep the published snapshot immutable and copy it only on the first change.
function createLookupCombiner(requests: readonly PullRequestLookupRequest[]) {
  let answers = new Map<string, PullRequestLookupAnswer>();
  const previous: (PullRequestLookupData | undefined)[] = [];
  let previousListings: ReadonlyMap<string, PullRequestEntry> | undefined;
  type Records = ReturnType<typeof usePullRequestRecordsStore.getState>["byEnvironmentId"];
  let previousRecords: Records | undefined;
  return (
    results: UseQueryResult<PullRequestLookupData>[],
    listed: ReadonlyMap<string, PullRequestEntry>,
    records: Records | undefined,
  ): PullRequestLookupAnswers => {
    let next = answers;
    const changedSources = previousListings !== listed || previousRecords !== records;
    previousListings = listed;
    previousRecords = records;
    results.forEach(({ data, dataUpdatedAt }, index) => {
      const before = previous[index];
      if (before === data && !changedSources) return;
      previous[index] = data;
      const request = requests[index]!;
      const held = answers.get(request.key);
      if (!data?.supported) {
        if (!held) return;
        if (next === answers) next = new Map(answers);
        next.delete(request.key);
        return;
      }
      const answeredAt = Date.parse(data.answeredAt) || dataUpdatedAt;
      const observedAt = data.observedAt === undefined ? null : Date.parse(data.observedAt);
      if (held && before?.supported && before.pullRequest === data.pullRequest) {
        const row = listed.get(request.key);
        const createdAt =
          row && row.number !== held.pullRequest?.number ? Date.parse(row.createdAt) : 0;
        const listedWon = createdAt > held.answeredAt;
        const listedWins = createdAt > answeredAt;
        const oldTime = held.pullRequest?.observedAt ?? null;
        // A branch can be shared by threads on different computers. Compare
        // each record that can override it. The chat also compares details.
        const key =
          held.pullRequest && oldTime !== observedAt
            ? pullRequestRecordKey(held.pullRequest)
            : null;
        const recordChanged =
          key !== null &&
          (records === undefined ||
            Object.values(records).some((rows) => {
              const record = rows?.[key];
              if (!record) return false;
              const at = Date.parse(record.observedAt);
              return (
                (oldTime !== null && oldTime > at) !== (observedAt !== null && observedAt > at)
              );
            }));
        if (listedWon === listedWins && !recordChanged) return;
      }
      if (next === answers) next = new Map(answers);
      next.set(request.key, {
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
    answers = next;
    return answers;
  };
}
