import type { PullRequestLookupData } from "./pullRequestLookups";
import { isPageAttended, onPageAttentionChange, useSurfaceAttended } from "~/lib/pageAttention";
import {
  clearPullRequestRecordsForEnvironment,
  useAllPullRequestRecords,
  usePullRequestRecord,
} from "~/environments/pullRequests/pullRequestRecordsStore";
import {
  type EnvironmentId,
  ProjectId,
  type PullRequestAction,
  type PullRequestCommentUpdateKind,
  type PullRequestListState,
  type PullRequestListResult,
  type PullRequestLookupItem,
  type PullRequestMergeMethod,
  type PullRequestObservation,
  type PullRequestReactionContent,
  type PullRequestRef,
  type PullRequestReleaseChannel,
  type PullRequestReviewCommentDraft,
  type PullRequestReviewVerdict,
  type PullRequestReviewerKind,
  type PullRequestUpdateMethod,
} from "@threadlines/contracts";
import type {
  PullRequestDetail,
  PullRequestDiffResult,
  PullRequestFileViewedEntry,
  PullRequestFileViewedState,
} from "@threadlines/contracts";
import {
  PULL_REQUEST_CHECKS_POLL_INTERVAL_MS,
  pullRequestChecksWait,
  shouldPollPullRequestDetail,
  type PullRequestChecksWait,
} from "@threadlines/shared/pullRequestPolling";
import { canonicalSourceControlHost } from "@threadlines/shared/sourceControl";
import {
  keepPreviousData,
  onlineManager,
  mutationOptions,
  queryOptions,
  useIsFetching,
  useQueries,
  useQuery,
  useQueryClient,
  type Query,
  type QueryClient,
} from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";

import {
  pullRequestReviewKey,
  usePullRequestReviewStore,
  type SubmittedReviewCommentSnapshot,
} from "~/components/pull-requests/pullRequestReviewStore";
import { resolveEnvironmentOptionLabel } from "~/components/BranchToolbar.logic";
import {
  isInPullRequestReleaseBucket,
  mergePullRequestListResults,
  withPullRequestRecordOnDetail,
  withPullRequestRecordOnEntry,
  type PullRequestEntry,
  type PullRequestProjectFailure,
  type PullRequestReleaseTrack,
} from "~/components/pull-requests/pullRequests.logic";
import type { PullRequestReleaseBucket } from "~/components/pull-requests/pullRequestsReleases.logic";
import { ensureEnvironmentApi } from "~/environmentApi";
import { usePrimaryEnvironmentDescriptor, usePrimaryEnvironmentId } from "~/environments/primary";
import {
  readEnvironmentDescriptor,
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "~/environments/runtime";

/** Matches the server's own listing cache, so a remount does not re-run `gh`. */
const PULL_REQUEST_STALE_TIME_MS = 30_000;

/** Kept long enough that coming back to a tab shows its rows at once. */
const PULL_REQUEST_LIST_GC_TIME_MS = 30 * 60_000;

/** The longest a surface holds the open listing before a mount or focus re-reads it. */
const PULL_REQUEST_OPEN_LIST_STALE_TIME_MS = 60_000;

/** The page keeps the list current while it is on screen. */
export const PULL_REQUEST_PAGE_REFETCH_INTERVAL_MS = 60_000;

/** The sidebar count only has to be roughly right. */
export const PULL_REQUEST_COUNT_REFETCH_INTERVAL_MS = 300_000;

/** How often maps and active chats recheck history. */
export const PULL_REQUEST_SETTLED_REFETCH_INTERVAL_MS = 600_000;

/** Matches the server's cache of merged listings; a release past the recent rows barely moves. */
const PULL_REQUEST_RELEASE_STALE_TIME_MS = 300_000;

/** The header and the conversation move at the same pace as the server's caches. */
const PULL_REQUEST_READ_STALE_TIME_MS = 15_000;

/**
 * How long a pull request nobody has on screen stays remembered, so coming
 * back to a thread shows its last known checks at once while they are read
 * again, rather than an empty state for the length of a host round trip.
 */
const PULL_REQUEST_DETAIL_GC_TIME_MS = 30 * 60_000;

/** A patch is the same until someone pushes, and it is the costliest read. */
const PULL_REQUEST_DIFF_STALE_TIME_MS = 60_000;
const PULL_REQUEST_DIFF_GC_TIME_MS = 300_000;

// Each client has one inbox. On account changes it starts a new cold pass
// even if the same observers and thread requests stay mounted.
export const inboxLookupReset = new WeakMap<QueryClient, () => void>();

/**
 * Evict every cached pull request query (lists, lookups, details, activity,
 * diffs, reviewer candidates) and observed PR records for an environment after
 * a host account sign-in, switch, or sign-out so private PR data from the
 * previous account never remains visible.
 */
export function evictPullRequestQueriesForEnvironment(
  queryClient: QueryClient,
  environmentId: EnvironmentId | null | undefined,
): void {
  clearPullRequestRecordsForEnvironment(environmentId);
  const predicate = (query: Query) => {
    const key = query.queryKey;
    if (!Array.isArray(key) || key[0] !== "pull-requests") return false;
    if (!environmentId) return true;
    return key[2] === environmentId;
  };
  // Disabled observers still display cached history and keep their query
  // instance. Reset those in place too. Only active observers will refetch.
  queryClient.removeQueries({
    predicate: (query) => !query.getObserversCount() && predicate(query),
  });
  void queryClient.resetQueries({ predicate }, { cancelRefetch: true });
  inboxLookupReset.get(queryClient)?.();
}

/** Whether the connected server accepts host-scoped pull request references and lookups. */
export function supportsHostScopedPullRequests(environmentId: EnvironmentId): boolean {
  return readEnvironmentDescriptor(environmentId)?.capabilities.hostScopedPullRequests === true;
}

/**
 * Shape a pull request reference for the target server: include `host` only
 * when the server advertises `hostScopedPullRequests`, and collapse qualified
 * Azure DevOps `org/project/repo` names back to bare `repo` for older servers.
 */
export function wirePullRequestRef(
  environmentId: EnvironmentId,
  reference: PullRequestRef,
): PullRequestRef {
  if (supportsHostScopedPullRequests(environmentId)) {
    return reference;
  }
  const { host, ...rest } = reference;
  if (canonicalSourceControlHost(host) === "dev.azure.com") {
    const parts = rest.repository.split("/").filter((part) => part.length > 0);
    if (parts.length === 3) {
      return { ...rest, repository: parts[2]! };
    }
  }
  return rest;
}

function normalizedHostKey(host: string | null | undefined): string {
  return canonicalSourceControlHost(host) ?? "";
}

function matchesLookupRepository(
  queryKey: readonly unknown[],
  host: string | null | undefined,
  repository: string,
): boolean {
  const lookupHost = queryKey[4];
  const lookupRepo = queryKey[5];
  const canonicalHost = normalizedHostKey(host);
  if (canonicalHost && lookupHost && lookupHost !== canonicalHost) return false;
  const repo = repository.toLowerCase();
  if (lookupRepo === repo) return true;
  // Older Azure servers use bare names. Keep two qualified paths distinct.
  return (
    (canonicalHost === "dev.azure.com" || lookupHost === "dev.azure.com") &&
    typeof lookupRepo === "string" &&
    (lookupRepo.split("/").at(-1) === repo || repo.split("/").at(-1) === lookupRepo)
  );
}

export const pullRequestQueryKeys = {
  all: ["pull-requests"] as const,
  list: (environmentId: EnvironmentId, state: PullRequestListState) =>
    ["pull-requests", "list", environmentId, state] as const,
  /** Every pull request of one release bucket; without a bucket, all of a computer's. */
  release: (
    environmentId: EnvironmentId,
    bucket?: {
      readonly channel: PullRequestReleaseChannel;
      /** What is in the bucket, so a new tag never shows the old one's rows. */
      readonly id: string;
      readonly projectId: ProjectId | undefined;
    },
  ) =>
    bucket === undefined
      ? (["pull-requests", "release", environmentId] as const)
      : ([
          "pull-requests",
          "release",
          environmentId,
          bucket.channel,
          bucket.projectId ?? null,
          bucket.id,
        ] as const),
  lookup: (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    repository: string,
    item: PullRequestLookupItem,
    host?: string | null,
  ) =>
    [
      "pull-requests",
      "lookup",
      environmentId,
      projectId,
      normalizedHostKey(host),
      repository.toLowerCase(),
      ...("number" in item
        ? (["number", item.number] as const)
        : (["branch", item.branch] as const)),
    ] as const,
  // One pull request's reads. The host and repository are part of the key:
  // two hosts or repositories can each carry #42.
  detail: (environmentId: EnvironmentId, reference: PullRequestRef) =>
    pullRequestKey("detail", environmentId, reference),
  activity: (environmentId: EnvironmentId, reference: PullRequestRef) =>
    pullRequestKey("activity", environmentId, reference),
  diff: (environmentId: EnvironmentId, reference: PullRequestRef) =>
    pullRequestKey("diff", environmentId, reference),
  reviewerCandidates: (environmentId: EnvironmentId, reference: PullRequestRef) =>
    pullRequestKey("reviewer-candidates", environmentId, reference),
};

function pullRequestKey<const Read extends string>(
  read: Read,
  environmentId: EnvironmentId,
  reference: PullRequestRef,
) {
  return [
    "pull-requests",
    read,
    environmentId,
    reference.projectId,
    normalizedHostKey(reference.host),
    reference.repository,
    reference.number,
  ] as const;
}

/**
 * How often an open pull request on screen is read while the user is looking
 * at the app and nothing about it is in motion, so a merge, a review or a
 * check elsewhere shows up without a refresh. While its checks run it is read
 * at the faster checks pace; while the user is elsewhere it is not read at
 * all, and coming back reads it at once (startPullRequestAttentionRefresh).
 */
export const PULL_REQUEST_ON_SCREEN_POLL_INTERVAL_MS = 30_000;

/** Everything the detail surface reads, addressed the same way on every key. */
export interface PullRequestReadInput {
  readonly environmentId: EnvironmentId;
  readonly reference: PullRequestRef;
  /** Drops the server's cached read as well as this one. Refresh only. */
  readonly force?: boolean;
  /**
   * The commit the head branch is known to have been pushed at. The server
   * reads again past a cached read of any other commit. Detail only.
   */
  readonly expectedHeadSha?: string | null;
  /**
   * Whether the surface reading it is on screen with the user looking
   * (lib/pageAttention.ts). Only then is a settled open pull request kept
   * current; a surface not looking reads nothing on a timer. Detail only.
   */
  readonly attended?: boolean;
}

function readPayload(input: PullRequestReadInput) {
  return {
    ...wirePullRequestRef(input.environmentId, input.reference),
    ...(input.force ? { force: true as const } : {}),
  };
}

export function pullRequestDetailQueryOptions(input: PullRequestReadInput) {
  return queryOptions({
    queryKey: pullRequestQueryKeys.detail(input.environmentId, input.reference),
    queryFn: () =>
      ensureEnvironmentApi(input.environmentId).pullRequests.detail({
        ...readPayload(input),
        ...(input.expectedHeadSha ? { expectedHeadSha: input.expectedHeadSha } : {}),
      }),
    staleTime: PULL_REQUEST_READ_STALE_TIME_MS,
    gcTime: PULL_REQUEST_DETAIL_GC_TIME_MS,
    // Kept current at the checks pace while there is something to wait for,
    // and read again on coming back to the app then too. A read that failed is
    // tried again at the same pace, whether or not an earlier one is on
    // screen: that one may no longer be true. An open one the user is looking
    // at is read now and then besides; nothing is read for a surface the user
    // is not looking at.
    refetchOnWindowFocus: (query) => detailWorthRereading(query.state),
    refetchInterval: (query) => {
      if (input.attended === false) return false;
      if (detailWorthRereading(query.state)) return PULL_REQUEST_CHECKS_POLL_INTERVAL_MS;
      return input.attended === true && query.state.data?.state === "open"
        ? PULL_REQUEST_ON_SCREEN_POLL_INTERVAL_MS
        : false;
    },
    refetchIntervalInBackground: false,
  });
}

function detailWorthRereading(state: {
  readonly data: PullRequestDetail | undefined;
  readonly status: "pending" | "error" | "success";
}): boolean {
  return (
    state.status === "error" ||
    (state.data !== undefined && shouldPollPullRequestDetail(state.data, Date.now()))
  );
}

/**
 * Why a read on screen is the last known state rather than a current one:
 * remembered from before the surface opened and being read again, or the
 * latest re-read failed.
 */
export type PullRequestDetailLastKnown = "refreshing" | "refresh-failed";

/** One pull request's detail as a surface that shows its checks reads it. */
export interface PullRequestDetailRead {
  readonly detail: PullRequestDetail | undefined;
  /** The last read failed; `detail`, if any, is from before. */
  readonly error: Error | null;
  /** Null while `detail` is a current read. */
  readonly lastKnown: PullRequestDetailLastKnown | null;
  /**
   * What the checks in `detail` are still waiting on the host for, while the
   * follow-up reads last; null once they can be believed, or once the
   * follow-up reads run out and the read is shown for what it says.
   */
  readonly waitingFor: PullRequestChecksWait | null;
}

/**
 * When each follow-up read is due while a read's checks are waiting on the
 * host, from the moment the wait is first seen: at once, then quick while the
 * host is expected any moment, then spaced out. Two minutes in all, the time a
 * push is given to show its checks. Timed from that moment rather than from
 * each answer, so the pull request's own polling cannot keep pushing them back.
 */
const CHECKS_WAIT_FOLLOW_UP_AT_MS = [0, 2_000, 6_000, 14_000, 30_000, 60_000, 90_000, 120_000];

/** One wait on the host: which one, when it was first seen, and the follow-ups sent for it. */
interface ChecksWaitFollowUp {
  readonly key: string;
  readonly startedAt: number;
  readonly sent: number;
  readonly lastSentAt: number;
}

/**
 * A pull request that may not exist yet, read on the same key the Pull request
 * tab reads: one poll serves the tab, the composer's row and anything else on
 * screen. Idle until there is something to address, which is why the key it
 * would rest on names nothing real.
 *
 * With `pushedHead`, the commit the checkout last saw its branch pushed at, a
 * push is followed: a read that names another commit, or the new commit before
 * any of its checks, is read again on a fixed schedule, past the server's
 * cache for an older commit, until the host catches up or the schedule runs
 * out. Each pair of pushed and read commits gets one schedule, so a new push
 * starts another and a host that never catches up is not chased forever.
 */
export function usePullRequestDetail(input: {
  readonly environmentId: EnvironmentId | null;
  readonly reference: PullRequestRef | null;
  readonly pushedHead?: string | null;
}): PullRequestDetailRead {
  const queryClient = useQueryClient();
  const attended = useSurfaceAttended();
  const enabled = input.environmentId !== null && input.reference !== null;
  const pushedHead = input.pushedHead ?? null;
  const environmentId = input.environmentId ?? IDLE_ENVIRONMENT_ID;
  const reference = input.reference ?? IDLE_PULL_REQUEST_REF;
  const query = useQuery({
    ...pullRequestDetailQueryOptions({
      environmentId,
      reference,
      expectedHeadSha: pushedHead,
      attended,
    }),
    enabled,
  });
  const detail = query.data;
  const fetching = query.fetchStatus === "fetching";
  const answeredAt = Math.max(query.dataUpdatedAt, query.errorUpdatedAt);
  // A read from before this surface opened (or switched to this pull request)
  // is only the last known state until a read of its own lands, which a stale
  // one is already on its way to do. Any attempt that failed, or one held
  // back while offline, leaves what is on screen unconfirmed.
  const lastKnown: PullRequestDetailLastKnown | null =
    detail === undefined
      ? null
      : query.status === "error" || query.failureCount > 0 || query.fetchStatus === "paused"
        ? "refresh-failed"
        : fetching && !query.isFetchedAfterMount
          ? "refreshing"
          : null;
  const wait =
    enabled && detail !== undefined
      ? pullRequestChecksWait(detail, pushedHead, query.dataUpdatedAt)
      : null;
  const followUpKey = wait === null ? null : `${wait}:${pushedHead ?? ""}:${detail?.headSha ?? ""}`;
  const [followUp, setFollowUp] = useState<ChecksWaitFollowUp | null>(null);
  const episode = followUp !== null && followUp.key === followUpKey ? followUp : null;
  const sent = episode?.sent ?? 0;
  const startedAt = episode?.startedAt ?? null;
  // Still waiting while follow-ups are due, and while the last one is out
  // with no answer yet; after that the read is shown for what it says.
  const followingUp =
    followUpKey !== null &&
    (sent < CHECKS_WAIT_FOLLOW_UP_AT_MS.length ||
      (fetching && answeredAt < (episode?.lastSentAt ?? 0)));

  // One read at a time: a follow-up that joined a read already in flight,
  // perhaps one sent before the push, would spend itself on that read's
  // answer. Keyed on values, not the reference object, so a re-render does
  // not restart the wait.
  const { projectId, host, repository, number } = reference;
  useEffect(() => {
    // Nobody is looking: the push is followed up once the user is back.
    if (
      !attended ||
      followUpKey === null ||
      fetching ||
      sent >= CHECKS_WAIT_FOLLOW_UP_AT_MS.length
    ) {
      return;
    }
    const dueAt = startedAt === null ? 0 : startedAt + (CHECKS_WAIT_FOLLOW_UP_AT_MS[sent] ?? 0);
    const timer = window.setTimeout(
      () => {
        const options = pullRequestDetailQueryOptions({
          environmentId,
          reference: { projectId, ...(host ? { host } : {}), repository, number },
          expectedHeadSha: pushedHead,
        });
        // Another surface's read started in the meantime; this one waits for
        // it to answer and is armed again then.
        if (queryClient.getQueryState(options.queryKey)?.fetchStatus === "fetching") {
          return;
        }
        const now = Date.now();
        setFollowUp({
          key: followUpKey,
          startedAt: startedAt ?? now,
          sent: sent + 1,
          lastSentAt: now,
        });
        void queryClient.fetchQuery({ ...options, staleTime: 0 }).catch(() => undefined);
      },
      Math.max(0, dueAt - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [
    environmentId,
    projectId,
    host,
    repository,
    number,
    pushedHead,
    followUpKey,
    startedAt,
    sent,
    fetching,
    queryClient,
    attended,
  ]);

  const followed = usePullRequestDetailFollowingRecord({
    environmentId: enabled ? input.environmentId : null,
    reference: enabled ? input.reference : null,
    detail,
    attended,
    rereads: "detail",
  });

  return {
    detail: followed,
    error: query.error,
    lastKnown,
    waitingFor: followingUp ? wait : null,
  };
}

/** The key an idle read rests on. Never fetched, and names no real project. */
const IDLE_ENVIRONMENT_ID = "" as EnvironmentId;
const IDLE_PULL_REQUEST_REF = {
  projectId: "",
  repository: "",
  number: 0,
} as unknown as PullRequestRef;

export function pullRequestActivityQueryOptions(input: PullRequestReadInput) {
  return queryOptions({
    queryKey: pullRequestQueryKeys.activity(input.environmentId, input.reference),
    queryFn: () =>
      ensureEnvironmentApi(input.environmentId).pullRequests.activity(readPayload(input)),
    staleTime: PULL_REQUEST_READ_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}

export function pullRequestDiffQueryOptions(input: PullRequestReadInput) {
  return queryOptions({
    queryKey: pullRequestQueryKeys.diff(input.environmentId, input.reference),
    queryFn: () => ensureEnvironmentApi(input.environmentId).pullRequests.diff(readPayload(input)),
    staleTime: PULL_REQUEST_DIFF_STALE_TIME_MS,
    gcTime: PULL_REQUEST_DIFF_GC_TIME_MS,
    refetchOnWindowFocus: false,
  });
}

/**
 * Re-reads one pull request past both caches, the panel's Refresh control.
 * Writes through the keys the panel already renders from, so the header and
 * the conversation update together rather than blinking through a loading state.
 */
export async function refreshPullRequest(
  queryClient: QueryClient,
  input: PullRequestAddress,
  /** The detail alone, for a surface that shows no conversation or patch. */
  scope: "everything" | "detail" = "everything",
): Promise<void> {
  const forced = { ...input, force: true } as const;
  if (scope === "detail") {
    await queryClient.cancelQueries({
      queryKey: pullRequestQueryKeys.detail(input.environmentId, input.reference),
      exact: true,
    });
    await queryClient
      .fetchQuery({ ...pullRequestDetailQueryOptions(forced), staleTime: 0 })
      .catch(() => undefined);
    return;
  }
  const diffOptions = pullRequestDiffQueryOptions(forced);
  // `gh pr diff` is the expensive read and the Code tab may never have been
  // opened, so the patch is only read again where there is one to replace or
  // one on its way.
  const diffState = queryClient.getQueryState(diffOptions.queryKey);
  const rereadsDiff = diffState?.data !== undefined || diffState?.fetchStatus === "fetching";
  // A read already on its way began before whatever made this one necessary,
  // and a fetch would only join it rather than go past the server's cache.
  // Only reads that are about to be made again are cancelled: one cancelled
  // and not replaced would sit loading with nothing to finish it.
  await Promise.all(
    [
      pullRequestQueryKeys.detail(input.environmentId, input.reference),
      pullRequestQueryKeys.activity(input.environmentId, input.reference),
      ...(rereadsDiff ? [diffOptions.queryKey] : []),
    ].map((queryKey) => queryClient.cancelQueries({ queryKey, exact: true })),
  );
  await Promise.allSettled([
    queryClient.fetchQuery({ ...pullRequestDetailQueryOptions(forced), staleTime: 0 }),
    queryClient.fetchQuery({ ...pullRequestActivityQueryOptions(forced), staleTime: 0 }),
    rereadsDiff ? queryClient.fetchQuery({ ...diffOptions, staleTime: 0 }) : Promise.resolve(),
  ]);
}

/** One pull request on one computer. */
interface PullRequestAddress {
  readonly environmentId: EnvironmentId;
  readonly reference: PullRequestRef;
}

/**
 * A full read as the computer's shared record has had it since (see
 * withPullRequestRecordOnDetail), and read again past the server's cache,
 * once per record, when that record saw it change. A detail's own polling is
 * paced by what the detail last said, so without this a pull request it last
 * saw closed would never be read again after it reopened elsewhere. Only
 * while the surface is attended; coming back reads what went stale anyway.
 */
export function usePullRequestDetailFollowingRecord(input: {
  readonly environmentId: EnvironmentId | null;
  readonly reference: PullRequestRef | null;
  readonly detail: PullRequestDetail | undefined;
  readonly attended: boolean;
  /** What a re-read covers: the conversation and patch too, where the surface shows them. */
  readonly rereads: "everything" | "detail";
}): PullRequestDetail | undefined {
  const queryClient = useQueryClient();
  const { environmentId, reference, detail, attended, rereads } = input;
  const record = usePullRequestRecord(environmentId, {
    url: detail?.url,
    host: reference?.host ?? detail?.host,
    repository: reference?.repository,
    number: reference?.number ?? 0,
  });
  const recorded = useMemo(
    () => (detail === undefined ? undefined : withPullRequestRecordOnDetail(detail, record)),
    [detail, record],
  );
  const behindRecord = recorded?.behind === true && attended ? record : undefined;
  const rereadFor = useRef<PullRequestObservation | undefined>(undefined);
  const projectId = reference?.projectId;
  const host = reference?.host;
  const repository = reference?.repository;
  const number = reference?.number;
  // A read on its way may be the very one the record came from (the server
  // records a read before it answers): it is left to land, and only an
  // answer still behind is read again.
  const reading =
    useIsFetching({
      queryKey: pullRequestQueryKeys.detail(
        environmentId ?? IDLE_ENVIRONMENT_ID,
        reference ?? IDLE_PULL_REQUEST_REF,
      ),
      exact: true,
    }) > 0;
  useEffect(() => {
    if (
      behindRecord === undefined ||
      reading ||
      rereadFor.current === behindRecord ||
      environmentId === null ||
      projectId === undefined ||
      repository === undefined ||
      number === undefined
    ) {
      return;
    }
    rereadFor.current = behindRecord;
    void refreshPullRequest(
      queryClient,
      { environmentId, reference: { projectId, ...(host ? { host } : {}), repository, number } },
      rereads,
    ).catch(() => undefined);
  }, [
    behindRecord,
    environmentId,
    host,
    number,
    projectId,
    queryClient,
    reading,
    repository,
    rereads,
  ]);
  return recorded?.detail;
}

/** What every pull request write is addressed with. */
export interface PullRequestWriteInput {
  readonly environmentId: EnvironmentId;
  readonly reference: PullRequestRef;
  readonly queryClient: QueryClient;
}

/**
 * The key and the invalidation every pull request write shares. Every read key
 * is filed under `all`, so one invalidation covers this pull request's detail
 * and conversation as well as the listings behind them; a merge moves the row
 * out of the open listing too, and this covers that without naming it.
 *
 * Only this pull request's own affected reads are awaited before the mutation
 * settles. Listings and lookups for the affected repository refresh in the
 * background. Another computer may show the same repository.
 */
function pullRequestWriteBase(
  input: PullRequestWriteInput,
  name: string,
  awaitReads: readonly ("detail" | "activity" | "reviewer-candidates")[] = ["detail", "activity"],
) {
  return {
    mutationKey: [
      "pull-requests",
      name,
      input.environmentId,
      input.reference.projectId,
      normalizedHostKey(input.reference.host),
      input.reference.repository,
      input.reference.number,
    ] as const,
    onSuccess: async () => {
      const branch = input.queryClient.getQueryData<PullRequestDetail>(
        pullRequestQueryKeys.detail(input.environmentId, input.reference),
      )?.headBranch;
      const awaitedKeys = awaitReads.map((read) =>
        read === "detail"
          ? pullRequestQueryKeys.detail(input.environmentId, input.reference)
          : read === "activity"
            ? pullRequestQueryKeys.activity(input.environmentId, input.reference)
            : pullRequestQueryKeys.reviewerCandidates(input.environmentId, input.reference),
      );
      const isAwaitedKey = (queryKey: readonly unknown[]) =>
        awaitedKeys.some(
          (target) =>
            queryKey.length === target.length &&
            target.every((part, index) => queryKey[index] === part),
        );
      const ownRefresh = Promise.all(
        awaitedKeys.map((queryKey) =>
          input.queryClient.invalidateQueries({ queryKey, exact: true }),
        ),
      );
      void input.queryClient
        .invalidateQueries({
          queryKey: pullRequestQueryKeys.all,
          predicate: ({ queryKey, state }) => {
            if (queryKey[1] !== "lookup") return !isAwaitedKey(queryKey);
            if (queryKey[6] === "number" && queryKey[7] !== input.reference.number) return false;
            const data = state.data as PullRequestLookupData | undefined;
            if (
              queryKey[6] === "branch" &&
              queryKey[7] !== branch &&
              (data === undefined ||
                (data.supported && data.pullRequest?.number !== input.reference.number))
            )
              return false;
            return matchesLookupRepository(
              queryKey,
              input.reference.host,
              input.reference.repository,
            );
          },
        })
        .catch(() => undefined);
      await ownRefresh;
    },
  };
}

/** Posting a comment. The server drops its own caches for this pull request and
 * every listing, so the client follows: the conversation gains the comment and
 * the list's "updated" column stops lying. Draft, error, and in-flight state
 * live in the review store so closing or switching tabs never drops them.
 */
export function pullRequestCommentMutationOptions(input: PullRequestWriteInput) {
  const base = pullRequestWriteBase(input, "comment");
  const reviewKey = pullRequestReviewKey(input.environmentId, input.reference);
  return mutationOptions({
    mutationKey: base.mutationKey,
    mutationFn: (body: string) =>
      ensureEnvironmentApi(input.environmentId).pullRequests.comment({
        ...wirePullRequestRef(input.environmentId, input.reference),
        body,
      }),
    onMutate: () => {
      usePullRequestReviewStore.getState().beginCommentSubmit(reviewKey);
    },
    onSuccess: async (_data, body) => {
      usePullRequestReviewStore.getState().clearSubmittedComment(reviewKey, body.trim());
      await base.onSuccess();
    },
    onError: (error) => {
      const message =
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : "That could not be posted.";
      usePullRequestReviewStore.getState().setCommentError(reviewKey, message);
    },
    onSettled: () => {
      usePullRequestReviewStore.getState().endCommentSubmit(reviewKey);
    },
  });
}

/**
 * Per-path write sequence so an earlier failure never rolls back a newer toggle
 * on the same file, and concurrent toggles on different files never clobber one
 * another.
 */
const fileViewedWriteEpochs = new Map<string, number>();

function fileViewedEpochKey(
  environmentId: EnvironmentId,
  reference: PullRequestRef,
  path: string,
): string {
  return `${environmentId}\0${reference.projectId}\0${normalizedHostKey(reference.host)}\0${reference.repository}\0${reference.number}\0${path}`;
}

function updateCachedViewedFileState(
  current: PullRequestDiffResult | undefined,
  path: string,
  nextState: PullRequestFileViewedState,
  digest?: string | null,
): PullRequestDiffResult | undefined {
  if (!current) return current;
  const existing = current.viewedFiles ?? [];
  const index = existing.findIndex((entry) => entry.path === path);
  const nextEntry: PullRequestFileViewedEntry = {
    path,
    state: nextState,
    ...(digest !== undefined
      ? { digest }
      : index >= 0 && existing[index]?.digest !== undefined
        ? { digest: existing[index].digest }
        : {}),
  };
  const nextViewedFiles =
    index >= 0
      ? existing.map((entry, entryIndex) => (entryIndex === index ? nextEntry : entry))
      : [...existing, nextEntry];
  return {
    ...current,
    viewedFiles: nextViewedFiles,
  };
}

/**
 * Mark or unmark one diff file as viewed without invalidating the active patch
 * cache. Updates and rolls back strictly by path so toggling multiple files in
 * sequence never triggers redundant multi-megabyte diff fetches.
 */
export function pullRequestSetFileViewedMutationOptions(input: PullRequestWriteInput) {
  const diffKey = pullRequestQueryKeys.diff(input.environmentId, input.reference);
  return mutationOptions({
    mutationKey: [
      "pull-requests",
      "set-file-viewed",
      input.environmentId,
      input.reference.projectId,
      normalizedHostKey(input.reference.host),
      input.reference.repository,
      input.reference.number,
    ] as const,
    mutationFn: (variables: {
      readonly path: string;
      readonly viewed: boolean;
      readonly fileDigest?: string | null;
    }) =>
      ensureEnvironmentApi(input.environmentId).pullRequests.setFileViewed({
        ...wirePullRequestRef(input.environmentId, input.reference),
        path: variables.path,
        viewed: variables.viewed,
        ...(variables.fileDigest ? { fileDigest: variables.fileDigest } : {}),
      }),
    onMutate: (variables) => {
      const epochKey = fileViewedEpochKey(input.environmentId, input.reference, variables.path);
      const epoch = (fileViewedWriteEpochs.get(epochKey) ?? 0) + 1;
      fileViewedWriteEpochs.set(epochKey, epoch);

      const currentDiff = input.queryClient.getQueryData<PullRequestDiffResult>(diffKey);
      const snapshotPatch = currentDiff?.patch;
      const previousEntry = currentDiff?.viewedFiles?.find(
        (entry) => entry.path === variables.path,
      );
      const optimisticState: PullRequestFileViewedState = variables.viewed ? "viewed" : "unviewed";

      input.queryClient.setQueryData<PullRequestDiffResult>(diffKey, (current) =>
        updateCachedViewedFileState(current, variables.path, optimisticState, variables.fileDigest),
      );
      return { epochKey, epoch, snapshotPatch, previousEntry };
    },
    onSuccess: (result, variables, context) => {
      if (context && fileViewedWriteEpochs.get(context.epochKey) !== context.epoch) {
        return;
      }
      input.queryClient.setQueryData<PullRequestDiffResult>(diffKey, (current) => {
        if (!current || (context && current.patch !== context.snapshotPatch)) {
          return current;
        }
        const updated = updateCachedViewedFileState(current, result.path, result.state);
        return updated ? { ...updated, viewedStateSource: result.source } : updated;
      });
      void variables;
    },
    onError: (_error, variables, context) => {
      if (!context || fileViewedWriteEpochs.get(context.epochKey) !== context.epoch) {
        return;
      }
      input.queryClient.setQueryData<PullRequestDiffResult>(diffKey, (current) => {
        if (!current || current.patch !== context.snapshotPatch) return current;
        if (context.previousEntry) {
          return updateCachedViewedFileState(
            current,
            variables.path,
            context.previousEntry.state,
            context.previousEntry.digest,
          );
        }
        return {
          ...current,
          viewedFiles: (current.viewedFiles ?? []).filter((entry) => entry.path !== variables.path),
        };
      });
    },
  });
}

/** Merging, closing, reopening, the draft switches, update branch, re-running checks and auto-merge. */
export function pullRequestActionMutationOptions(input: PullRequestWriteInput) {
  return mutationOptions({
    ...pullRequestWriteBase(input, "action", ["detail"]),
    mutationFn: (variables: {
      readonly action: PullRequestAction;
      readonly mergeMethod?: PullRequestMergeMethod;
      readonly updateMethod?: PullRequestUpdateMethod;
      readonly deleteBranch?: boolean;
      readonly expectedHeadSha?: string;
    }) =>
      ensureEnvironmentApi(input.environmentId).pullRequests.runAction({
        ...wirePullRequestRef(input.environmentId, input.reference),
        ...variables,
      }),
  });
}

/**
 * A whole review in one send: the verdict, its summary, and every line comment
 * that was held back while it was written. The Summary tab's verdict toggle
 * sends the same shape with no comments.
 */
export function pullRequestReviewMutationOptions(input: PullRequestWriteInput) {
  const base = pullRequestWriteBase(input, "review");
  const reviewKey = pullRequestReviewKey(input.environmentId, input.reference);
  return mutationOptions({
    mutationKey: base.mutationKey,
    mutationFn: (variables: {
      readonly verdict: PullRequestReviewVerdict;
      readonly body: string;
      readonly comments?: readonly PullRequestReviewCommentDraft[];
      readonly commitId?: string;
      readonly draftCleanup?: {
        readonly reviewKey: string;
        readonly comments: readonly SubmittedReviewCommentSnapshot[];
        readonly summary: string;
      };
      readonly commentDraftCleanup?: {
        readonly submittedTrimmedBody: string;
      };
    }) =>
      ensureEnvironmentApi(input.environmentId).pullRequests.submitReview({
        ...wirePullRequestRef(input.environmentId, input.reference),
        verdict: variables.verdict,
        body: variables.body,
        comments: variables.comments ?? [],
        ...(variables.commitId ? { commitId: variables.commitId } : {}),
      }),
    onMutate: (variables) => {
      const store = usePullRequestReviewStore.getState();
      store.beginSubmit(variables.draftCleanup?.reviewKey ?? reviewKey);
      if (variables.commentDraftCleanup) {
        store.beginCommentSubmit(reviewKey);
      }
    },
    onSuccess: async (_data, variables) => {
      const store = usePullRequestReviewStore.getState();
      if (variables.draftCleanup) {
        store.clearSubmitted(
          variables.draftCleanup.reviewKey,
          variables.draftCleanup.comments,
          variables.draftCleanup.summary,
        );
      }
      if (variables.commentDraftCleanup) {
        store.clearSubmittedComment(reviewKey, variables.commentDraftCleanup.submittedTrimmedBody);
      }
      await base.onSuccess();
    },
    onError: (error, variables) => {
      if (variables.commentDraftCleanup) {
        const message =
          error instanceof Error && error.message.trim().length > 0
            ? error.message
            : "That could not be posted.";
        usePullRequestReviewStore.getState().setCommentError(reviewKey, message);
      }
    },
    onSettled: (_data, _error, variables) => {
      const store = usePullRequestReviewStore.getState();
      store.endSubmit(variables.draftCleanup?.reviewKey ?? reviewKey);
      if (variables.commentDraftCleanup) {
        store.endCommentSubmit(reviewKey);
      }
    },
  });
}

/** Replying inside a conversation on a diff line. */
export function pullRequestThreadReplyMutationOptions(input: PullRequestWriteInput) {
  return mutationOptions({
    ...pullRequestWriteBase(input, "thread-reply"),
    mutationFn: (variables: { readonly threadId: string; readonly body: string }) =>
      ensureEnvironmentApi(input.environmentId).pullRequests.replyToThread({
        ...wirePullRequestRef(input.environmentId, input.reference),
        ...variables,
      }),
  });
}

/** Marking a conversation resolved, and taking that back. */
export function pullRequestThreadResolutionMutationOptions(input: PullRequestWriteInput) {
  return mutationOptions({
    ...pullRequestWriteBase(input, "thread-resolution"),
    mutationFn: (variables: { readonly threadId: string; readonly resolved: boolean }) =>
      ensureEnvironmentApi(input.environmentId).pullRequests.setThreadResolution({
        ...wirePullRequestRef(input.environmentId, input.reference),
        ...variables,
      }),
  });
}

/** Adding or taking back one reaction. An absent subject is the description. */
export function pullRequestReactionMutationOptions(input: PullRequestWriteInput) {
  return mutationOptions({
    ...pullRequestWriteBase(input, "reaction"),
    mutationFn: (variables: {
      readonly subjectId?: string;
      readonly content: PullRequestReactionContent;
      readonly reacted: boolean;
    }) =>
      ensureEnvironmentApi(input.environmentId).pullRequests.setReaction({
        ...wirePullRequestRef(input.environmentId, input.reference),
        ...variables,
      }),
  });
}

/** Rewriting the pull request's own title or description. */
export function pullRequestUpdateMutationOptions(input: PullRequestWriteInput) {
  return mutationOptions({
    ...pullRequestWriteBase(input, "update", ["detail"]),
    mutationFn: (variables: { readonly title?: string; readonly body?: string }) =>
      ensureEnvironmentApi(input.environmentId).pullRequests.update({
        ...wirePullRequestRef(input.environmentId, input.reference),
        ...variables,
      }),
  });
}

/** Rewriting one remark the viewer wrote, in the conversation or on a line. */
export function pullRequestCommentUpdateMutationOptions(input: PullRequestWriteInput) {
  return mutationOptions({
    ...pullRequestWriteBase(input, "comment-update"),
    mutationFn: (variables: {
      readonly commentId: string;
      readonly kind: PullRequestCommentUpdateKind;
      readonly body: string;
    }) =>
      ensureEnvironmentApi(input.environmentId).pullRequests.updateComment({
        ...wirePullRequestRef(input.environmentId, input.reference),
        ...variables,
      }),
  });
}

/** Asking someone for a review, and taking the ask back. */
export function pullRequestReviewerRequestMutationOptions(input: PullRequestWriteInput) {
  return mutationOptions({
    ...pullRequestWriteBase(input, "reviewer-request", ["detail", "reviewer-candidates"]),
    mutationFn: (variables: {
      readonly reviewers: readonly {
        readonly id: string;
        readonly kind: PullRequestReviewerKind;
      }[];
      readonly requested: boolean;
    }) =>
      ensureEnvironmentApi(input.environmentId).pullRequests.requestReviewers({
        ...wirePullRequestRef(input.environmentId, input.reference),
        ...variables,
      }),
  });
}

/**
 * Everyone the viewer may ask for a review. On a large repository this is a
 * list of everyone with access, so it is only read once the picker opens.
 */
export function pullRequestReviewerCandidatesQueryOptions(input: {
  readonly environmentId: EnvironmentId;
  readonly reference: PullRequestRef;
}) {
  return queryOptions({
    queryKey: pullRequestQueryKeys.reviewerCandidates(input.environmentId, input.reference),
    queryFn: () =>
      ensureEnvironmentApi(input.environmentId).pullRequests.reviewerCandidates(
        wirePullRequestRef(input.environmentId, input.reference),
      ),
    staleTime: PULL_REQUEST_READ_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}

/** An environment whose server can answer a pull request listing. */
export interface PullRequestEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

// The sidebar can start a read before the page mounts. Keep unfinished rows
// with that query, separate from the complete data that drives counts and alerts.
const useListPreviews = create<ReadonlyMap<Query, PullRequestListResult>>(() => new Map());

function setListPreview(query: Query, preview?: PullRequestListResult) {
  useListPreviews.setState((previous) => {
    if (!preview && !previous.has(query)) return previous;
    const next = new Map(previous);
    if (preview) next.set(query, preview);
    else next.delete(query);
    return next;
  }, true);
}

export function pullRequestListQueryOptions(input: {
  readonly environmentId: EnvironmentId;
  readonly state: PullRequestListState;
}) {
  const owedKey = listingOwedKey(input);
  return queryOptions({
    queryKey: pullRequestQueryKeys.list(input.environmentId, input.state),
    retry: false,
    queryFn: async (context) => {
      const owed = listingsOwedFreshRead.delete(owedKey);
      try {
        const api = ensureEnvironmentApi(input.environmentId).pullRequests;
        const request = { state: input.state, ...(owed ? { force: true as const } : {}) };
        const query = context.client.getQueryCache().find({ queryKey: context.queryKey });
        if (
          input.state === "merged" ||
          !api.streamList ||
          !query ||
          query.state.data !== undefined ||
          !readEnvironmentDescriptor(input.environmentId)?.capabilities.pullRequestListStream
        ) {
          return await api.list(request);
        }

        // Keep the first rows mounted until React Query installs the final
        // result. Clearing them when the promise resolves flashes the skeleton.
        const { signal } = context;
        const unsubscribe = context.client.getQueryCache().subscribe((event) => {
          if (
            event.query === query &&
            (event.type === "removed" || query.state.fetchStatus === "idle")
          )
            clear();
        });
        const clear = () => {
          unsubscribe();
          signal.removeEventListener("abort", clear);
          setListPreview(query);
        };
        signal.addEventListener("abort", clear, { once: true });
        try {
          return await api.streamList(request, (partial) => {
            if (!signal.aborted) setListPreview(query, partial);
          });
        } catch (error) {
          // An aborted request already cleared its preview. A new account
          // may now be publishing rows under the same query.
          if (!signal.aborted) clear();
          throw error;
        }
      } catch (error) {
        if (owed) listingsOwedFreshRead.add(owedKey);
        throw error;
      }
    },
    staleTime: PULL_REQUEST_STALE_TIME_MS,
    gcTime: PULL_REQUEST_LIST_GC_TIME_MS,
    refetchOnWindowFocus: input.state === "open",
    refetchOnReconnect: input.state === "open",
    // A refresh keeps the rows on screen: the list updates, it does not blink.
    placeholderData: keepPreviousData,
  });
}

/** Every listing a state can be read under, which is every tab the page has. */
const PULL_REQUEST_LIST_STATES = [
  "open",
  "merged",
  "closed",
] as const satisfies readonly PullRequestListState[];

/**
 * Every row the page has already read, whatever tab it was read under. The
 * Filters menu builds its author, label and project choices from these, so a
 * login the user has seen stays offerable after they switch tabs. Nothing is
 * fetched here: a state nobody has opened simply contributes no rows.
 */
export function useLoadedPullRequestEntries(): readonly PullRequestEntry[] {
  const environments = usePullRequestEnvironments();
  const pullRequestRecords = useAllPullRequestRecords();

  return useQueries({
    queries: environments.flatMap((environment) =>
      PULL_REQUEST_LIST_STATES.map((state) => ({
        ...pullRequestListQueryOptions({ environmentId: environment.environmentId, state }),
        enabled: false,
      })),
    ),
    // Merged per state across every environment, the same way the page reads
    // its own tab, so a pull request two computers both list is one row here
    // too and the Project filter does not offer it twice.
    combine: (results) =>
      PULL_REQUEST_LIST_STATES.flatMap((state, stateIndex) =>
        mergePullRequestListResults({
          state,
          results: environments.map((environment, environmentIndex) => {
            const result = results[environmentIndex * PULL_REQUEST_LIST_STATES.length + stateIndex];
            return {
              environmentId: environment.environmentId,
              environmentLabel: environment.label,
              data: result && !result.isPlaceholderData ? result.data : undefined,
            };
          }),
        }).entries.map((entry) =>
          withPullRequestRecordOnEntry(entry, pullRequestRecords(entry.environmentId)(entry)),
        ),
      ),
  });
}

/** A checkout can see a newly opened PR before the capped open list does. */
export function invalidateBranchLookup(
  client: QueryClient,
  environmentId: EnvironmentId,
  input: {
    readonly branch: string;
    readonly projectId?: ProjectId | null | undefined;
    readonly record?: PullRequestObservation;
    readonly wasOpen?: boolean;
  },
) {
  const { record } = input;
  void client.invalidateQueries({
    queryKey: ["pull-requests", "lookup", environmentId],
    predicate: ({ queryKey, state }) => {
      const number =
        input.wasOpen && record && queryKey[6] === "number" && queryKey[7] === record.number;
      if (!number && (queryKey[6] !== "branch" || queryKey[7] !== input.branch)) return false;
      if (input.projectId && queryKey[3] !== input.projectId) return false;
      if (!record) return true;
      if (!matchesLookupRepository(queryKey, record.host, record.repository)) return false;
      const data = state.data as PullRequestLookupData | undefined;
      if (!data) return input.wasOpen === true;
      if (
        !data.supported ||
        Date.parse(data.observedAt ?? data.answeredAt) >= Date.parse(record.observedAt)
      )
        return false;
      if (number) return data.pullRequest?.state !== record.state;
      if (record.headBranch !== input.branch) return data.pullRequest?.number === record.number;
      return data.pullRequest?.number === record.number
        ? data.pullRequest.state !== record.state
        : record.state === "open" || data.pullRequest === null || input.wasOpen === true;
    },
  });
}

/** Listings whose next read skips the server's cache; see {@link markPullRequestListSettled}. */
const listingsOwedFreshRead = new Set<string>();

function listingOwedKey(input: {
  readonly environmentId: EnvironmentId;
  readonly state: PullRequestListState;
}): string {
  return `${input.environmentId}\u0000${input.state}`;
}

/**
 * A pull request just merged or closed, and the server's cached listing of
 * that state may be from before it did. The listing goes stale here, and its
 * next read (now, if it is on screen, or whenever one mounts) goes past the
 * server's cache, so the pull request does not wait for the next slow poll to
 * turn up under its new state.
 */
export function markPullRequestListSettled(
  queryClient: QueryClient,
  input: { readonly environmentId: EnvironmentId; readonly state: PullRequestListState },
): void {
  listingsOwedFreshRead.add(listingOwedKey(input));
  void queryClient.invalidateQueries({
    queryKey: pullRequestQueryKeys.list(input.environmentId, input.state),
    exact: true,
  });
}

/**
 * The refresh button. Writes through the same key the page and the sidebar
 * read, so one round trip updates both and the server drops its own cache
 * first rather than replaying the answer the user just rejected.
 */
export async function refreshPullRequestList(
  queryClient: QueryClient,
  input: { readonly environmentId: EnvironmentId; readonly state: PullRequestListState },
): Promise<void> {
  await queryClient.fetchQuery({
    ...pullRequestListQueryOptions(input),
    queryFn: () =>
      ensureEnvironmentApi(input.environmentId).pullRequests.list({
        state: input.state,
        force: true,
      }),
    staleTime: 0,
  });
  // The forced read above dropped the server's release listings too.
  if (input.state === "merged") {
    await queryClient.invalidateQueries({
      queryKey: pullRequestQueryKeys.release(input.environmentId),
    });
  }
}

/**
 * The order the page asks environments in: this device first, then the other
 * computers by id so the order holds still. The page keeps one row per pull
 * request and seats it with the first listing to carry it
 * ({@link mergePullRequestListResults}), so this order decides which computer
 * a pull request both list is shown under and acted on from.
 */
export function orderPullRequestEnvironments(input: {
  readonly primary: PullRequestEnvironment | null;
  readonly others: readonly PullRequestEnvironment[];
}): readonly PullRequestEnvironment[] {
  const others = input.others.toSorted((left, right) =>
    left.environmentId.localeCompare(right.environmentId),
  );
  return input.primary === null ? others : [input.primary, ...others];
}

/**
 * Every environment that can serve the page: this device plus each connected
 * saved computer whose server reports the capability, in
 * {@link orderPullRequestEnvironments} order. A server too old to know about
 * pull requests omits the key, and an absent capability is a no.
 */
export function usePullRequestEnvironments(): readonly PullRequestEnvironment[] {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryDescriptor = usePrimaryEnvironmentDescriptor();
  const primarySupported = primaryDescriptor?.capabilities.pullRequests === true;
  const primaryLabel = primaryDescriptor?.label ?? null;
  const savedEnvironmentsById = useSavedEnvironmentRegistryStore((state) => state.byId);
  const savedEnvironmentRuntimeById = useSavedEnvironmentRuntimeStore((state) => state.byId);

  return useMemo(() => {
    const primary: PullRequestEnvironment | null =
      primaryEnvironmentId && primarySupported
        ? {
            environmentId: primaryEnvironmentId,
            label: resolveEnvironmentOptionLabel({
              isPrimary: true,
              environmentId: primaryEnvironmentId,
              runtimeLabel: primaryLabel,
            }),
          }
        : null;
    const others: PullRequestEnvironment[] = [];
    const seen = new Set<EnvironmentId>();
    if (primary) seen.add(primary.environmentId);

    for (const environmentId of Object.keys(savedEnvironmentRuntimeById) as EnvironmentId[]) {
      if (seen.has(environmentId)) continue;
      const runtime = savedEnvironmentRuntimeById[environmentId];
      if (!runtime || runtime.connectionState !== "connected") continue;
      const descriptor = runtime.descriptor;
      if (!descriptor || descriptor.capabilities.pullRequests !== true) continue;
      seen.add(environmentId);
      others.push({
        environmentId,
        label: resolveEnvironmentOptionLabel({
          isPrimary: false,
          environmentId,
          runtimeLabel: descriptor.label,
          savedLabel: savedEnvironmentsById[environmentId]?.label ?? null,
        }),
      });
    }

    return orderPullRequestEnvironments({ primary, others });
  }, [
    primaryEnvironmentId,
    primaryLabel,
    primarySupported,
    savedEnvironmentRuntimeById,
    savedEnvironmentsById,
  ]);
}

/** What one environment could not do, kept next to what the others returned. */
export interface PullRequestEnvironmentFailure {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly message: string;
}

export interface PullRequestListSnapshot {
  readonly environments: readonly PullRequestEnvironment[];
  readonly entries: readonly PullRequestEntry[];
  readonly failures: readonly PullRequestProjectFailure[];
  readonly environmentFailures: readonly PullRequestEnvironmentFailure[];
  readonly viewer: string | null;
  /**
   * Release tags per project, on the Merged tab of a server that reads them.
   * Empty for untagged repositories, other tabs, and older servers.
   */
  readonly releaseTracks: readonly PullRequestReleaseTrack[];
  /** A cold read is still pending. The page may already have some rows to show. */
  readonly isPending: boolean;
  /** Nothing to show, and every environment's read has failed. */
  readonly isUnavailable: boolean;
  readonly isFetching: boolean;
}

function describeListFailure(reason: unknown): string {
  if (reason instanceof Error && reason.message.trim().length > 0) {
    return reason.message;
  }
  return "Unavailable";
}

/**
 * The page's and the sidebar's shared read. Every environment is asked in
 * parallel on the same keys, so whichever surface is mounted keeps the other
 * one warm, and one unreachable computer costs a notice rather than the list.
 */
export function usePullRequestLists(input: {
  readonly state: PullRequestListState;
  readonly refetchIntervalMs: number;
  readonly enabled?: boolean;
  readonly showProgress?: boolean;
}): PullRequestListSnapshot {
  const queryClient = useQueryClient();
  const previews = useListPreviews((rows) => (input.showProgress ? rows : null));
  const environments = usePullRequestEnvironments();
  const enabled = input.enabled ?? true;
  const state = input.state;
  const pullRequestRecords = useAllPullRequestRecords();
  const attended = useSurfaceAttended();

  return useQueries({
    queries: environments.map((environment) => ({
      ...pullRequestListQueryOptions({ environmentId: environment.environmentId, state }),
      enabled,
      // Only while the user is looking at the app: every poll spawns `gh`, and
      // coming back reads what went stale meanwhile (startPullRequestAttentionRefresh).
      refetchInterval: enabled && attended ? input.refetchIntervalMs : false,
      // A background tab drives no decisions, and every poll spawns `gh`.
      refetchIntervalInBackground: false,
      // An answer holds until this surface's next poll, so mounting it again
      // (opening a thread, coming back from Settings) does not run `gh` for
      // every project. Merged and closed listings only gain rows; the open one
      // is held a minute at most, so coming back to the window still re-reads
      // what is in flight.
      staleTime:
        state === "open"
          ? Math.min(input.refetchIntervalMs, PULL_REQUEST_OPEN_LIST_STALE_TIME_MS)
          : input.refetchIntervalMs,
    })),
    combine: (results) => {
      // Placeholder data here is the previous tab's answer, held over while the
      // new one loads. Its rows are all filtered out by the state check, so
      // reading it would turn a tab switch into a flash of "nothing to show"
      // instead of the loading rows.
      const usableData = results.map((result) =>
        result.isPlaceholderData ? undefined : result.data,
      );
      const merged = mergePullRequestListResults({
        state,
        results: environments.map((environment, index) => {
          const query =
            previews?.size && !usableData[index] && results[index]?.isFetching
              ? queryClient.getQueryCache().find({
                  queryKey: pullRequestQueryKeys.list(environment.environmentId, state),
                })
              : undefined;
          return {
            environmentId: environment.environmentId,
            environmentLabel: environment.label,
            data: usableData[index] ?? (query ? previews?.get(query) : undefined),
          };
        }),
      });
      // A failed read has no answer coming until it is asked again, so waiting
      // on it would keep the loading rows up for good.
      const hasNoAnswer = results.length > 0 && usableData.every((data) => data === undefined);
      const allFailed = results.every((result) => result.error !== null);

      // Each row as the newest read of it says; one that has since left this
      // listing's state (merged while the open listing still carries it) goes.
      const entries = merged.entries.flatMap((entry) => {
        const recorded = withPullRequestRecordOnEntry(
          entry,
          pullRequestRecords(entry.environmentId)(entry),
        );
        return recorded.state === state ? [recorded] : [];
      });

      return {
        environments,
        entries,
        failures: merged.failures,
        environmentFailures: results.flatMap((result, index) => {
          const environment = environments[index];
          return result.error && environment
            ? [
                {
                  environmentId: environment.environmentId,
                  label: environment.label,
                  message: describeListFailure(result.error),
                },
              ]
            : [];
        }),
        viewer: merged.viewer,
        releaseTracks: merged.releaseTracks,
        isPending: hasNoAnswer && !allFailed,
        isUnavailable: hasNoAnswer && allFailed,
        isFetching: results.some((result) => result.isFetching),
      };
    },
  });
}

/** The rows of one release bucket, past what the capped merged listing reaches. */
export interface PullRequestReleaseRows {
  readonly entries: readonly PullRequestEntry[];
  /** The bucket holds more pull requests than a listing carries. */
  readonly isCapped: boolean;
  readonly isPending: boolean;
  /** Some of the bucket could not be read; `entries` has the rest. */
  readonly hasFailed: boolean;
}

/**
 * Every pull request in one release bucket, read when the user picks it: the
 * merged listing stops at its most recent rows, and a release can be older
 * than all of them. An older server answers with those same recent rows.
 */
export function usePullRequestReleaseRows(input: {
  readonly bucket: Pick<PullRequestReleaseBucket, "channel" | "id"> | undefined;
  /** One project, spelled the way the filters spell it; empty for all of them. */
  readonly projectKey: string;
}): PullRequestReleaseRows {
  const { projectKey } = input;
  const channel = input.bucket?.channel;
  const id = input.bucket?.id;
  const allEnvironments = usePullRequestEnvironments();
  const attended = useSurfaceAttended();
  const targets = useMemo(
    () =>
      channel === undefined || id === undefined
        ? []
        : allEnvironments.flatMap((environment) => {
            const prefix = `${environment.environmentId}:`;
            if (projectKey.length > 0 && !projectKey.startsWith(prefix)) return [];
            const projectId =
              projectKey.length === 0 ? undefined : ProjectId.make(projectKey.slice(prefix.length));
            return [{ environment, channel, id, projectId }];
          }),
    [allEnvironments, channel, id, projectKey],
  );

  return useQueries({
    queries: targets.map((target) => ({
      queryKey: pullRequestQueryKeys.release(target.environment.environmentId, target),
      queryFn: () =>
        ensureEnvironmentApi(target.environment.environmentId).pullRequests.list({
          state: "merged",
          release: target.channel,
          includeAuthored: false,
          ...(target.projectId === undefined ? {} : { projectId: target.projectId }),
        }),
      retry: false,
      staleTime: PULL_REQUEST_RELEASE_STALE_TIME_MS,
      gcTime: PULL_REQUEST_LIST_GC_TIME_MS,
      refetchInterval: attended ? PULL_REQUEST_RELEASE_STALE_TIME_MS : false,
      refetchIntervalInBackground: false,
      refetchOnWindowFocus: false,
    })),
    combine: (results) => ({
      entries: mergePullRequestListResults({
        state: "merged",
        results: targets.map((target, index) => ({
          environmentId: target.environment.environmentId,
          environmentLabel: target.environment.label,
          data: results[index]?.data,
        })),
        // An older server answers with its usual listing, some of it not in the bucket.
      }).entries.filter(
        (entry) => channel !== undefined && isInPullRequestReleaseBucket(entry, channel),
      ),
      isCapped: results.some((result) => result.data?.releaseListCapped === true),
      isPending: results.some((result) => result.isPending),
      hasFailed: results.some((result) => result.isError || (result.data?.errors.length ?? 0) > 0),
    }),
  });
}

/** The inbox and linked chats can use history the page or map already loaded. */
export function useCachedSettledPullRequests() {
  const merged = usePullRequestLists({
    state: "merged",
    enabled: false,
    refetchIntervalMs: PULL_REQUEST_SETTLED_REFETCH_INTERVAL_MS,
  });
  const closed = usePullRequestLists({
    state: "closed",
    enabled: false,
    refetchIntervalMs: PULL_REQUEST_SETTLED_REFETCH_INTERVAL_MS,
  });
  return useMemo(() => [...merged.entries, ...closed.entries], [merged.entries, closed.entries]);
}

/**
 * The reads that say what state a pull request is in: the open listing, a
 * lookup, a full read. A diff, the activity and the merged and closed listings
 * keep their own pace; reading them on every return would cost a `gh` run
 * each for nothing the user is waiting on.
 */
function saysPullRequestState(query: Query): boolean {
  const [, read, , state] = query.queryKey;
  if (read === "lookup") {
    const data = query.state.data as PullRequestLookupData | undefined;
    // The inbox drains overdue history in batches, even after a long sleep.
    return (
      (query.state.isInvalidated && query.state.status !== "error") ||
      (data?.supported === true && data.pullRequest?.state === "open")
    );
  }
  return read === "detail" || (read === "list" && state === "open");
}

/**
 * Reads again every pull request state on screen that went stale while the
 * user was elsewhere, the moment they come back: the timers stop while
 * nobody looks, so this is what brings the screen current. Started once.
 */
export function startPullRequestAttentionRefresh(queryClient: QueryClient): () => void {
  let attended = isPageAttended();
  const refresh = () => {
    if (!isPageAttended() || !onlineManager.isOnline()) return;
    void queryClient.refetchQueries(
      {
        queryKey: pullRequestQueryKeys.all,
        type: "active",
        stale: true,
        predicate: saysPullRequestState,
      },
      { cancelRefetch: false },
    );
  };
  const stopAttention = onPageAttentionChange(() => {
    const wasAttended = attended;
    attended = isPageAttended();
    if (attended && !wasAttended) refresh();
  });
  const stopOnline = onlineManager.subscribe((online) => {
    if (online) refresh();
  });
  return () => {
    stopAttention();
    stopOnline();
  };
}
