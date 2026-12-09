/**
 * A review being written, held until it is sent.
 *
 * Nothing here reaches the host: a review is one request carrying every line
 * comment and the verdict together, so a half-written one is invisible to
 * everyone else. It survives a tab switch and a panel remount, which is why it
 * is a store rather than component state, and deliberately does not survive a
 * reload.
 */
import type {
  EnvironmentId,
  PullRequestRef,
  PullRequestReviewCommentDraft,
  PullRequestReviewVerdict,
} from "@threadlines/contracts";
import { canonicalSourceControlHost } from "@threadlines/shared/sourceControl";
import { create } from "zustand";

export type PendingReviewComment = PullRequestReviewCommentDraft & {
  readonly id: string;
  /** Head commit SHA of the diff when this line comment was drafted. */
  readonly commitId?: string | null;
};

/**
 * A counter rather than anything derived from the comment: two remarks on one
 * line can read the same, and an id built from the words would collide with a
 * comment already discarded, which shares a React key with it.
 */
let pendingCommentSequence = 0;

export function nextPendingReviewCommentId(): string {
  pendingCommentSequence += 1;
  return `pending-review-comment-${pendingCommentSequence}`;
}

/**
 * One pull request's draft. Scoped by computer as well as by project: two
 * servers hand out project ids of their own, and a repository can be checked
 * out twice on either of them.
 */
export function pullRequestReviewKey(
  environmentId: EnvironmentId,
  reference: PullRequestRef,
): string {
  const host = canonicalSourceControlHost(reference.host) ?? "";
  return `${environmentId}/${reference.projectId}/${host}/${reference.repository}#${reference.number}`;
}

export interface SubmittedReviewCommentSnapshot {
  readonly id: string;
  readonly body: string;
}

interface PullRequestReviewStoreState {
  readonly comments: Readonly<Record<string, readonly PendingReviewComment[]>>;
  readonly summaries: Readonly<Record<string, string>>;
  /** Active review submission counts per PR key, surviving unmount/remount on tab switches. */
  readonly submittingCounts: Readonly<Record<string, number>>;
  /** Summary-tab comment composer drafts, surviving unmount/remount on tab or PR switches. */
  readonly commentDrafts: Readonly<Record<string, string>>;
  readonly commentVerdicts: Readonly<Record<string, PullRequestReviewVerdict>>;
  readonly commentSubmittingCounts: Readonly<Record<string, number>>;
  readonly commentErrors: Readonly<Record<string, string>>;
  readonly addComment: (
    key: string,
    comment: PendingReviewComment,
    commitId?: string | null,
  ) => void;
  readonly editComment: (key: string, commentId: string, body: string) => void;
  readonly removeComment: (key: string, commentId: string) => void;
  readonly beginSubmit: (key: string) => void;
  readonly endSubmit: (key: string) => void;
  /** Drops exactly what the host accepted, leaving anything added or edited since. */
  readonly clearSubmitted: (
    key: string,
    submittedComments: readonly SubmittedReviewCommentSnapshot[],
    submittedSummary: string,
  ) => void;
  readonly discard: (key: string) => void;
  readonly setSummary: (key: string, body: string) => void;
  readonly setCommentDraft: (key: string, body: string) => void;
  readonly setCommentVerdict: (key: string, verdict: PullRequestReviewVerdict) => void;
  readonly beginCommentSubmit: (key: string) => void;
  readonly endCommentSubmit: (key: string) => void;
  readonly clearSubmittedComment: (key: string, submittedTrimmedBody: string) => void;
  readonly setCommentError: (key: string, message: string | null) => void;
}

const EMPTY: readonly PendingReviewComment[] = [];

function withoutRecordKey<V>(
  record: Readonly<Record<string, V>>,
  key: string,
): Readonly<Record<string, V>> {
  const { [key]: _dropped, ...rest } = record;
  return rest;
}

export const usePullRequestReviewStore = create<PullRequestReviewStoreState>()((set) => ({
  comments: {},
  summaries: {},
  submittingCounts: {},
  commentDrafts: {},
  commentVerdicts: {},
  commentSubmittingCounts: {},
  commentErrors: {},
  addComment: (key, comment, commitId) =>
    set((state) => {
      const existing = state.comments[key] ?? EMPTY;
      const trimmedCommitId = commitId?.trim() ?? comment.commitId?.trim() ?? "";
      const nextComment: PendingReviewComment =
        trimmedCommitId.length > 0 ? { ...comment, commitId: trimmedCommitId } : comment;
      return {
        comments: { ...state.comments, [key]: [...existing, nextComment] },
      };
    }),
  editComment: (key, commentId, body) =>
    set((state) => ({
      comments: {
        ...state.comments,
        [key]: (state.comments[key] ?? EMPTY).map((entry) =>
          entry.id === commentId ? { ...entry, body } : entry,
        ),
      },
    })),
  removeComment: (key, commentId) =>
    set((state) => {
      const remaining = (state.comments[key] ?? EMPTY).filter((entry) => entry.id !== commentId);
      return {
        comments:
          remaining.length > 0
            ? { ...state.comments, [key]: remaining }
            : withoutRecordKey(state.comments, key),
      };
    }),
  beginSubmit: (key) =>
    set((state) => ({
      submittingCounts: {
        ...state.submittingCounts,
        [key]: (state.submittingCounts[key] ?? 0) + 1,
      },
    })),
  endSubmit: (key) =>
    set((state) => {
      const next = (state.submittingCounts[key] ?? 0) - 1;
      return {
        submittingCounts:
          next > 0
            ? { ...state.submittingCounts, [key]: next }
            : withoutRecordKey(state.submittingCounts, key),
      };
    }),
  clearSubmitted: (key, submittedComments, submittedSummary) =>
    set((state) => {
      const submittedById = new Map(submittedComments.map((entry) => [entry.id, entry.body]));
      const remaining = (state.comments[key] ?? EMPTY).filter(
        (entry) => submittedById.get(entry.id) !== entry.body,
      );
      const summaries =
        state.summaries[key] === submittedSummary
          ? withoutRecordKey(state.summaries, key)
          : state.summaries;
      return {
        comments:
          remaining.length > 0
            ? { ...state.comments, [key]: remaining }
            : withoutRecordKey(state.comments, key),
        summaries,
      };
    }),
  discard: (key) =>
    set((state) => ({
      comments: withoutRecordKey(state.comments, key),
      summaries: withoutRecordKey(state.summaries, key),
    })),
  setSummary: (key, body) => set((state) => ({ summaries: { ...state.summaries, [key]: body } })),
  setCommentDraft: (key, body) =>
    set((state) => ({
      commentDrafts:
        body.length > 0
          ? { ...state.commentDrafts, [key]: body }
          : withoutRecordKey(state.commentDrafts, key),
      commentErrors: withoutRecordKey(state.commentErrors, key),
    })),
  setCommentVerdict: (key, verdict) =>
    set((state) => ({
      commentVerdicts:
        verdict === "comment"
          ? withoutRecordKey(state.commentVerdicts, key)
          : { ...state.commentVerdicts, [key]: verdict },
      commentErrors: withoutRecordKey(state.commentErrors, key),
    })),
  beginCommentSubmit: (key) =>
    set((state) => ({
      commentSubmittingCounts: {
        ...state.commentSubmittingCounts,
        [key]: (state.commentSubmittingCounts[key] ?? 0) + 1,
      },
      commentErrors: withoutRecordKey(state.commentErrors, key),
    })),
  endCommentSubmit: (key) =>
    set((state) => {
      const next = (state.commentSubmittingCounts[key] ?? 0) - 1;
      return {
        commentSubmittingCounts:
          next > 0
            ? { ...state.commentSubmittingCounts, [key]: next }
            : withoutRecordKey(state.commentSubmittingCounts, key),
      };
    }),
  clearSubmittedComment: (key, submittedTrimmedBody) =>
    set((state) => {
      const current = state.commentDrafts[key] ?? "";
      const commentDrafts =
        current.trim() === submittedTrimmedBody
          ? withoutRecordKey(state.commentDrafts, key)
          : state.commentDrafts;
      return {
        commentDrafts,
        commentVerdicts: withoutRecordKey(state.commentVerdicts, key),
        commentErrors: withoutRecordKey(state.commentErrors, key),
      };
    }),
  setCommentError: (key, message) =>
    set((state) => ({
      commentErrors:
        message === null
          ? withoutRecordKey(state.commentErrors, key)
          : { ...state.commentErrors, [key]: message },
    })),
}));

/** The comments a pull request's draft holds, stable across renders while empty. */
export function usePendingReviewComments(
  environmentId: EnvironmentId,
  reference: PullRequestRef,
): readonly PendingReviewComment[] {
  return usePullRequestReviewStore(
    (store) => store.comments[pullRequestReviewKey(environmentId, reference)] ?? EMPTY,
  );
}

/** Whether a review submission for this pull request is currently in flight. */
export function useIsSubmittingPullRequestReview(
  environmentId: EnvironmentId,
  reference: PullRequestRef,
): boolean {
  return usePullRequestReviewStore(
    (store) => (store.submittingCounts[pullRequestReviewKey(environmentId, reference)] ?? 0) > 0,
  );
}

/**
 * Inspects the commit SHAs carried by pending inline review comments. When all
 * comments came from one diff commit, returns that SHA; when comments span more
 * than one commit, reports `mixedCommits: true` and the latest comment's SHA.
 */
export function resolvePendingReviewCommitState(comments: readonly PendingReviewComment[]): {
  readonly commitId: string | null;
  readonly mixedCommits: boolean;
} {
  const unique: string[] = [];
  for (const comment of comments) {
    const sha = comment.commitId?.trim() ?? "";
    if (sha.length > 0 && !unique.includes(sha)) {
      unique.push(sha);
    }
  }
  if (unique.length === 0) {
    return { commitId: null, mixedCommits: false };
  }
  if (unique.length === 1) {
    return { commitId: unique[0] ?? null, mixedCommits: false };
  }
  return { commitId: unique.at(-1) ?? null, mixedCommits: true };
}

/** The head commit SHA the current inline review draft was started against, if consistent. */
export function usePendingReviewCommitId(
  environmentId: EnvironmentId,
  reference: PullRequestRef,
): string | null {
  const comments = usePendingReviewComments(environmentId, reference);
  return resolvePendingReviewCommitState(comments).commitId;
}
