/** What the Timeline tab lists. Only that tab needs it, so it stays out of the startup code. */
import type {
  PullRequestActivity,
  PullRequestActor,
  PullRequestDetail,
  PullRequestReaction,
  PullRequestReviewState,
} from "@threadlines/contracts";

/** One entry on the timeline, whatever it happens to be. */
export interface PullRequestTimelineEvent {
  readonly id: string;
  readonly at: string;
  readonly kind: "opened" | "commit" | "comment" | "review" | "merged" | "closed";
  readonly actor: PullRequestActor | null;
  /** A commit's headline or a remark's words. Null where the row is only a fact. */
  readonly body: string | null;
  /** Whether `body` is markdown; a commit headline is not, and is not parsed as one. */
  readonly markdown: boolean;
  readonly url: string | null;
  /** Set on a review, which is the only entry that carries a verdict. */
  readonly reviewState: PullRequestReviewState | null;
  readonly reactions: readonly PullRequestReaction[];
  /** The file a remark was written on, for the ones pinned to a diff line. */
  readonly path: string | null;
  /** The line inside {@link path}, which an outdated conversation no longer has. */
  readonly line: number | null;
}

export type PullRequestTimelineRow =
  | { readonly kind: "event"; readonly event: PullRequestTimelineEvent }
  | { readonly kind: "comments"; readonly events: readonly PullRequestTimelineEvent[] };

/**
 * A verdict earns a row of its own. Whether the change was approved is the
 * question a reader opens the timeline with, and folding the answer into a
 * collapsed "9 comments" group hides it behind a press. A review that only
 * commented carries no verdict, so it reads as one of the comments.
 */
export function isPullRequestVerdict(state: PullRequestReviewState | null): boolean {
  return state === "approved" || state === "changes-requested";
}

/**
 * Everything that happened, newest first: opened, each commit, the
 * conversation on the pull request and on its diff lines, and how it ended.
 * Merged wins over closed, since a host sets both timestamps on a merge and
 * reporting "closed" would misstate it.
 */
export function buildPullRequestTimeline(
  detail: Pick<PullRequestDetail, "createdAt" | "author" | "mergedAt" | "closedAt" | "url">,
  activity: Pick<PullRequestActivity, "comments" | "commits" | "reviewThreads"> | null,
): readonly PullRequestTimelineEvent[] {
  const events: PullRequestTimelineEvent[] = [
    {
      id: "opened",
      at: detail.createdAt,
      kind: "opened",
      actor: detail.author,
      body: null,
      markdown: false,
      url: null,
      reviewState: null,
      reactions: [],
      path: null,
      line: null,
    },
    ...(activity?.commits ?? []).map((commit): PullRequestTimelineEvent => ({
      id: commit.oid,
      at: commit.committedDate,
      kind: "commit",
      actor:
        commit.authorLogin === null
          ? null
          : { login: commit.authorLogin, isBot: false, avatarUrl: null },
      body: commit.messageHeadline.trim().length > 0 ? commit.messageHeadline : null,
      markdown: false,
      url: `${detail.url}/commits/${commit.oid}`,
      reviewState: null,
      reactions: [],
      path: null,
      line: null,
    })),
    ...(activity?.comments ?? []).map((comment): PullRequestTimelineEvent => ({
      id: comment.id,
      at: comment.createdAt,
      kind: comment.kind === "review" ? "review" : "comment",
      actor: comment.author,
      body: comment.body.trim().length > 0 ? comment.body : null,
      markdown: true,
      url: comment.url,
      reviewState: comment.reviewState,
      reactions: comment.reactions,
      path: null,
      line: null,
    })),
    // A remark on a diff line is part of the same conversation, so the timeline
    // carries it too; where it was written rides along, because a line comment
    // read away from its line says nothing without it.
    ...(activity?.reviewThreads ?? []).flatMap((thread) =>
      thread.comments.map((comment): PullRequestTimelineEvent => ({
        id: comment.id,
        at: comment.createdAt,
        kind: "comment",
        actor: comment.author,
        body: comment.body.trim().length > 0 ? comment.body : null,
        markdown: true,
        url: comment.url,
        reviewState: null,
        reactions: comment.reactions,
        path: thread.path,
        line: thread.line,
      })),
    ),
    ...(detail.mergedAt === null
      ? []
      : [
          {
            id: "merged",
            at: detail.mergedAt,
            kind: "merged" as const,
            actor: null,
            body: null,
            markdown: false,
            url: null,
            reviewState: null,
            reactions: [],
            path: null,
            line: null,
          },
        ]),
    ...(detail.closedAt === null || detail.mergedAt !== null
      ? []
      : [
          {
            id: "closed",
            at: detail.closedAt,
            kind: "closed" as const,
            actor: null,
            body: null,
            markdown: false,
            url: null,
            reviewState: null,
            reactions: [],
            path: null,
            line: null,
          },
        ]),
  ];
  return events.toSorted((left, right) => Date.parse(right.at) - Date.parse(left.at));
}

/**
 * Consecutive remarks fold into one group. Commits, the lifecycle rows and the
 * verdicts stay first-class and split those groups, so expanding a
 * conversation never hides the work that happened between two review rounds.
 */
export function groupTimelineRows(
  events: readonly PullRequestTimelineEvent[],
): readonly PullRequestTimelineRow[] {
  const rows: PullRequestTimelineRow[] = [];
  for (const event of events) {
    const foldable =
      (event.kind === "comment" || event.kind === "review") &&
      !isPullRequestVerdict(event.reviewState);
    const last = rows.at(-1);
    if (foldable && last?.kind === "comments") {
      rows[rows.length - 1] = { kind: "comments", events: [...last.events, event] };
    } else if (foldable) {
      rows.push({ kind: "comments", events: [event] });
    } else {
      rows.push({ kind: "event", event });
    }
  }
  return rows;
}
