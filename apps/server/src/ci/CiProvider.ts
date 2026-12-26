/**
 * What a host's CI has to answer for the CI page. Each host has one of these
 * (CiProviderRegistry), so the service, the alerts and the client know none of
 * them by name.
 */
import type {
  CiAccess,
  CiDispatchInput,
  CiJob,
  CiRefsResult,
  CiRun,
  CiRunAction,
  CiWorkflow,
} from "@threadlines/contracts";
import {
  sourceControlHostLabel,
  type ChangeRequestProviderKind,
} from "@threadlines/shared/sourceControl";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";

export const CiProviderErrorReason = Schema.Literals([
  "missing-tool",
  "unauthenticated",
  "rate-limited",
  "not-found",
  "log-not-ready",
  "forbidden",
  "failed",
]);
export type CiProviderErrorReason = typeof CiProviderErrorReason.Type;

/** What to say when the host allows no more requests for now. */
export const rateLimitedText = (kind: ChangeRequestProviderKind, host: string) =>
  `${sourceControlHostLabel(kind, host)} rate limit reached. Wait a few minutes and try again.`;

export class CiProviderError extends Schema.TaggedError<CiProviderError>()("CiProviderError", {
  operation: Schema.String,
  reason: CiProviderErrorReason,
  detail: Schema.String,
}) {
  override get message(): string {
    return `CI provider failed in ${this.operation}: ${this.detail}`;
  }
}

/** One repository, and the checkout whose account the calls use. */
export interface CiProviderRepository {
  readonly cwd: string;
  readonly host: string;
  readonly repository: string;
}

export interface CiRunsQuery {
  /** Only this workflow's runs. */
  readonly workflowId?: string;
  readonly branch?: string;
  /** One of the names in the provider's `events`. */
  readonly event?: string;
  /** Only runs that ended in a plain failure (not a timeout, which the host lists apart). */
  readonly failedOnly?: boolean;
  /**
   * Only runs created at or after this ISO time. A re-run keeps its first creation time.
   * A host that can't filter by it stops at the first older run (`sinceCreated`).
   */
  readonly createdSince?: string;
  /** Only runs created at or before this ISO time. Only a host with `history.byTime` knows it. */
  readonly createdUntil?: string;
  /** Starts at 1. */
  readonly page: number;
  readonly perPage: number;
}

export interface CiRunsPage {
  /** Newest created first. `progress` and `failure` are never set here. */
  readonly runs: ReadonlyArray<CiRun>;
  readonly hasMore: boolean;
  /** How many runs match in all, on a host with `history.byTime`. */
  readonly total?: number;
}

/** A finished job's log, or its last part when it is very long. */
export interface CiRawLog {
  /** As `ciLog` reads it: lines may start with a UTC time, and `##[error]` marks what went wrong. */
  readonly text: string;
  /** True when the start was left out. */
  readonly truncated: boolean;
  /** It is only the step that was asked for, so there is nothing left to cut out of it. */
  readonly isStep?: boolean;
}

export interface CiLogQuery {
  readonly runId: string;
  readonly job: CiJob;
  /** Absent for the whole job. Only a host with `logsPerStep` has to look at it. */
  readonly stepNumber?: number;
}

export interface CiJobsOptions {
  /** Just this attempt's own jobs, where `history.attempts` is `readable`. */
  readonly attempt?: number;
  /** Leaves out what takes a further request for each job, such as why one never started. */
  readonly brief?: boolean;
}

type Call<A> = Effect.Effect<A, CiProviderError>;

export interface CiProviderShape {
  readonly kind: ChangeRequestProviderKind;
  /**
   * The events a tab can ask the host for by themselves, beside the newest runs
   * of every kind. Empty where the host has no such filter.
   */
  readonly events: {
    readonly pullRequests: ReadonlyArray<string>;
    readonly releases: ReadonlyArray<string>;
  };
  /** The host keeps a log for each step rather than one for the job. */
  readonly logsPerStep: boolean;
  /** What the Insights tab can be told of the past. */
  readonly history: {
    /** Lists the runs created between two times, and says how many there are. */
    readonly byTime: boolean;
    /** Whether a run's `attempt` counts its re-runs, and whether an earlier one's jobs can be read. */
    readonly attempts: "uncounted" | "counted" | "readable";
    /** A run's jobs are read all at once, not with a request for each. */
    readonly hasJobs: boolean;
  };
  readonly access: (repository: CiProviderRepository) => Call<CiAccess>;
  readonly listRuns: (
    repository: CiProviderRepository,
    access: CiAccess,
    query: CiRunsQuery,
  ) => Call<CiRunsPage>;
  readonly getRun: (
    repository: CiProviderRepository,
    access: CiAccess,
    runId: string,
  ) => Call<CiRun>;
  /** The latest attempt's jobs, with those an earlier attempt already passed. */
  readonly listJobs: (
    repository: CiProviderRepository,
    runId: string,
    options?: CiJobsOptions,
  ) => Call<ReadonlyArray<CiJob>>;
  /** Fails with `log-not-ready` until the job has finished. */
  readonly jobLog: (repository: CiProviderRepository, query: CiLogQuery) => Call<CiRawLog>;
  /** Only workflows that can be started by hand. */
  readonly listWorkflows: (
    repository: CiProviderRepository,
    access: CiAccess,
  ) => Call<ReadonlyArray<CiWorkflow>>;
  /** Branches and tags with `query` in their name, one with just that name first. An empty one matches all. */
  readonly listRefs: (repository: CiProviderRepository, query: string) => Call<CiRefsResult>;
  /** The new run's id, or null where the host does not say. */
  readonly dispatch: (
    repository: CiProviderRepository,
    input: Pick<CiDispatchInput, "workflowId" | "ref" | "inputs">,
  ) => Call<string | null>;
  readonly runAction: (
    repository: CiProviderRepository,
    runId: string,
    action: CiRunAction,
  ) => Call<void>;
  /** Forget anything kept for the signed-in account. */
  readonly invalidateAuthCaches: Effect.Effect<void>;
}

export interface CiProviderRegistryShape {
  /** Null for a host whose CI this build doesn't read. */
  readonly get: (kind: ChangeRequestProviderKind) => CiProviderShape | null;
  readonly invalidateAuthCaches: Effect.Effect<void>;
}

export class CiProviderRegistry extends Context.Service<
  CiProviderRegistry,
  CiProviderRegistryShape
>()("threadlines/ci/CiProviderRegistry") {}

export function fromProviders(providers: ReadonlyArray<CiProviderShape>): CiProviderRegistryShape {
  const byKind = new Map(providers.map((provider) => [provider.kind, provider]));
  return {
    get: (kind) => byKind.get(kind) ?? null,
    invalidateAuthCaches: Effect.forEach(providers, (provider) => provider.invalidateAuthCaches, {
      discard: true,
    }),
  };
}

/** `createdSince` for a host that lists the newest first and has no filter for it. */
export function sinceCreated(page: CiRunsPage, createdSince: string | undefined): CiRunsPage {
  if (createdSince === undefined) return page;
  const since = Date.parse(createdSince);
  const runs = page.runs.filter((run) => Date.parse(run.createdAt) >= since);
  return { runs, hasMore: page.hasMore && runs.length === page.runs.length };
}
