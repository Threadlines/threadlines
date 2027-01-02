/**
 * Changes to one pull request: comments, reviews, reactions, edits and actions.
 * Kept apart from the reads in pullRequestsReactQuery.ts, which load at startup;
 * only the pull request screens and the chat's pull request row use these.
 */
import type { PullRequestLookupData } from "./pullRequestLookups";
import {
  type EnvironmentId,
  type PullRequestAction,
  type PullRequestCommentUpdateKind,
  type PullRequestMergeMethod,
  type PullRequestReactionContent,
  type PullRequestRef,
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
import { mutationOptions, queryOptions, type QueryClient } from "@tanstack/react-query";
import {
  pullRequestReviewKey,
  usePullRequestReviewStore,
  type SubmittedReviewCommentSnapshot,
} from "~/components/pull-requests/pullRequestReviewStore";
import { ensureEnvironmentApi } from "~/environmentApi";
import {
  normalizedHostKey,
  matchesLookupRepository,
  PULL_REQUEST_READ_STALE_TIME_MS,
  pullRequestQueryKeys,
  wirePullRequestRef,
} from "./pullRequestsReactQuery";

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
