import { createHash } from "node:crypto";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";

import type {
  PullRequestAction,
  PullRequestActivity,
  PullRequestCapabilities,
  PullRequestListState,
  PullRequestMergeMethod,
  PullRequestReviewCommentDraft,
} from "@threadlines/contracts";
import { formatSchemaError } from "@threadlines/shared/schemaJson";

import type * as AzureDevOpsCliModule from "../sourceControl/AzureDevOpsCli.ts";
import {
  AZURE_DEVOPS_BINARY_LIMIT_EXCEEDED_MARKER,
  AzureDevOpsCli,
} from "../sourceControl/AzureDevOpsCli.ts";
import {
  AZURE_DEVOPS_BLOB_BATCH_SIZE,
  AZURE_DEVOPS_BLOB_ZIP_MAX_BYTES,
  AzureDevOpsZipSizeLimitError,
  buildAzureDevOpsUnifiedDiff,
  extractAzureDevOpsBlobsFromZip,
  isValidGitBlobSha,
  type ExtractedAzureDevOpsBlob,
} from "./azureDevOpsDiff.ts";
import {
  azureDevOpsPullRequestMatchesRepository,
  azureDevOpsTargetHasFullCoordinates,
  buildAzureDevOpsConversationThreadBody,
  buildAzureDevOpsInlineReviewThreadBody,
  buildAzureDevOpsItemsBatchBody,
  buildAzureDevOpsThreadReplyBody,
  buildAzureDevOpsThreadResolutionBody,
  decodeAzureDevOpsCommitsJson,
  decodeAzureDevOpsConnectionDataViewerJson,
  decodeAzureDevOpsIterationChangesJson,
  decodeAzureDevOpsIterationsJson,
  decodeAzureDevOpsItemsBatchJson,
  decodeAzureDevOpsPolicyEvaluationsPageJson,
  decodeAzureDevOpsPullRequestJson,
  decodeAzureDevOpsPullRequestListJson,
  decodeAzureDevOpsPullRequestPageJson,
  decodeAzureDevOpsPullRequestStatusesJson,
  decodeAzureDevOpsRepositoryIdentityJson,
  decodeAzureDevOpsRepositoryJson,
  decodeAzureDevOpsThreadRootCommentIdJson,
  decodeAzureDevOpsViewerJson,
  deriveAzureDevOpsChecksAndPolicies,
  deriveAzureDevOpsReviewDecision,
  partitionAzureDevOpsThreadsJson,
  type AzureDevOpsIterationChange,
  type AzureDevOpsPolicyEvaluationsPage,
  type AzureDevOpsPullRequestRow,
  type AzureDevOpsPullRequestStatus,
  type AzureDevOpsRepositoryApiTarget,
} from "./azureDevOpsPullRequest.ts";
import {
  PullRequestProviderError,
  type ProviderChangeRequest,
  type ProviderChangeRequestLookup,
  type ProviderChangeRequestSummary,
  type PullRequestProviderApi,
} from "./PullRequestProvider.ts";

const PROVIDER_KIND = "azure-devops" as const;
const REST_API_VERSION = "7.1";
// `az devops invoke` parses `--api-version` by stripping `-preview` and calling
// `float(...)`, so `7.1-preview` works while `7.1-preview.1` throws `ValueError`.
const PREVIEW_API_VERSION = "7.1-preview";
/** A merge waits on Azure settling its branch policies. */
const MERGE_TIMEOUT_MS = 60_000;
const ITERATION_CHANGES_PAGE_SIZE = 1_000;
const MAX_ITERATION_CHANGE_PAGES = 10;
const MERGED_LIST_PAGE_SIZE = 200;
const MERGED_LIST_MAX_ROWS = 2_000;
const ITEMS_BATCH_SIZE = 100;
// `az devops invoke` prints only the JSON body (not HTTP response headers such
// as `x-ms-continuationtoken`), so request up to 1,000 commits in one page.
const MAX_COMMITS_PER_REQUEST = 1_000;
const LOOKUP_CONCURRENCY = 4;
const LOOKUP_PAGE_SIZE = 50;
const PARTIAL_REVIEW_RETRY_TTL_MS = 10 * 60_000;
const PARTIAL_REVIEW_RETRY_MAX_ENTRIES = 64;
const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Everything Azure DevOps supports here. Diffs are assembled from iteration
 * changes and batched Git blobs, and review threads, replies, resolution, and
 * votes use `az devops invoke` and `az repos pr set-vote` so both Entra ID
 * (`az login`) and PAT (`az devops login` / `AZURE_DEVOPS_EXT_PAT`) sessions
 * work uniformly.
 */
export const AZURE_DEVOPS_PULL_REQUEST_CAPABILITIES: PullRequestCapabilities = {
  diff: true,
  comment: true,
  actions: [
    "merge",
    "close",
    "reopen",
    "ready",
    "draft",
    "enable-auto-merge",
    "disable-auto-merge",
  ],
  // Azure squashes as a completion option; it has no rebase strategy of its own.
  mergeMethods: ["merge", "squash"],
  updateMethods: [],
  reactions: false,
  review: {
    inlineComment: true,
    reply: true,
    resolve: true,
    verdicts: ["comment", "approve", "request-changes"],
  },
  // `az repos pr reviewer add` and `remove` name identities, and nothing in
  // `az repos` lists the ones a repository could name: that lives behind the
  // identity and graph APIs, a different service with its own permissions. So
  // the page takes a name here rather than a menu built out of a guess.
  reviewers: { request: true, listCandidates: false },
  // Title and description travel on `az repos pr update`; both conversation
  // and inline thread comments update via `pullRequestThreadComments`.
  edit: { pullRequest: true, comment: true },
};

/** Turns an `az` failure into the reason the page renders an action for. */
export function classifyAzureDevOpsFailure(detail: string): PullRequestProviderError["reason"] {
  const lower = detail.toLowerCase();
  if (
    lower.includes("not available on path") ||
    lower.includes("command not found") ||
    lower.includes("enoent") ||
    lower.includes("extension azure-devops") ||
    (lower.includes("azure-devops") && lower.includes("extension"))
  ) {
    return "missing-tool";
  }
  if (
    lower.includes("not authenticated") ||
    lower.includes("az devops login") ||
    lower.includes("az login") ||
    lower.includes("not logged in") ||
    lower.includes("unauthorized") ||
    lower.includes("not authorized") ||
    lower.includes("tf400813") ||
    lower.includes("authentication")
  ) {
    return "unauthenticated";
  }
  if (lower.includes("rate limit") || lower.includes("too many requests")) {
    return "rate-limited";
  }
  return "failed";
}

/** The line of an `az` failure worth showing; the CLI stacks its own wrapper. */
function lastFailureLine(detail: string): string {
  const lines = detail
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.length > 1 ? (lines[lines.length - 1] ?? detail.trim()) : detail.trim();
}

function toProviderError(operation: string, error: AzureDevOpsCliModule.AzureDevOpsCliError) {
  return new PullRequestProviderError({
    provider: PROVIDER_KIND,
    operation,
    reason: classifyAzureDevOpsFailure(error.detail),
    detail: lastFailureLine(error.detail),
  });
}

function decodeError(operation: string, subject: string, failure: Cause.Cause<Schema.SchemaError>) {
  return new PullRequestProviderError({
    provider: PROVIDER_KIND,
    operation,
    reason: "failed",
    detail: `Azure DevOps CLI returned invalid ${subject} JSON: ${formatSchemaError(failure)}`,
  });
}

/** Refuses a call this host declares it cannot make, should one ever reach it. */
function unsupported(operation: string, detail: string) {
  return Effect.fail(
    new PullRequestProviderError({
      provider: PROVIDER_KIND,
      operation,
      reason: "failed",
      detail,
    }),
  );
}

function isBinaryLimitExceededError(error: AzureDevOpsCliModule.AzureDevOpsCliError): boolean {
  return error.detail.includes(AZURE_DEVOPS_BINARY_LIMIT_EXCEEDED_MARKER);
}

const TRANSIENT_SERVER_ERROR_PATTERN =
  /\b(?:http(?:\s+(?:error|status))?\s*:?\s*5\d{2}|502\s+bad\s+gateway|503\s+service\s+unavailable|504\s+gateway\s+timeout|service\s+unavailable|gateway\s+timeout|timed?\s+out|etimedout|econnreset)\b/iu;

const NOT_FOUND_DETAIL_PATTERN =
  /\b(?:http(?:\s+(?:error|status))?\s*:?\s*404|status(?:\s+code)?\s*:?\s*404|404\s+not\s+found|resource\s+not\s+found|pull\s+request[^\n]*not\s+found|blob\s+not\s+found|does\s+not\s+exist|tf401174|tf401019|tf401180)\b/iu;

const ACCESS_DENIED_DETAIL_PATTERN =
  /\b(?:http(?:\s+(?:error|status))?\s*:?\s*403|status(?:\s+code)?\s*:?\s*403|403\s+forbidden|forbidden|access\s+denied|tf401027|vs800075)\b/iu;

function isNotFoundDetail(detail: string): boolean {
  if (TRANSIENT_SERVER_ERROR_PATTERN.test(detail)) {
    return false;
  }
  return NOT_FOUND_DETAIL_PATTERN.test(detail);
}

function isNotFoundCliError(error: AzureDevOpsCliModule.AzureDevOpsCliError): boolean {
  return isNotFoundDetail(error.detail);
}

function isAccessDeniedDetail(detail: string): boolean {
  if (TRANSIENT_SERVER_ERROR_PATTERN.test(detail)) {
    return false;
  }
  return ACCESS_DENIED_DETAIL_PATTERN.test(detail);
}

function latestIsoTimestamp(base: string, candidate: string | null | undefined): string {
  if (!candidate) {
    return base;
  }
  const baseMs = Date.parse(base);
  const candidateMs = Date.parse(candidate);
  if (Number.isNaN(candidateMs)) {
    return base;
  }
  if (Number.isNaN(baseMs) || candidateMs > baseMs) {
    return candidate;
  }
  return base;
}

function statusArgs(state: PullRequestListState): ReadonlyArray<string> {
  switch (state) {
    case "open":
      return ["--status", "active"];
    case "merged":
      return ["--status", "completed"];
    case "closed":
      return ["--status", "abandoned"];
  }
}

/**
 * Azure moves a pull request by setting its state rather than by named
 * commands: completing it is the merge, abandoning it the close, and
 * reactivating it the reopen. Squashing is a completion option of its own.
 */
function actionArgs(
  action: PullRequestAction,
  mergeMethod: PullRequestMergeMethod | undefined,
): ReadonlyArray<string> {
  const squash = ["--squash", mergeMethod === "squash" ? "true" : "false"];
  switch (action) {
    case "merge":
      return ["--status", "completed", ...squash];
    // Auto-complete is Azure's own name for it: the pull request stays active
    // and Azure completes it once its policies pass, with the squash choice
    // stored alongside as it is for a merge now.
    case "enable-auto-merge":
      return ["--auto-complete", "true", ...squash];
    case "disable-auto-merge":
      return ["--auto-complete", "false"];
    case "ready":
      return ["--draft", "false"];
    case "draft":
      return ["--draft", "true"];
    case "close":
      return ["--status", "abandoned"];
    case "reopen":
      return ["--status", "active"];
    // Never reached: this host does not declare these actions, so nothing offers them.
    case "update-branch":
    case "rerun-failed-checks":
      return [];
  }
}

/**
 * A reviewer Azure could be given: an email address, a display name or an
 * identity guid, and nothing that starts with a dash. The dash is the point:
 * these are argv, and a value shaped like a flag would become one.
 */
function isReviewerName(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && !trimmed.startsWith("-");
}

const POSITIVE_INT_PATTERN = /^[1-9]\d*$/;
const AZURE_COMMENT_ID_PATTERN = /^([1-9]\d*):([1-9]\d*)$/;

function parseAzureThreadId(value: string): string | null {
  const trimmed = value.trim();
  return POSITIVE_INT_PATTERN.test(trimmed) ? trimmed : null;
}

function parseAzureCommentId(
  value: string,
): { readonly threadId: string; readonly commentId: string } | null {
  const match = AZURE_COMMENT_ID_PATTERN.exec(value.trim());
  if (!match || !match[1] || !match[2]) {
    return null;
  }
  return { threadId: match[1], commentId: match[2] };
}

function stripLeadingAzureSlash(path: string): string {
  return path.replace(/^\/+/u, "");
}

/**
 * `az repos pr list` names a repository by its own name and takes the
 * organization and project from the checkout it detects, so the recorded path's
 * last segment is what it is handed.
 */
function repositoryName(repository: string): string {
  const segments = repository
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0 && segment !== "_git");
  return segments.at(-1) ?? repository.trim();
}

function chunkArray<A>(items: ReadonlyArray<A>, size: number): ReadonlyArray<ReadonlyArray<A>> {
  const chunks: Array<ReadonlyArray<A>> = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

interface PartialReviewRetryEntry {
  readonly expiresAt: number;
  readonly postedCounts: Map<string, number>;
}

function resolveDraftSideAndLine(comment: PullRequestReviewCommentDraft): {
  readonly side: "left" | "right";
  readonly line: number;
} {
  switch (comment.position.kind) {
    case "added":
      return { side: "right", line: comment.position.newLine };
    case "deleted":
      return { side: "left", line: comment.position.oldLine };
    case "context":
      return comment.position.side === "left"
        ? { side: "left", line: comment.position.oldLine }
        : { side: "right", line: comment.position.newLine };
  }
}

export const make = Effect.fn("makeAzureDevOpsPullRequestProvider")(function* () {
  const azure = yield* AzureDevOpsCli;

  // `--detect true` reads the organization, project and repository from the
  // checkout's own remote, which is the only place `az repos` learns all three.
  const detectArgs = ["--detect", "true"] as const;

  // Tracks comments already posted during a partially failed multi-step review
  // submission so an immediate retry does not duplicate comments that landed.
  const partialReviewRetries = new Map<string, PartialReviewRetryEntry>();

  const prunePartialRetries = (now: number) => {
    for (const [key, entry] of partialReviewRetries) {
      if (entry.expiresAt <= now) {
        partialReviewRetries.delete(key);
      }
    }
    while (partialReviewRetries.size > PARTIAL_REVIEW_RETRY_MAX_ENTRIES) {
      const oldestKey = partialReviewRetries.keys().next().value;
      if (oldestKey === undefined) break;
      partialReviewRetries.delete(oldestKey);
    }
  };

  const run = (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    readonly textArgs?: Readonly<Record<string, string>>;
    readonly timeoutMs?: number;
  }) =>
    azure
      .execute({
        cwd: input.cwd,
        args: [...input.args, "--only-show-errors", "--output", "json"],
        ...(input.textArgs === undefined ? {} : { textArgs: input.textArgs }),
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      })
      .pipe(Effect.mapError((error) => toProviderError(input.operation, error)));

  const read = <A>(input: {
    readonly operation: string;
    readonly subject: string;
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    readonly decode: (raw: string) => Result.Result<A, Cause.Cause<Schema.SchemaError>>;
  }) =>
    run(input).pipe(
      Effect.flatMap((output) => {
        const decoded = input.decode(output.stdout.trim());
        return Result.isSuccess(decoded)
          ? Effect.succeed(decoded.success)
          : Effect.fail(decodeError(input.operation, input.subject, decoded.failure));
      }),
    );

  const invokeRaw = (input: AzureDevOpsCliModule.AzureDevOpsInvokeInput) =>
    azure
      .invoke({
        apiVersion: REST_API_VERSION,
        ...input,
      })
      .pipe(Effect.mapError((error) => toProviderError(input.operation, error)));

  const invokeRead = <A>(
    input: AzureDevOpsCliModule.AzureDevOpsInvokeInput & {
      readonly subject: string;
      readonly decode: (raw: string) => Result.Result<A, Cause.Cause<Schema.SchemaError>>;
    },
  ) =>
    invokeRaw(input).pipe(
      Effect.flatMap((output) => {
        const decoded = input.decode(output.stdout.trim());
        return Result.isSuccess(decoded)
          ? Effect.succeed(decoded.success)
          : Effect.fail(decodeError(input.operation, input.subject, decoded.failure));
      }),
    );

  const readViewerFromConnectionData = (operation: string, cwd: string, organizationBase: string) =>
    invokeRead({
      operation,
      subject: "connection data",
      cwd,
      organization: organizationBase,
      area: "Location",
      resource: "connectionData",
      apiVersion: PREVIEW_API_VERSION,
      method: "GET",
      decode: decodeAzureDevOpsConnectionDataViewerJson,
    });

  const readViewer = (
    operation: string,
    cwd: string,
    options?: {
      readonly host?: string | undefined;
      readonly organizationBase?: string | null | undefined;
    },
  ) => {
    const resolveFallbackViewer = (fallbackError?: PullRequestProviderError) =>
      Effect.gen(function* () {
        const organizationBase =
          options?.organizationBase ??
          (yield* azure
            .getCheckoutOrganization({
              cwd,
              ...(options?.host === undefined ? {} : { host: options.host }),
            })
            .pipe(Effect.mapError((error) => toProviderError(operation, error))));
        if (organizationBase === null) {
          return fallbackError ? yield* Effect.fail(fallbackError) : null;
        }
        return yield* readViewerFromConnectionData(operation, cwd, organizationBase);
      });

    return run({ operation, cwd, args: ["account", "show", "--query", "user"] }).pipe(
      Effect.flatMap((output) => {
        // `--query user` narrows the payload to the account, so it is nested
        // back under the key the decoder reads to keep one shape for the viewer.
        const decoded = decodeAzureDevOpsViewerJson(`{"user":${output.stdout.trim() || "null"}}`);
        return Result.isSuccess(decoded)
          ? Effect.succeed(decoded.success)
          : Effect.fail(decodeError(operation, "account", decoded.failure));
      }),
      Effect.flatMap((viewer) =>
        viewer !== null ? Effect.succeed<string | null>(viewer) : resolveFallbackViewer(),
      ),
      Effect.catch((accountError) => {
        if (accountError.reason === "missing-tool") {
          return Effect.fail(accountError);
        }
        // PAT-authenticated sessions (`az devops login` / `AZURE_DEVOPS_EXT_PAT`)
        // have no `az login` Entra account; fall back to `_apis/connectionData`.
        return resolveFallbackViewer(accountError);
      }),
    );
  };

  const readPullRequest = (
    operation: string,
    input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host?: string;
      readonly number: number;
    },
  ) =>
    Effect.gen(function* () {
      const row = yield* read({
        operation,
        subject: "pull request",
        cwd: input.cwd,
        args: ["repos", "pr", "show", ...detectArgs, "--id", String(input.number)],
        decode: decodeAzureDevOpsPullRequestJson,
      });
      if (row === null) {
        return yield* Effect.fail(
          new PullRequestProviderError({
            provider: PROVIDER_KIND,
            operation,
            reason: "failed",
            detail: "Azure DevOps said too little about this pull request to show it.",
          }),
        );
      }
      let qualifiedTarget: { readonly repository: string; readonly host?: string } = input;
      // Legacy projects may record only the bare repository name (`tools`).
      // Resolve the checkout's full org/project/repo before verifying so a PR
      // from a same-named repository in another project is rejected.
      if (!azureDevOpsTargetHasFullCoordinates(input)) {
        const detected = yield* read({
          operation,
          subject: "repository",
          cwd: input.cwd,
          args: ["repos", "show", ...detectArgs, "--repository", repositoryName(input.repository)],
          decode: decodeAzureDevOpsRepositoryIdentityJson,
        });
        if (
          detected.organization === null ||
          detected.project === null ||
          detected.repository === null
        ) {
          return yield* Effect.fail(
            new PullRequestProviderError({
              provider: PROVIDER_KIND,
              operation,
              reason: "failed",
              detail: `Could not verify organization and project for ${input.repository}.`,
            }),
          );
        }
        qualifiedTarget = {
          repository: `${detected.organization}/${detected.project}/${detected.repository}`,
        };
      }
      if (!azureDevOpsPullRequestMatchesRepository(row, qualifiedTarget)) {
        return yield* Effect.fail(
          new PullRequestProviderError({
            provider: PROVIDER_KIND,
            operation,
            reason: "failed",
            detail: `Pull request #${input.number} does not belong to ${input.repository}.`,
          }),
        );
      }
      return row;
    });

  const requireRepositoryTarget = (operation: string, row: AzureDevOpsPullRequestRow) =>
    row.repositoryTarget === null
      ? Effect.fail(
          new PullRequestProviderError({
            provider: PROVIDER_KIND,
            operation,
            reason: "failed",
            detail: "Azure DevOps did not report repository coordinates for this pull request.",
          }),
        )
      : Effect.succeed(row.repositoryTarget);

  const prRouteParameters = (target: AzureDevOpsRepositoryApiTarget, number: number) => ({
    project: target.project,
    repositoryId: target.repositoryId,
    pullRequestId: String(number),
  });

  const readIterations = (
    operation: string,
    cwd: string,
    target: AzureDevOpsRepositoryApiTarget,
    number: number,
  ) =>
    invokeRead({
      operation,
      subject: "pull request iterations",
      cwd,
      organization: target.organizationBase,
      area: "git",
      resource: "pullRequestIterations",
      method: "GET",
      routeParameters: prRouteParameters(target, number),
      decode: decodeAzureDevOpsIterationsJson,
    });

  const readIterationChanges = (
    operation: string,
    cwd: string,
    target: AzureDevOpsRepositoryApiTarget,
    number: number,
    iterationId: number,
  ) =>
    Effect.gen(function* () {
      const allChanges: AzureDevOpsIterationChange[] = [];
      let top = ITERATION_CHANGES_PAGE_SIZE;
      let skip = 0;
      let truncated = false;

      for (let pageIndex = 0; pageIndex < MAX_ITERATION_CHANGE_PAGES; pageIndex += 1) {
        const page = yield* invokeRead({
          operation,
          subject: "pull request iteration changes",
          cwd,
          organization: target.organizationBase,
          area: "git",
          resource: "pullRequestIterationChanges",
          method: "GET",
          routeParameters: {
            ...prRouteParameters(target, number),
            iterationId: String(iterationId),
          },
          queryParameters: {
            $compareTo: "0",
            $top: String(top),
            $skip: String(skip),
          },
          decode: decodeAzureDevOpsIterationChangesJson,
        });
        allChanges.push(...page.changes);
        if (page.nextSkip <= 0 || page.nextSkip <= skip) {
          break;
        }
        if (pageIndex === MAX_ITERATION_CHANGE_PAGES - 1) {
          truncated = true;
          break;
        }
        skip = page.nextSkip;
        top = page.nextTop > 0 ? Math.min(page.nextTop, ITERATION_CHANGES_PAGE_SIZE) : top;
      }

      return { changes: allChanges, truncated };
    });

  const resolveMissingBaseObjectIds = (
    operation: string,
    cwd: string,
    target: AzureDevOpsRepositoryApiTarget,
    commonCommitId: string | null,
    changes: ReadonlyArray<AzureDevOpsIterationChange>,
  ) =>
    Effect.gen(function* () {
      if (commonCommitId === null) {
        return changes;
      }
      const missingPaths: string[] = [];
      const seenPaths = new Set<string>();
      for (const change of changes) {
        if (change.kind !== "add" && change.oldObjectId === null) {
          if (!seenPaths.has(change.oldPath)) {
            seenPaths.add(change.oldPath);
            missingPaths.push(change.oldPath);
          }
        }
      }
      if (missingPaths.length === 0) {
        return changes;
      }

      const resolvedByPath = new Map<string, string>();
      for (const batch of chunkArray(missingPaths, ITEMS_BATCH_SIZE)) {
        const batchMap = yield* invokeRead({
          operation,
          subject: "base items batch",
          cwd,
          organization: target.organizationBase,
          area: "git",
          resource: "itemsBatch",
          method: "POST",
          routeParameters: {
            project: target.project,
            repositoryId: target.repositoryId,
          },
          body: buildAzureDevOpsItemsBatchBody(batch, commonCommitId),
          decode: decodeAzureDevOpsItemsBatchJson,
        });
        for (const [path, objectId] of batchMap) {
          resolvedByPath.set(path, objectId);
        }
      }

      return changes.map((change) => {
        if (change.kind === "add" || change.oldObjectId !== null) {
          return change;
        }
        const resolved = resolvedByPath.get(change.oldPath) ?? null;
        return resolved === null ? change : { ...change, oldObjectId: resolved };
      });
    });

  const fetchBlobChunkWithBisection = (
    operation: string,
    cwd: string,
    repoTarget: AzureDevOpsRepositoryApiTarget,
    shas: ReadonlyArray<string>,
    blobs: Map<string, ExtractedAzureDevOpsBlob>,
  ): Effect.Effect<void, AzureDevOpsCliModule.AzureDevOpsCliError | PullRequestProviderError> =>
    Effect.gen(function* () {
      if (shas.length === 0) {
        return;
      }
      const downloadResult = yield* Effect.result(
        azure.invokeBinary({
          operation,
          cwd,
          organization: repoTarget.organizationBase,
          area: "git",
          resource: "blobs",
          method: "POST",
          apiVersion: REST_API_VERSION,
          routeParameters: {
            project: repoTarget.project,
            repositoryId: repoTarget.repositoryId,
          },
          body: shas,
          acceptMediaType: "application/zip",
          maxBytes: AZURE_DEVOPS_BLOB_ZIP_MAX_BYTES,
        }),
      );

      if (Result.isFailure(downloadResult)) {
        const cliError = downloadResult.failure;
        if (isBinaryLimitExceededError(cliError)) {
          if (shas.length > 1) {
            const mid = Math.floor(shas.length / 2);
            yield* fetchBlobChunkWithBisection(
              operation,
              cwd,
              repoTarget,
              shas.slice(0, mid),
              blobs,
            );
            yield* fetchBlobChunkWithBisection(operation, cwd, repoTarget, shas.slice(mid), blobs);
            return;
          }
          // A single blob exceeds the 16 MiB ZIP cap; mark it oversized so all
          // other files in the pull request still render cleanly.
          blobs.set(shas[0]!.toLowerCase(), { bytes: Buffer.alloc(0), oversized: true });
          return;
        }
        return yield* Effect.fail(cliError);
      }

      const extractResult = yield* Effect.result(
        Effect.tryPromise({
          try: () => extractAzureDevOpsBlobsFromZip(downloadResult.success, new Set(shas)),
          catch: (cause): { readonly _tag: "ZipSizeLimit" } | PullRequestProviderError =>
            cause instanceof AzureDevOpsZipSizeLimitError
              ? { _tag: "ZipSizeLimit" }
              : new PullRequestProviderError({
                  provider: PROVIDER_KIND,
                  operation,
                  reason: "failed",
                  detail:
                    cause instanceof Error
                      ? `Could not read Azure DevOps blob archive: ${cause.message}`
                      : "Could not read Azure DevOps blob archive.",
                }),
        }),
      );

      if (Result.isFailure(extractResult)) {
        const cause = extractResult.failure;
        if (cause._tag === "ZipSizeLimit") {
          if (shas.length > 1) {
            const mid = Math.floor(shas.length / 2);
            yield* fetchBlobChunkWithBisection(
              operation,
              cwd,
              repoTarget,
              shas.slice(0, mid),
              blobs,
            );
            yield* fetchBlobChunkWithBisection(operation, cwd, repoTarget, shas.slice(mid), blobs);
            return;
          }
          blobs.set(shas[0]!.toLowerCase(), { bytes: Buffer.alloc(0), oversized: true });
          return;
        }
        return yield* Effect.fail(cause);
      }

      for (const [sha, blob] of extractResult.success) {
        blobs.set(sha, blob);
      }
    });

  const fetchBlobList = (
    operation: string,
    cwd: string,
    repoTarget: AzureDevOpsRepositoryApiTarget,
    shas: ReadonlyArray<string>,
    blobs: Map<string, ExtractedAzureDevOpsBlob>,
  ) =>
    Effect.forEach(
      chunkArray(shas, AZURE_DEVOPS_BLOB_BATCH_SIZE),
      (batch) => fetchBlobChunkWithBisection(operation, cwd, repoTarget, batch, blobs),
      { discard: true },
    );

  const mapBlobFetchError = (
    operation: string,
    error: AzureDevOpsCliModule.AzureDevOpsCliError | PullRequestProviderError,
  ): PullRequestProviderError =>
    error._tag === "PullRequestProviderError" ? error : toProviderError(operation, error);

  const fetchDiffBlobs = (
    operation: string,
    cwd: string,
    target: AzureDevOpsRepositoryApiTarget,
    forkSourceTarget: AzureDevOpsRepositoryApiTarget | null,
    changes: ReadonlyArray<AzureDevOpsIterationChange>,
  ) =>
    Effect.gen(function* () {
      const blobs = new Map<string, ExtractedAzureDevOpsBlob>();
      const baseShas = new Set<string>();
      const headShas = new Set<string>();
      for (const change of changes) {
        if (isValidGitBlobSha(change.oldObjectId)) {
          baseShas.add(change.oldObjectId.toLowerCase());
        }
        if (isValidGitBlobSha(change.newObjectId)) {
          headShas.add(change.newObjectId.toLowerCase());
        }
      }

      if (forkSourceTarget === null) {
        const allShas = Array.from(new Set([...baseShas, ...headShas]));
        yield* fetchBlobList(operation, cwd, target, allShas, blobs).pipe(
          Effect.mapError((error) => mapBlobFetchError(operation, error)),
        );
        return blobs;
      }

      // On fork PRs, base blobs always live in the destination repository while
      // head blobs may only exist in `forkSource.repository`. Fetch them
      // separately so a missing head blob never fails the base blob batch.
      yield* fetchBlobList(operation, cwd, target, Array.from(baseShas), blobs).pipe(
        Effect.mapError((error) => mapBlobFetchError(operation, error)),
      );

      const headOnlyShas = Array.from(headShas).filter((sha) => !blobs.has(sha));
      if (headOnlyShas.length === 0) {
        return blobs;
      }

      const targetHeadResult = yield* Effect.result(
        fetchBlobList(operation, cwd, target, headOnlyShas, blobs),
      );
      if (Result.isFailure(targetHeadResult)) {
        const err = targetHeadResult.failure;
        if (err._tag === "AzureDevOpsCliError" && isNotFoundCliError(err)) {
          const remaining = headOnlyShas.filter((sha) => !blobs.has(sha));
          yield* fetchBlobList(operation, cwd, forkSourceTarget, remaining, blobs).pipe(
            Effect.mapError((forkErr) => mapBlobFetchError(operation, forkErr)),
          );
          return blobs;
        }
        return yield* Effect.fail(mapBlobFetchError(operation, err));
      }

      const missingHeadShas = headOnlyShas.filter((sha) => !blobs.has(sha));
      if (missingHeadShas.length > 0) {
        yield* fetchBlobList(operation, cwd, forkSourceTarget, missingHeadShas, blobs).pipe(
          Effect.mapError((forkErr) => mapBlobFetchError(operation, forkErr)),
        );
      }
      return blobs;
    });

  const readCommits = (
    operation: string,
    cwd: string,
    target: AzureDevOpsRepositoryApiTarget,
    number: number,
  ) =>
    invokeRead({
      operation,
      subject: "pull request commits",
      cwd,
      organization: target.organizationBase,
      area: "git",
      resource: "pullRequestCommits",
      method: "GET",
      routeParameters: prRouteParameters(target, number),
      queryParameters: {
        $top: String(MAX_COMMITS_PER_REQUEST),
      },
      decode: decodeAzureDevOpsCommitsJson,
    });

  const readPolicyEvaluations = (
    operation: string,
    cwd: string,
    target: AzureDevOpsRepositoryApiTarget,
    number: number,
  ) =>
    target.projectId === null || !GUID_PATTERN.test(target.projectId)
      ? Effect.succeed<AzureDevOpsPolicyEvaluationsPage | null>(null)
      : invokeRead({
          operation,
          subject: "policy evaluations",
          cwd,
          organization: target.organizationBase,
          area: "policy",
          resource: "evaluations",
          apiVersion: PREVIEW_API_VERSION,
          method: "GET",
          routeParameters: {
            project: target.projectId,
          },
          queryParameters: {
            artifactId: `vstfs:///CodeReview/CodeReviewId/${target.projectId}/${number}`,
          },
          decode: decodeAzureDevOpsPolicyEvaluationsPageJson,
        }).pipe(Effect.map((page): AzureDevOpsPolicyEvaluationsPage | null => page));

  const readPullRequestStatuses = (
    operation: string,
    cwd: string,
    target: AzureDevOpsRepositoryApiTarget,
    number: number,
  ) =>
    invokeRead({
      operation,
      subject: "pull request statuses",
      cwd,
      organization: target.organizationBase,
      area: "git",
      resource: "pullRequestStatuses",
      method: "GET",
      routeParameters: prRouteParameters(target, number),
      decode: decodeAzureDevOpsPullRequestStatusesJson,
    }).pipe(Effect.map((statuses): ReadonlyArray<AzureDevOpsPullRequestStatus> | null => statuses));

  const toChangeRequest = (row: AzureDevOpsPullRequestRow): ProviderChangeRequest => {
    const reviewDecision = deriveAzureDevOpsReviewDecision(
      row.reviewers,
      undefined,
      row.hasPendingRequiredReviewer,
    );
    return {
      number: row.number,
      title: row.title,
      url: row.url,
      author: row.author,
      headBranch: row.headBranch,
      baseBranch: row.baseBranch,
      ...(row.headSha === undefined ? {} : { headSha: row.headSha }),
      ...(row.mergeCommitShas === undefined ? {} : { mergeCommitShas: row.mergeCommitShas }),
      state: row.state,
      isDraft: row.isDraft,
      // Azure reports no line counts on pull request metadata without reading blobs.
      additions: 0,
      deletions: 0,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      ...(row.state !== "open" && row.closedAt !== null ? { settledAt: row.closedAt } : {}),
      reviewRequestedLogins: row.reviewRequestedLogins,
      ...(reviewDecision === undefined ? {} : { reviewDecision }),
      // Azure keeps labels on work items rather than on the pull request.
      labels: [],
      autoMergeEnabled: row.autoMergeEnabled,
      isCrossRepository: row.isCrossRepository,
    };
  };

  const toLookupSummary = (row: AzureDevOpsPullRequestRow): ProviderChangeRequestSummary => ({
    number: row.number,
    title: row.title,
    url: row.url,
    headBranch: row.headBranch,
    state: row.state,
    isDraft: row.isDraft,
    additions: 0,
    deletions: 0,
    updatedAt: row.updatedAt,
    ...(row.state !== "open" && row.closedAt !== null ? { settledAt: row.closedAt } : {}),
    autoMergeEnabled: row.autoMergeEnabled,
  });

  const provider: PullRequestProviderApi = {
    kind: PROVIDER_KIND,
    capabilities: AZURE_DEVOPS_PULL_REQUEST_CAPABILITIES,

    getViewer: (input) =>
      readViewer(
        "getViewer",
        input.cwd,
        input.host === undefined ? undefined : { host: input.host },
      ),

    listChangeRequests: (input) =>
      read({
        operation: "list",
        subject: "PR list",
        cwd: input.cwd,
        args: [
          "repos",
          "pr",
          "list",
          ...detectArgs,
          "--repository",
          repositoryName(input.repository),
          ...statusArgs(input.state),
          // A web link per row, which is the only url that needs no assembling.
          "--include-links",
          "--top",
          String(input.limit),
        ],
        decode: decodeAzureDevOpsPullRequestListJson,
      }).pipe(Effect.map((rows) => rows.map(toChangeRequest))),

    // `az` cannot filter by time, so this reads back through the completed pull
    // requests, newest first, until a whole page closed before the span.
    listMergedChangeRequests: (input) =>
      Effect.gen(function* () {
        const rows: ProviderChangeRequest[] = [];
        for (let skip = 0; skip < MERGED_LIST_MAX_ROWS; skip += MERGED_LIST_PAGE_SIZE) {
          const page = yield* read({
            operation: "list",
            subject: "PR list",
            cwd: input.cwd,
            args: [
              "repos",
              "pr",
              "list",
              ...detectArgs,
              "--repository",
              repositoryName(input.repository),
              ...statusArgs("merged"),
              "--target-branch",
              input.baseBranch,
              "--include-links",
              "--top",
              String(MERGED_LIST_PAGE_SIZE),
              "--skip",
              String(skip),
            ],
            decode: decodeAzureDevOpsPullRequestPageJson,
          });
          const inSpan = page.rows.filter(
            (row) =>
              row.closedAt === null ||
              (Date.parse(row.closedAt) >= Date.parse(input.mergedSince) &&
                Date.parse(row.closedAt) <= Date.parse(input.mergedUntil)),
          );
          rows.push(...inSpan.map(toChangeRequest));
          if (rows.length >= input.limit) break;
          const beforeSpan =
            page.rows.length > 0 &&
            page.rows.every(
              (row) =>
                row.closedAt !== null && Date.parse(row.closedAt) < Date.parse(input.mergedSince),
            );
          if (page.rawCount < MERGED_LIST_PAGE_SIZE || beforeSpan) return { rows, capped: false };
        }
        return { rows, capped: true };
      }),

    lookupChangeRequests: (input) =>
      Effect.gen(function* () {
        const numbers = new Map<number, ProviderChangeRequestSummary | null>();
        const branches = new Map<string, ProviderChangeRequestSummary | null>();

        const uniqueNumbers = [...new Set(input.numbers)];
        yield* Effect.forEach(
          uniqueNumbers,
          (number) =>
            readPullRequest("lookup", {
              cwd: input.cwd,
              repository: input.repository,
              ...(input.host === undefined ? {} : { host: input.host }),
              number,
            }).pipe(
              Effect.map((row): ProviderChangeRequestSummary | null => toLookupSummary(row)),
              Effect.catchIf(
                (error) =>
                  isNotFoundDetail(error.detail) || error.detail.includes("does not belong to"),
                () => Effect.succeed<ProviderChangeRequestSummary | null>(null),
              ),
              Effect.tap((summary) =>
                Effect.sync(() => {
                  numbers.set(number, summary);
                }),
              ),
            ),
          { concurrency: LOOKUP_CONCURRENCY, discard: true },
        );

        const uniqueBranches = [...new Set(input.branches)];
        if (uniqueBranches.length > 0) {
          const defaultBranch = yield* read({
            operation: "lookup",
            subject: "repository",
            cwd: input.cwd,
            args: [
              "repos",
              "show",
              ...detectArgs,
              "--repository",
              repositoryName(input.repository),
            ],
            decode: decodeAzureDevOpsRepositoryJson,
          }).pipe(
            Effect.map((branch) => Option.fromNullishOr(branch)),
            Effect.catch(() => Effect.succeed(Option.none<string>())),
          );

          const repoArg = repositoryName(input.repository);
          yield* Effect.forEach(
            uniqueBranches,
            (branch) =>
              Effect.gen(function* () {
                const openPage = yield* read({
                  operation: "lookup",
                  subject: "PR branch lookup",
                  cwd: input.cwd,
                  args: [
                    "repos",
                    "pr",
                    "list",
                    ...detectArgs,
                    "--repository",
                    repoArg,
                    `--source-branch=${branch}`,
                    "--status",
                    "active",
                    "--include-links",
                    "--top",
                    String(LOOKUP_PAGE_SIZE),
                  ],
                  decode: decodeAzureDevOpsPullRequestPageJson,
                });
                const sameRepoOpen = openPage.rows.find(
                  (row) => row.state === "open" && !row.isCrossRepository,
                );
                if (sameRepoOpen !== undefined) {
                  branches.set(branch, toLookupSummary(sameRepoOpen));
                  return;
                }
                // A full page of fork or undecodable PRs does not prove no
                // same-repository open PR exists on page 2; leave unanswered
                // rather than falling back to settled history.
                if (openPage.rawCount >= LOOKUP_PAGE_SIZE) {
                  return;
                }
                if (Option.isSome(defaultBranch) && branch === defaultBranch.value) {
                  branches.set(branch, null);
                  return;
                }

                const allPage = yield* read({
                  operation: "lookup",
                  subject: "PR branch lookup",
                  cwd: input.cwd,
                  args: [
                    "repos",
                    "pr",
                    "list",
                    ...detectArgs,
                    "--repository",
                    repoArg,
                    `--source-branch=${branch}`,
                    "--status",
                    "all",
                    "--include-links",
                    "--top",
                    String(LOOKUP_PAGE_SIZE),
                  ],
                  decode: decodeAzureDevOpsPullRequestPageJson,
                });
                const sameRepoAll = allPage.rows.filter((row) => !row.isCrossRepository);
                const openRow = sameRepoAll.find((row) => row.state === "open");
                if (openRow !== undefined) {
                  branches.set(branch, toLookupSummary(openRow));
                  return;
                }
                if (sameRepoAll.length === 0) {
                  if (allPage.rawCount < LOOKUP_PAGE_SIZE) {
                    branches.set(branch, null);
                  }
                  return;
                }
                if (Option.isNone(defaultBranch)) {
                  // Cannot prove this branch is not the default branch; leave
                  // omitted rather than attaching a settled PR to main.
                  return;
                }
                const newest = sameRepoAll.toSorted((left, right) =>
                  right.updatedAt.localeCompare(left.updatedAt),
                )[0];
                branches.set(
                  branch,
                  newest === undefined || branch === defaultBranch.value
                    ? null
                    : toLookupSummary(newest),
                );
              }),
            { concurrency: LOOKUP_CONCURRENCY, discard: true },
          );
        }

        return { numbers, branches } satisfies ProviderChangeRequestLookup;
      }),

    getChangeRequest: (input) =>
      Effect.gen(function* () {
        const row = yield* readPullRequest("detail", input);
        const degradeAuxiliary = <A>(
          effect: Effect.Effect<A | null, PullRequestProviderError>,
        ): Effect.Effect<A | null, PullRequestProviderError> =>
          effect.pipe(
            Effect.catch((error) => {
              // Permanent access-denied / not-found errors degrade cleanly so
              // PATs without Policy Read still render PR details. Transient
              // outages propagate on fresh automation reads so the watcher does
              // not lose its failing-check baseline.
              if (
                !input.fresh ||
                isAccessDeniedDetail(error.detail) ||
                isNotFoundDetail(error.detail)
              ) {
                return Effect.succeed<A | null>(null);
              }
              return Effect.fail(error);
            }),
          );

        const target = row.repositoryTarget;
        const [iterationsResult, policiesPage, statuses] =
          target === null
            ? [null, null, null]
            : yield* Effect.all(
                [
                  degradeAuxiliary(readIterations("detail", input.cwd, target, input.number)),
                  degradeAuxiliary(
                    readPolicyEvaluations("detail", input.cwd, target, input.number),
                  ),
                  degradeAuxiliary(
                    readPullRequestStatuses("detail", input.cwd, target, input.number),
                  ),
                ],
                { concurrency: 3 },
              );
        const iterations = iterationsResult ?? [];

        const latestIteration = iterations.at(-1) ?? null;
        const changedFiles =
          target === null || latestIteration === null
            ? 0
            : ((yield* degradeAuxiliary(
                readIterationChanges("detail", input.cwd, target, input.number, latestIteration.id),
              ))?.changes.length ?? 0);

        const headSha = latestIteration?.sourceCommitId ?? row.headSha;
        const updatedAt = latestIsoTimestamp(
          row.updatedAt,
          latestIteration?.updatedDate ?? latestIteration?.createdDate,
        );
        const derived = deriveAzureDevOpsChecksAndPolicies({
          organizationBase: target?.organizationBase ?? row.organizationBase,
          projectSegment: target?.projectName ?? target?.project ?? null,
          latestIterationId: latestIteration?.id ?? null,
          policies: policiesPage?.records ?? null,
          ...(policiesPage?.incomplete ? { policiesIncomplete: true } : {}),
          statuses,
          reviewers: row.reviewers,
          hasPendingRequiredReviewer: row.hasPendingRequiredReviewer,
          mergeability: row.mergeability,
          rejectedByPolicy: row.rejectedByPolicy,
          state: row.state,
        });

        return {
          ...toChangeRequest(row),
          updatedAt,
          ...(headSha === undefined ? {} : { headSha }),
          body: row.body,
          changedFiles,
          mergeability: row.mergeability,
          mergedAt: row.state === "merged" ? row.closedAt : null,
          closedAt: row.state === "closed" ? row.closedAt : null,
          reviewers: row.reviewers,
          checks: derived.checks,
          ...(derived.checksState === undefined ? {} : { checksState: derived.checksState }),
          ...(derived.reviewDecision === undefined
            ? {}
            : { reviewDecision: derived.reviewDecision }),
          ...(derived.mergeGate === undefined ? {} : { mergeGate: derived.mergeGate }),
          ...(derived.requiresConversationResolution === undefined
            ? {}
            : { requiresConversationResolution: derived.requiresConversationResolution }),
          baseComparison: "unknown" as const,
          behindBy: null,
        };
      }),

    getChangeRequestActivity: (input) =>
      Effect.gen(function* () {
        const row = yield* readPullRequest("activity", input);
        if (row.repositoryTarget === null) {
          return {
            comments: [],
            commits: [],
            reviewThreads: [],
            reactions: [],
          } satisfies PullRequestActivity;
        }
        const target = row.repositoryTarget;
        const [viewer, iterations, commits] = yield* Effect.all(
          [
            readViewer("activity", input.cwd, {
              ...(input.host === undefined ? {} : { host: input.host }),
              organizationBase: row.organizationBase,
            }).pipe(
              // Only permanent access-denied errors degrade viewer to null;
              // propagate transient identity failures so auto-fix retries rather
              // than classifying the viewer's own comments as reviewer remarks.
              Effect.catch((error) =>
                isAccessDeniedDetail(error.detail)
                  ? Effect.succeed<string | null>(null)
                  : Effect.fail(error),
              ),
            ),
            readIterations("activity", input.cwd, target, input.number),
            readCommits("activity", input.cwd, target, input.number),
          ],
          { concurrency: 3 },
        );
        const latestIterationId = iterations.at(-1)?.id ?? null;
        const partitioned = yield* invokeRead({
          operation: "activity",
          subject: "threads",
          cwd: input.cwd,
          organization: target.organizationBase,
          area: "git",
          resource: "pullRequestThreads",
          method: "GET",
          routeParameters: prRouteParameters(target, input.number),
          ...(latestIterationId === null
            ? {}
            : {
                queryParameters: {
                  $iteration: String(latestIterationId),
                  $baseIteration: "0",
                },
              }),
          decode: (raw) => partitionAzureDevOpsThreadsJson(raw, viewer),
        });

        return {
          comments: partitioned.comments,
          commits,
          reviewThreads: partitioned.reviewThreads,
          reactions: [],
          viewerKnown: viewer !== null,
        } satisfies PullRequestActivity;
      }),

    getDiff: (input) =>
      Effect.gen(function* () {
        const row = yield* readPullRequest("diff", input);
        const target = yield* requireRepositoryTarget("diff", row);
        const iterations = yield* readIterations("diff", input.cwd, target, input.number);
        const latest = iterations.at(-1);
        if (!latest) {
          return {
            patch: "",
            truncated: false,
            ...(row.headSha === undefined ? {} : { headSha: row.headSha }),
          };
        }
        const headSha = latest.sourceCommitId ?? row.headSha;
        const { changes: rawChanges, truncated } = yield* readIterationChanges(
          "diff",
          input.cwd,
          target,
          input.number,
          latest.id,
        );
        if (rawChanges.length === 0) {
          return {
            patch: "",
            truncated,
            ...(headSha === undefined ? {} : { headSha }),
          };
        }
        const changes = yield* resolveMissingBaseObjectIds(
          "diff",
          input.cwd,
          target,
          latest.commonCommitId,
          rawChanges,
        );
        const blobs = yield* fetchDiffBlobs(
          "diff",
          input.cwd,
          target,
          row.forkSourceTarget,
          changes,
        );
        return buildAzureDevOpsUnifiedDiff({
          changes,
          blobs,
          truncated,
          ...(headSha === undefined ? {} : { headSha }),
        });
      }),

    runAction: (input) =>
      run({
        operation: "runAction",
        cwd: input.cwd,
        args: [
          "repos",
          "pr",
          "update",
          ...detectArgs,
          "--id",
          String(input.number),
          ...actionArgs(input.action, input.mergeMethod),
        ],
        ...(input.action === "merge" ? { timeoutMs: MERGE_TIMEOUT_MS } : {}),
      }).pipe(Effect.asVoid),

    comment: (input) =>
      Effect.gen(function* () {
        const row = yield* readPullRequest("comment", input);
        const target = yield* requireRepositoryTarget("comment", row);
        yield* invokeRaw({
          operation: "comment",
          cwd: input.cwd,
          organization: target.organizationBase,
          area: "git",
          resource: "pullRequestThreads",
          method: "POST",
          routeParameters: prRouteParameters(target, input.number),
          body: buildAzureDevOpsConversationThreadBody(input.body),
        });
        return { url: null };
      }),

    submitReview: (input) =>
      Effect.gen(function* () {
        const row = yield* readPullRequest("submitReview", input);
        const target = yield* requireRepositoryTarget("submitReview", row);

        const plannedInline: Array<{
          readonly fingerprint: string;
          readonly payload: ReturnType<typeof buildAzureDevOpsInlineReviewThreadBody>;
        }> = [];
        let iterationIdForLedger = 0;

        // Pre-validate every inline comment anchor and pin it to the exact
        // reviewed iteration BEFORE sending any write request.
        if (input.comments.length > 0) {
          const expectedCommit = input.commitId?.trim().toLowerCase() ?? "";
          if (expectedCommit.length === 0) {
            return yield* Effect.fail(
              new PullRequestProviderError({
                provider: PROVIDER_KIND,
                operation: "submitReview",
                reason: "failed",
                detail:
                  "Inline comments require the reviewed commit SHA. Refresh the diff before posting inline comments.",
              }),
            );
          }
          const iterations = yield* readIterations("submitReview", input.cwd, target, input.number);
          const targetIteration = iterations
            .toReversed()
            .find((iteration) => iteration.sourceCommitId?.toLowerCase() === expectedCommit);

          if (!targetIteration) {
            return yield* Effect.fail(
              new PullRequestProviderError({
                provider: PROVIDER_KIND,
                operation: "submitReview",
                reason: "failed",
                detail:
                  "The pull request changed since you opened the diff. Refresh the diff before posting inline comments.",
              }),
            );
          }

          iterationIdForLedger = targetIteration.id;
          const { changes } = yield* readIterationChanges(
            "submitReview",
            input.cwd,
            target,
            input.number,
            targetIteration.id,
          );
          const byPath = new Map<string, AzureDevOpsIterationChange>();
          const byOldPath = new Map<string, AzureDevOpsIterationChange>();
          for (const change of changes) {
            byPath.set(change.path, change);
            byOldPath.set(change.oldPath, change);
          }

          for (const comment of input.comments) {
            const normPath = stripLeadingAzureSlash(comment.path);
            const normOldPath = comment.oldPath ? stripLeadingAzureSlash(comment.oldPath) : null;
            const matched =
              byPath.get(normPath) ??
              (normOldPath ? byOldPath.get(normOldPath) : undefined) ??
              byOldPath.get(normPath);
            if (!matched || matched.changeTrackingId === null) {
              return yield* Effect.fail(
                new PullRequestProviderError({
                  provider: PROVIDER_KIND,
                  operation: "submitReview",
                  reason: "failed",
                  detail: `Could not anchor inline comment on ${normPath} to the reviewed pull request iteration. Refresh the diff and try again.`,
                }),
              );
            }
            const { side, line } = resolveDraftSideAndLine(comment);
            plannedInline.push({
              fingerprint: `inline:${matched.path}:${side}:${line}:${comment.body}`,
              payload: buildAzureDevOpsInlineReviewThreadBody({
                content: comment.body,
                filePath: matched.azurePath,
                side,
                line,
                changeTrackingId: matched.changeTrackingId,
                iterationId: targetIteration.id,
              }),
            });
          }
        }

        const now = Date.now();
        prunePartialRetries(now);
        // Scope retry deduplication to the exact logical submission so separate
        // reviews never skip intentional comments or clear an unrelated failed retry.
        const submissionHash = createHash("sha256");
        submissionHash.update(input.verdict);
        submissionHash.update("\0");
        submissionHash.update(input.body);
        for (const planned of plannedInline) {
          submissionHash.update("\0");
          submissionHash.update(planned.fingerprint);
        }
        const submissionDigest = submissionHash.digest("hex");
        const retryKey = `${target.organizationBase}|${target.project}|${target.repositoryId}|${input.number}|${iterationIdForLedger}|${submissionDigest}`;
        const existingRetry = partialReviewRetries.get(retryKey);
        const remainingSkips = new Map<string, number>(existingRetry?.postedCounts ?? []);
        const postedThisSession = new Map<string, number>(existingRetry?.postedCounts ?? []);
        let postedCountThisAttempt = 0;

        const recordPosted = (fingerprint: string) => {
          postedThisSession.set(fingerprint, (postedThisSession.get(fingerprint) ?? 0) + 1);
          postedCountThisAttempt += 1;
        };

        const shouldSkipAsAlreadyPosted = (fingerprint: string): boolean => {
          const remaining = remainingSkips.get(fingerprint) ?? 0;
          if (remaining > 0) {
            remainingSkips.set(fingerprint, remaining - 1);
            return true;
          }
          return false;
        };

        const persistRetryAndFail = (error: PullRequestProviderError) => {
          if (postedThisSession.size > 0) {
            partialReviewRetries.set(retryKey, {
              expiresAt: Date.now() + PARTIAL_REVIEW_RETRY_TTL_MS,
              postedCounts: postedThisSession,
            });
            prunePartialRetries(Date.now());
          }
          if (postedCountThisAttempt > 0) {
            return Effect.fail(
              new PullRequestProviderError({
                provider: PROVIDER_KIND,
                operation: "submitReview",
                reason: error.reason,
                detail: `Posted ${postedCountThisAttempt} comment${postedCountThisAttempt === 1 ? "" : "s"} before failing: ${error.detail}`,
              }),
            );
          }
          return Effect.fail(error);
        };

        // Azure DevOps has no pending review container, so a review is sent as
        // inline threads, then summary thread, then vote last so a partial
        // failure never leaves an approval or change-request vote standing.
        for (const planned of plannedInline) {
          if (shouldSkipAsAlreadyPosted(planned.fingerprint)) {
            continue;
          }
          const res = yield* Effect.result(
            invokeRaw({
              operation: "submitReview",
              cwd: input.cwd,
              organization: target.organizationBase,
              area: "git",
              resource: "pullRequestThreads",
              method: "POST",
              routeParameters: prRouteParameters(target, input.number),
              body: planned.payload,
            }),
          );
          if (Result.isFailure(res)) {
            return yield* persistRetryAndFail(res.failure);
          }
          recordPosted(planned.fingerprint);
        }

        const trimmedBody = input.body.trim();
        if (trimmedBody.length > 0) {
          const summaryFingerprint = `summary:${input.body}`;
          if (!shouldSkipAsAlreadyPosted(summaryFingerprint)) {
            const res = yield* Effect.result(
              invokeRaw({
                operation: "submitReview",
                cwd: input.cwd,
                organization: target.organizationBase,
                area: "git",
                resource: "pullRequestThreads",
                method: "POST",
                routeParameters: prRouteParameters(target, input.number),
                body: buildAzureDevOpsConversationThreadBody(input.body),
              }),
            );
            if (Result.isFailure(res)) {
              return yield* persistRetryAndFail(res.failure);
            }
            recordPosted(summaryFingerprint);
          }
        }

        if (input.verdict === "approve" || input.verdict === "request-changes") {
          const vote = input.verdict === "approve" ? "approve" : "wait-for-author";
          const res = yield* Effect.result(
            run({
              operation: "submitReview",
              cwd: input.cwd,
              args: [
                "repos",
                "pr",
                "set-vote",
                ...detectArgs,
                "--id",
                String(input.number),
                "--vote",
                vote,
              ],
            }),
          );
          if (Result.isFailure(res)) {
            return yield* persistRetryAndFail(res.failure);
          }
        }

        partialReviewRetries.delete(retryKey);
        return { url: null };
      }),

    replyToThread: (input) => {
      const threadId = parseAzureThreadId(input.threadId);
      if (threadId === null) {
        return unsupported("replyToThread", "Azure DevOps thread id must be a positive integer.");
      }
      return Effect.gen(function* () {
        const row = yield* readPullRequest("replyToThread", input);
        const target = yield* requireRepositoryTarget("replyToThread", row);
        const parentCommentId = yield* invokeRead({
          operation: "replyToThread",
          subject: "thread",
          cwd: input.cwd,
          organization: target.organizationBase,
          area: "git",
          resource: "pullRequestThreads",
          method: "GET",
          routeParameters: {
            ...prRouteParameters(target, input.number),
            threadId,
          },
          decode: decodeAzureDevOpsThreadRootCommentIdJson,
        });
        yield* invokeRaw({
          operation: "replyToThread",
          cwd: input.cwd,
          organization: target.organizationBase,
          area: "git",
          resource: "pullRequestThreadComments",
          method: "POST",
          routeParameters: {
            ...prRouteParameters(target, input.number),
            threadId,
          },
          body: buildAzureDevOpsThreadReplyBody(input.body, parentCommentId),
        });
      });
    },

    setThreadResolution: (input) => {
      const threadId = parseAzureThreadId(input.threadId);
      if (threadId === null) {
        return unsupported(
          "setThreadResolution",
          "Azure DevOps thread id must be a positive integer.",
        );
      }
      return Effect.gen(function* () {
        const row = yield* readPullRequest("setThreadResolution", input);
        const target = yield* requireRepositoryTarget("setThreadResolution", row);
        yield* invokeRaw({
          operation: "setThreadResolution",
          cwd: input.cwd,
          organization: target.organizationBase,
          area: "git",
          resource: "pullRequestThreads",
          method: "PATCH",
          routeParameters: {
            ...prRouteParameters(target, input.number),
            threadId,
          },
          body: buildAzureDevOpsThreadResolutionBody(input.resolved),
        });
      });
    },

    setReaction: () => unsupported("setReaction", "Azure DevOps does not support reactions."),

    updateChangeRequest: (input) =>
      run({
        operation: "update",
        cwd: input.cwd,
        args: ["repos", "pr", "update", ...detectArgs, "--id", String(input.number)],
        textArgs: {
          ...(input.title === undefined ? {} : { "--title": input.title }),
          ...(input.body === undefined ? {} : { "--description": input.body }),
        },
      }).pipe(Effect.asVoid),

    updateComment: (input) => {
      const parsedId = parseAzureCommentId(input.commentId);
      if (parsedId === null) {
        return unsupported(
          "updateComment",
          "Azure DevOps comment id must be a positive threadId:commentId pair.",
        );
      }
      return Effect.gen(function* () {
        const row = yield* readPullRequest("updateComment", input);
        const target = yield* requireRepositoryTarget("updateComment", row);
        yield* invokeRaw({
          operation: "updateComment",
          cwd: input.cwd,
          organization: target.organizationBase,
          area: "git",
          resource: "pullRequestThreadComments",
          method: "PATCH",
          routeParameters: {
            ...prRouteParameters(target, input.number),
            threadId: parsedId.threadId,
            commentId: parsedId.commentId,
          },
          body: { content: input.body },
        });
      });
    },

    listReviewerCandidates: () =>
      unsupported(
        "listReviewerCandidates",
        "Azure DevOps cannot say who may review a pull request.",
      ),

    setReviewerRequest: (input) => {
      const reviewers = input.reviewers.map((reviewer) => reviewer.id);
      return reviewers.some((reviewer) => !isReviewerName(reviewer))
        ? unsupported(
            "requestReviewers",
            "Azure DevOps takes a reviewer's email address, display name or id.",
          )
        : run({
            operation: "requestReviewers",
            cwd: input.cwd,
            args: [
              "repos",
              "pr",
              "reviewer",
              input.requested ? "add" : "remove",
              ...detectArgs,
              "--id",
              String(input.number),
              // One `--reviewers` takes them all, because `az` reads the flag as
              // a list and a second one would replace the first.
              "--reviewers",
              ...reviewers,
            ],
          }).pipe(Effect.asVoid);
    },

    /**
     * Azure states no permission anywhere `az repos pr` reaches: the answer
     * lives in the security namespaces, behind identity descriptors and token
     * paths that would be several calls per pull request. Write access is
     * therefore reported as `unknown` so interactive controls stay usable while
     * Azure enforces permissions at write time, and automation does not treat
     * unknown as confirmed push access.
     */
    getRepositoryAccess: (input) =>
      read({
        operation: "repository",
        subject: "repository",
        cwd: input.cwd,
        args: ["repos", "show", ...detectArgs, "--repository", repositoryName(input.repository)],
        decode: decodeAzureDevOpsRepositoryJson,
      }).pipe(
        Effect.map((defaultBranch) => ({
          writeAccess: "unknown" as const,
          mergeMethods: AZURE_DEVOPS_PULL_REQUEST_CAPABILITIES.mergeMethods,
          defaultBranch,
        })),
      ),
  };

  return provider;
});
