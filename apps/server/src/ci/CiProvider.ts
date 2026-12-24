/**
 * What a host's CI has to answer for the CI page. GitHub Actions is the only
 * one today (GitHubCiProvider); another host plugs in here and the service,
 * the alerts and the client stay as they are.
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
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import type * as Effect from "effect/Effect";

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
export const RATE_LIMITED = "GitHub rate limit reached. Wait a few minutes and try again.";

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
  /** The host's own event name, e.g. `pull_request`. */
  readonly event?: string;
  /** Only runs that ended in a plain failure (not a timeout, which the host lists apart). */
  readonly failedOnly?: boolean;
  /** Only runs created at or after this ISO time. A re-run keeps its first creation time. */
  readonly createdSince?: string;
  /** Starts at 1. */
  readonly page: number;
  readonly perPage: number;
}

export interface CiRunsPage {
  /** Newest created first. `progress` and `failure` are never set here. */
  readonly runs: ReadonlyArray<CiRun>;
  readonly hasMore: boolean;
}

/** A finished job's log, or its last part when it is very long. */
export interface CiRawLog {
  readonly text: string;
  /** True when the start was left out. */
  readonly truncated: boolean;
}

type Call<A> = Effect.Effect<A, CiProviderError>;

export interface CiProviderShape {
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
  ) => Call<ReadonlyArray<CiJob>>;
  /** Fails with `log-not-ready` until the job has finished. */
  readonly jobLog: (repository: CiProviderRepository, jobId: string) => Call<CiRawLog>;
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

export class CiProvider extends Context.Service<CiProvider, CiProviderShape>()(
  "threadlines/ci/CiProvider",
) {}
