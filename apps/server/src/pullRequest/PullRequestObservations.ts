/**
 * The server's record of what the host last said about each pull request,
 * whoever asked: the pull requests page, a thread's lookup, a checkout's
 * status read, the merge automation. Every read that went to the host lands
 * here (`observe`), never a cached answer replayed, and every client is sent
 * each change (`stream`), so one read updates every surface on every device.
 *
 * A record is kept in parts that change together: the pull request's state
 * (with its draft flag and when it settled), whether it is armed to merge,
 * and its checks with the commit they ran on. Each part is as of the newest
 * read that covered it, ordered by when the read began: a slow read that
 * started earlier never overwrites a quicker one that started later.
 *
 * @module PullRequestObservations
 */
import type {
  VcsStatusRemoteResult,
  PullRequestChecksState,
  PullRequestMergeGate,
  PullRequestMergeQueueStatus,
  PullRequestObservation,
  PullRequestState,
  SourceControlProviderKind,
} from "@threadlines/contracts";
import { normalizeGitRemoteUrl } from "@threadlines/shared/git";
import {
  canonicalAzureDevOpsRepositoryScope,
  canonicalHostFromUrl,
  canonicalSourceControlHost,
  parseChangeRequestUrl,
  pullRequestIdentityKey,
} from "@threadlines/shared/sourceControl";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

/** Pull requests kept; the least recently changed go first. */
const MAX_RECORDS = 1_000;

/** What one read of the host said about one pull request. */
export interface PullRequestRead {
  readonly provider: SourceControlProviderKind;
  /** Canonical lowercase host, e.g. `github.com` or `github.acme.internal`. */
  readonly host?: string | undefined;
  /** `owner/name`, as the host spells it. */
  readonly repository: string;
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly headBranch: string;
  readonly state: PullRequestState;
  /** Absent where the read cannot tell drafts apart. */
  readonly isDraft?: boolean | undefined;
  readonly settledAt?: string | null | undefined;
  /** Armed or queued to merge; absent where the read does not say. */
  readonly autoMergeEnabled?: boolean | undefined;
  /** True when the pull request originates from a fork / cross-repository source. */
  readonly isCrossRepository?: boolean | undefined;
  /** Branch-rule gate; absent where the read does not say. */
  readonly mergeGate?: PullRequestMergeGate | undefined;
  readonly mergeQueueStatus?: PullRequestMergeQueueStatus | undefined;
  /** Whether the branch must be updated before merging; absent where the read does not know. */
  readonly needsBranchUpdate?: boolean | undefined;
  /** Present only from a read of the pull request itself, which knows its head. */
  readonly checks?:
    | {
        readonly headSha: string | null;
        readonly state: PullRequestChecksState | null;
      }
    | undefined;
}

/** A record and when the read behind each of its parts began. */
export interface StoredPullRequestRecord {
  readonly observation: PullRequestObservation;
  readonly stateReadAtMs: number;
  /** Apart from the state: a read that cannot tell drafts apart says nothing about one. */
  readonly draftReadAtMs: number | null;
  readonly autoMergeReadAtMs: number | null;
  readonly isCrossRepository?: boolean | undefined;
  readonly isCrossRepositoryReadAtMs: number | null;
  readonly mergeGateReadAtMs: number | null;
  readonly mergeQueueReadAtMs: number | null;
  readonly needsBranchUpdateReadAtMs: number | null;
  readonly checksReadAtMs: number | null;
}

/** Two hosts can each have an `owner/name#42`; an address that names none falls back to its provider. */
function pullRequestRecordKey(read: PullRequestRead): string {
  return (
    pullRequestIdentityKey(read) ??
    `${read.provider}:${read.repository.toLowerCase()}#${read.number}`
  );
}

/**
 * The record after one more read, or null where the read changes nothing a
 * client shows (it may still be newer: the times move on regardless).
 */
export function recordPullRequestRead(
  previous: StoredPullRequestRecord | undefined,
  read: PullRequestRead,
  readAtMs: number,
): { readonly record: StoredPullRequestRecord; readonly changed: boolean } {
  const iso = new Date(readAtMs).toISOString();
  const before = previous?.observation;
  const takesState = previous === undefined || readAtMs >= previous.stateReadAtMs;
  const takesDraft =
    read.isDraft !== undefined &&
    (previous?.draftReadAtMs == null || readAtMs >= previous.draftReadAtMs);
  const takesAutoMerge =
    read.autoMergeEnabled !== undefined &&
    (previous?.autoMergeReadAtMs == null || readAtMs >= previous.autoMergeReadAtMs);
  const takesCrossRepository =
    read.isCrossRepository !== undefined &&
    (previous?.isCrossRepositoryReadAtMs == null || readAtMs >= previous.isCrossRepositoryReadAtMs);
  const takesQueue =
    read.mergeQueueStatus !== undefined &&
    (previous?.mergeQueueReadAtMs == null || readAtMs >= previous.mergeQueueReadAtMs);
  const takesMergeGate =
    read.mergeGate !== undefined &&
    (previous?.mergeGateReadAtMs == null || readAtMs >= previous.mergeGateReadAtMs);
  const takesNeedsBranchUpdate =
    read.needsBranchUpdate !== undefined &&
    (previous?.needsBranchUpdateReadAtMs == null || readAtMs >= previous.needsBranchUpdateReadAtMs);
  const takesChecks =
    read.checks !== undefined &&
    (previous?.checksReadAtMs == null || readAtMs >= previous.checksReadAtMs);

  const state = takesState || before === undefined ? read.state : before.state;
  const open = state === "open";
  const isDraft = takesDraft ? read.isDraft : before?.isDraft;
  const settledAt = takesState
    ? read.state === "open"
      ? undefined
      : (read.settledAt ?? (before?.state === read.state ? before.settledAt : undefined))
    : before?.settledAt;
  const autoMergeEnabled = takesAutoMerge ? read.autoMergeEnabled : before?.autoMergeEnabled;
  const isCrossRepository = takesCrossRepository
    ? read.isCrossRepository
    : previous?.isCrossRepository;
  const mergeQueueStatus = open
    ? takesQueue
      ? read.mergeQueueStatus
      : before?.mergeQueueStatus
    : undefined;
  const mergeGate = open ? (takesMergeGate ? read.mergeGate : before?.mergeGate) : undefined;
  const needsBranchUpdate = open
    ? takesNeedsBranchUpdate
      ? read.needsBranchUpdate
      : before?.needsBranchUpdate
    : undefined;
  const checks =
    takesChecks && read.checks !== undefined
      ? { headSha: read.checks.headSha, state: read.checks.state, observedAt: iso }
      : before?.checks;

  const host =
    canonicalSourceControlHost(read.host) ?? canonicalHostFromUrl(read.url) ?? before?.host;

  const observation: PullRequestObservation = {
    provider: read.provider,
    ...(host === undefined ? {} : { host }),
    repository: takesState || before === undefined ? read.repository : before.repository,
    number: read.number,
    sequence: before?.sequence ?? 0,
    observedAt:
      before === undefined || readAtMs >= Date.parse(before.observedAt) ? iso : before.observedAt,
    title: takesState || before === undefined ? read.title : before.title,
    url: takesState || before === undefined ? read.url : before.url,
    headBranch: takesState || before === undefined ? read.headBranch : before.headBranch,
    state,
    ...(isDraft === undefined ? {} : { isDraft }),
    ...(settledAt == null ? {} : { settledAt }),
    ...(autoMergeEnabled === undefined ? {} : { autoMergeEnabled }),
    ...(mergeGate === undefined ? {} : { mergeGate }),
    ...(mergeQueueStatus === undefined ? {} : { mergeQueueStatus }),
    ...(needsBranchUpdate === undefined ? {} : { needsBranchUpdate }),
    ...(checks === undefined ? {} : { checks }),
  };
  const record: StoredPullRequestRecord = {
    observation,
    stateReadAtMs: takesState ? readAtMs : (previous?.stateReadAtMs ?? readAtMs),
    draftReadAtMs: takesDraft ? readAtMs : (previous?.draftReadAtMs ?? null),
    autoMergeReadAtMs: takesAutoMerge ? readAtMs : (previous?.autoMergeReadAtMs ?? null),
    ...(isCrossRepository === undefined ? {} : { isCrossRepository }),
    isCrossRepositoryReadAtMs: takesCrossRepository
      ? readAtMs
      : (previous?.isCrossRepositoryReadAtMs ?? null),
    mergeQueueReadAtMs: takesQueue ? readAtMs : (previous?.mergeQueueReadAtMs ?? null),
    mergeGateReadAtMs: takesMergeGate ? readAtMs : (previous?.mergeGateReadAtMs ?? null),
    needsBranchUpdateReadAtMs: takesNeedsBranchUpdate
      ? readAtMs
      : (previous?.needsBranchUpdateReadAtMs ?? null),
    checksReadAtMs: takesChecks ? readAtMs : (previous?.checksReadAtMs ?? null),
  };
  return { record, changed: before === undefined || !sameShownRecord(before, observation) };
}

/** Whether two records show the same thing, whatever their times. */
function sameShownRecord(left: PullRequestObservation, right: PullRequestObservation): boolean {
  return (
    left.host === right.host &&
    left.repository === right.repository &&
    left.title === right.title &&
    left.url === right.url &&
    left.headBranch === right.headBranch &&
    left.state === right.state &&
    left.isDraft === right.isDraft &&
    left.settledAt === right.settledAt &&
    left.autoMergeEnabled === right.autoMergeEnabled &&
    left.mergeGate === right.mergeGate &&
    left.mergeQueueStatus === right.mergeQueueStatus &&
    left.needsBranchUpdate === right.needsBranchUpdate &&
    left.checks?.headSha === right.checks?.headSha &&
    left.checks?.state === right.checks?.state
  );
}

/** A read's result and when it began, which is how it is weighed against the records. */
export interface ObservedRead<A> {
  readonly result: A;
  /** On the server's clock; the `observedAt` of the records this read made. */
  readonly observedAt: string;
}

interface ListedHead {
  readonly baseBranch: string;
  readonly headBranch: string;
  readonly headSha?: string;
  readonly number: number;
  readonly isCrossRepository?: boolean;
}

interface BranchStatusInput {
  readonly repositoryKey: string;
  readonly branch: string;
  readonly headSha: string;
  readonly sinceMs: number;
  readonly settledSinceMs?: number;
}

const isBranchHead = Schema.is(
  Schema.Struct({
    number: Schema.Number,
    headBranch: Schema.String,
    baseBranch: Schema.NonEmptyString,
    headSha: Schema.NonEmptyString,
    isCrossRepository: Schema.Literal(false),
  }),
);

// The service projects lookup answers into stream records without the base
// or commit. Read those from the original branch answer. A number lookup
// alone cannot say which PR currently represents this branch.
function verifiedBranchHead(result: unknown, read: PullRequestRead): ListedHead | null {
  if (
    read.provider !== "github" ||
    read.isCrossRepository !== false ||
    typeof result !== "object" ||
    result === null ||
    !("branches" in result) ||
    !(result.branches instanceof Map)
  )
    return null;
  const row: unknown = result.branches.get(read.headBranch);
  if (!isBranchHead(row) || row.number !== read.number || row.headBranch !== read.headBranch)
    return null;
  return {
    number: read.number,
    headBranch: read.headBranch,
    headSha: row.headSha,
    baseBranch: row.baseBranch,
  };
}

export interface PullRequestObservationsShape {
  /**
   * Runs `read`, a call that goes to the host, and records what it said about
   * each pull request. A failed read records nothing; recording never fails.
   */
  readonly observe: <A, E, R>(
    read: Effect.Effect<A, E, R>,
    toReads: (result: A) => ReadonlyArray<PullRequestRead>,
  ) => Effect.Effect<ObservedRead<A>, E, R>;
  /** Only complete open lists can identify a unique head for automatic status reads. */
  readonly rememberOpenList: (
    repositoryKey: string,
    rows: readonly ListedHead[],
    observedAt: string,
  ) => void;
  readonly discardOpenLists: () => void;
  readonly listedPullRequest: (
    input: BranchStatusInput,
  ) => Effect.Effect<VcsStatusRemoteResult["pr"]>;
  readonly branchPullRequest: (
    input: BranchStatusInput & { readonly openOnly: boolean },
  ) => Effect.Effect<VcsStatusRemoteResult["pr"]>;
  /** Every record kept, oldest change first, then each change as it lands. */
  readonly stream: Stream.Stream<PullRequestObservation>;
  /**
   * What is already known about a thread's pull requests, with no call to the
   * host: the one from its branch in the repository at `repositoryKey` (its
   * remote's host and whole path, RepositoryIdentity.canonicalKey), and the
   * ones at `urls`. Pull requests nobody has read yet are left out.
   */
  readonly known: (input: {
    readonly repositoryKey: string | null;
    readonly branch: string | null;
    readonly urls: ReadonlyArray<string>;
  }) => Effect.Effect<ReadonlyArray<PullRequestObservation>>;
  /**
   * Drop all retained records and advance the generation so reads already in
   * flight under a previous host account cannot repopulate observations.
   */
  readonly clear?: Effect.Effect<void>;
}

export class PullRequestObservations extends Context.Service<
  PullRequestObservations,
  PullRequestObservationsShape
>()("threadlines/pullRequest/PullRequestObservations") {}

interface State {
  readonly generation: number;
  readonly sequence: number;
  readonly records: ReadonlyMap<string, StoredPullRequestRecord>;
}

export const make = Effect.gen(function* () {
  const pubsub = yield* PubSub.unbounded<PullRequestObservation>();
  const state = yield* Ref.make<State>({ generation: 0, sequence: 0, records: new Map() });

  // Keep only the fields status needs that the observation stream lacks.
  // A newer observation of the PR takes precedence over this listing.
  const lists = new Map<string, { readAtMs: number; heads: Map<string, ListedHead | null> }>();
  const branches = new Map<string, { readAtMs: number; head: ListedHead }>();
  const branchKey = (repositoryKey: string, branch: string) => `${repositoryKey}\0${branch}`;
  let revision = 0;
  const discardOpenLists = () => {
    revision++;
    lists.clear();
    branches.clear();
  };
  const rememberOpenList: PullRequestObservationsShape["rememberOpenList"] = (
    key,
    rows,
    observedAt,
  ) => {
    const readAtMs = Date.parse(observedAt);
    if ((lists.get(key)?.readAtMs ?? -Infinity) > readAtMs) return;
    const heads = new Map<string, ListedHead | null>();
    for (const { headBranch, headSha, baseBranch, number, isCrossRepository } of rows) {
      if (isCrossRepository === true) continue;
      heads.set(
        headBranch,
        !heads.has(headBranch) && isCrossRepository === false && headSha
          ? { headBranch, headSha, baseBranch, number }
          : null,
      );
    }
    lists.delete(key);
    lists.set(key, { readAtMs, heads });
    if (lists.size > 64) lists.delete(lists.keys().next().value!);
  };
  const readHead = (input: BranchStatusInput, includeLookups: boolean, openOnly: boolean) =>
    Ref.get(state).pipe(
      Effect.map(({ records }) => {
        const list = lists.get(input.repositoryKey);
        const lookup = includeLookups
          ? branches.get(branchKey(input.repositoryKey, input.branch))
          : undefined;
        const listIsCurrent = list !== undefined && (!lookup || list.readAtMs >= lookup.readAtMs);
        // An omitted branch can still have settled history. A null entry
        // means the list found ambiguous heads and blocks any older lookup.
        const useList = listIsCurrent && list.heads.has(input.branch);
        const readAtMs = useList ? list.readAtMs : lookup?.readAtMs;
        const head = useList ? list.heads.get(input.branch) : lookup?.head;
        if (readAtMs === undefined || !head || head.headSha !== input.headSha) return null;
        const stored = records.get(`${input.repositoryKey}#${head.number}`);
        if (!stored || stored.stateReadAtMs !== readAtMs || stored.isCrossRepository !== false)
          return null;
        const row = stored.observation;
        if (row.provider !== "github" || row.headBranch !== input.branch) return null;
        if (row.state === "open") {
          if (readAtMs <= input.sinceMs || (listIsCurrent && !useList)) return null;
        } else if (openOnly || useList || readAtMs <= (input.settledSinceMs ?? input.sinceMs)) {
          return null;
        }
        return {
          number: row.number,
          title: row.title,
          url: row.url,
          state: row.state,
          baseRef: head.baseBranch,
          headRef: row.headBranch,
          ...(row.autoMergeEnabled === undefined ? {} : { autoMergeEnabled: row.autoMergeEnabled }),
        };
      }),
    );

  const record = (
    reads: ReadonlyArray<PullRequestRead>,
    readAtMs: number,
    expectedGeneration: number,
    result: unknown,
    startedRevision: number,
  ) =>
    Ref.modify(state, (current): [ReadonlyArray<PullRequestObservation>, State] => {
      if (current.generation !== expectedGeneration) {
        return [[], current];
      }
      const records = new Map(current.records);
      let sequence = current.sequence;
      const changed: PullRequestObservation[] = [];
      for (const read of reads) {
        const key = pullRequestRecordKey(read);
        const head = startedRevision === revision ? verifiedBranchHead(result, read) : null;
        if (head) {
          const host = canonicalSourceControlHost(read.host) ?? canonicalHostFromUrl(read.url);
          const id = branchKey(`${host}/${read.repository.toLowerCase()}`, read.headBranch);
          if ((branches.get(id)?.readAtMs ?? -Infinity) <= readAtMs) {
            branches.delete(id);
            branches.set(id, { readAtMs, head });
            if (branches.size > MAX_RECORDS) branches.delete(branches.keys().next().value!);
          }
        }
        const next = recordPullRequestRead(records.get(key), read, readAtMs);
        const stored = next.changed
          ? {
              ...next.record,
              observation: { ...next.record.observation, sequence: ++sequence },
            }
          : next.record;
        // Re-inserting keeps the map in order of change, oldest first.
        records.delete(key);
        records.set(key, stored);
        if (next.changed) changed.push(stored.observation);
      }
      while (records.size > MAX_RECORDS) {
        const oldest = records.keys().next().value;
        if (oldest === undefined) break;
        records.delete(oldest);
      }
      return [changed, { generation: current.generation, sequence, records }];
    }).pipe(
      Effect.flatMap((changed) =>
        changed.length > 0 ? PubSub.publishAll(pubsub, changed) : Effect.void,
      ),
    );

  const observe: PullRequestObservationsShape["observe"] = (read, toReads) =>
    Effect.gen(function* () {
      const startGeneration = (yield* Ref.get(state)).generation;
      const startedAtMs = yield* Clock.currentTimeMillis;
      const startedRevision = revision;
      const result = yield* read;
      yield* Effect.suspend(() =>
        record(toReads(result), startedAtMs, startGeneration, result, startedRevision),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("pull request observation failed", { cause: String(cause) }),
        ),
      );
      return { result, observedAt: new Date(startedAtMs).toISOString() };
    });

  const clear: NonNullable<PullRequestObservationsShape["clear"]> = Ref.update(
    state,
    (current) => ({
      generation: current.generation + 1,
      sequence: current.sequence,
      records: new Map(),
    }),
  );

  // Subscribed before the snapshot is read, so nothing recorded in between is lost.
  const stream = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(pubsub);
      const current = yield* Ref.get(state);
      const snapshot = Array.from(current.records.values(), (entry) => entry.observation).toSorted(
        (left, right) => left.sequence - right.sequence,
      );
      return Stream.concat(
        Stream.fromIterable(snapshot),
        Stream.fromSubscription(subscription).pipe(
          Stream.filter((observation) => observation.sequence > current.sequence),
        ),
      );
    }),
  );

  const known: PullRequestObservationsShape["known"] = (input) =>
    Ref.get(state).pipe(
      Effect.map((current) => {
        // Matched on the address, host (including explicit non-default port)
        // and whole path, so another host's, another port's, or another
        // group's `owner/name` with the same branch never answers.
        const repositoryKeyLower = input.repositoryKey?.trim().toLowerCase() ?? null;
        const repositoryPrefix = repositoryKeyLower === null ? null : `${repositoryKeyLower}/`;
        const azureRepositoryScope =
          input.repositoryKey === null
            ? null
            : canonicalAzureDevOpsRepositoryScope(input.repositoryKey);
        const repositoryKeyHost =
          input.repositoryKey === null
            ? null
            : canonicalSourceControlHost(input.repositoryKey.split("/")[0]);
        const urls = new Set(input.urls);
        const urlIdentityKeys = new Set<string>();
        for (const url of input.urls) {
          const allowedHosts = new Set<string>();
          if (repositoryKeyHost !== null) {
            allowedHosts.add(repositoryKeyHost);
          }
          const urlHost = canonicalHostFromUrl(url);
          if (urlHost !== null) {
            allowedHosts.add(urlHost);
          }
          const parsed = parseChangeRequestUrl(
            url,
            allowedHosts.size > 0 ? { allowedHosts } : undefined,
          );
          if (parsed !== null) {
            const key = pullRequestIdentityKey({
              url,
              host: parsed.host,
              repository: parsed.repository,
              number: parsed.number,
            });
            if (key !== null) {
              urlIdentityKeys.add(key);
            }
          }
        }
        return Array.from(current.records.values())
          .filter((entry) => {
            const observation = entry.observation;
            if (urls.has(observation.url)) {
              return true;
            }
            if (urlIdentityKeys.size > 0) {
              const obsKey = pullRequestIdentityKey(observation);
              if (obsKey !== null && urlIdentityKeys.has(obsKey)) {
                return true;
              }
            }
            if (
              entry.isCrossRepository === true ||
              (observation.provider === "gitea" && entry.isCrossRepository !== false) ||
              input.branch === null ||
              observation.headBranch !== input.branch
            ) {
              return false;
            }
            if (azureRepositoryScope !== null && observation.provider === "azure-devops") {
              const obsScope =
                canonicalAzureDevOpsRepositoryScope(observation.url) ??
                `dev.azure.com/${observation.repository.toLowerCase()}`;
              return obsScope === azureRepositoryScope;
            }
            if (repositoryKeyLower !== null) {
              const obsHost =
                canonicalSourceControlHost(observation.host) ??
                canonicalHostFromUrl(observation.url);
              const requireExactAuthority =
                observation.provider === "gitea" || (repositoryKeyHost?.includes(":") ?? false);
              if (obsHost !== null) {
                if (`${obsHost}/${observation.repository.toLowerCase()}` === repositoryKeyLower) {
                  return true;
                }
                if (requireExactAuthority) {
                  return false;
                }
              }
              if (
                !requireExactAuthority &&
                repositoryPrefix !== null &&
                normalizeGitRemoteUrl(observation.url).startsWith(repositoryPrefix)
              ) {
                return true;
              }
            }
            return false;
          })
          .map((entry) => entry.observation);
      }),
    );

  return {
    observe,
    stream,
    known,
    clear: clear.pipe(Effect.tap(() => Effect.sync(discardOpenLists))),
    rememberOpenList,
    discardOpenLists,
    listedPullRequest: (input) => readHead(input, false, true),
    branchPullRequest: (input) => readHead(input, true, input.openOnly),
  } satisfies PullRequestObservationsShape;
});

export const layer = Layer.effect(PullRequestObservations, make);
