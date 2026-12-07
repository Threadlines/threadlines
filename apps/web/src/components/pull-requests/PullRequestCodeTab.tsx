/**
 * The pull request's patch, with the review written against it.
 *
 * Conversations already on the host sit under the line they were written on,
 * and a new remark joins the review being drafted rather than being posted as
 * it is typed: a review is one send, so nothing here is visible to anyone else
 * until the bar at the foot of the tab goes.
 */
import type { CodeViewDiffItem, CodeViewItem, SelectedLineRange } from "@pierre/diffs";
import type {
  EnvironmentId,
  PullRequestDetail,
  PullRequestDiffSide,
  PullRequestFileViewedEntry,
  PullRequestFileViewedSource,
  PullRequestFileViewedState,
  PullRequestRef,
  PullRequestReviewPosition,
  PullRequestReviewThread,
} from "@threadlines/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CheckIcon } from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";

import { buildFileDiffRenderKey, fnv1a32, getRenderablePatch } from "../../lib/diffRendering";
import { openExternalUrl } from "../../lib/externalLinks";
import {
  pullRequestReviewMutationOptions,
  pullRequestSetFileViewedMutationOptions,
} from "../../lib/pullRequestsReactQuery";
import { cn } from "../../lib/utils";
import { AnnotatedDiffView } from "../diffs/AnnotatedDiffView";
import { DiffCommentDraft } from "../diffs/DiffCommentAnnotation";
import { useDiffWorkerReady } from "../diffs/useDiffWorkerReady";
import { resolveFileDiffPath, resolveFileDiffPrevPath } from "../diffs/fileDiffPresentation";
import { failureNotice, toastManager } from "../ui/toast";
import { TooltipWrapper } from "../ui/tooltip";
import { PendingReviewCommentCard, ReviewThreadCard } from "./PullRequestReviewAnnotations";
import { PullRequestReviewBar } from "./PullRequestReviewBar";
import {
  PullRequestDiffSkeleton,
  SECTION_LABEL_CLASS,
  TEXT_BUTTON_CLASS,
  pullRequestHostName,
  changeRequestWord,
} from "./pullRequestPresentation";
import {
  formatPullRequestLineRangeLabel,
  pullRequestReviewPositionAnchor,
  resolvePullRequestReviewPosition,
} from "./pullRequests.logic";
import {
  nextPendingReviewCommentId,
  pullRequestReviewKey,
  useIsSubmittingPullRequestReview,
  usePendingReviewComments,
  usePullRequestReviewStore,
  type PendingReviewComment,
} from "./pullRequestReviewStore";

/** Everything pinned to one line of one file: what is there, and what is being added. */
interface ReviewAnnotationGroup {
  readonly threads: readonly PullRequestReviewThread[];
  readonly pending: readonly PendingReviewComment[];
  readonly draft: boolean;
}

/** The one open draft: where it hangs, and how its line reads. */
interface ReviewDraftAnchor {
  readonly fileId: string;
  readonly path: string;
  /** The path before a rename, where the host needs both to place a left-side line. */
  readonly oldPath: string | null;
  readonly position: PullRequestReviewPosition;
  readonly rangeLabel: string;
}

/** The contract's sides as the viewer names them. */
function toViewerSide(side: PullRequestDiffSide) {
  return side === "left" ? ("deletions" as const) : ("additions" as const);
}

function fromViewerSide(side: SelectedLineRange["side"]): PullRequestDiffSide {
  return side === "deletions" ? "left" : "right";
}

export function PullRequestCodeTab({
  environmentId,
  reference,
  detail,
  patch,
  diffHeadSha,
  truncated,
  activityTruncated = false,
  viewedFiles,
  viewedStateSource,
  isPending,
  isError,
  onRetry,
  threads,
  activityError,
  onRetryActivity,
  onFixThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly reference: PullRequestRef;
  readonly detail: PullRequestDetail;
  readonly patch: string | null;
  /** Head commit SHA that `patch` was loaded against, used to pin inline review comments. */
  readonly diffHeadSha: string | null;
  readonly truncated: boolean;
  readonly activityTruncated?: boolean;
  /** Omitted on older servers or when host viewed state could not be read. */
  readonly viewedFiles?: readonly PullRequestFileViewedEntry[] | undefined;
  readonly viewedStateSource?: PullRequestFileViewedSource | undefined;
  readonly isPending: boolean;
  readonly isError: boolean;
  readonly onRetry: () => void;
  /** Null while the conversation has not been read, or could not be. */
  readonly threads: readonly PullRequestReviewThread[] | null;
  readonly activityError: boolean;
  readonly onRetryActivity: () => void;
  /** Hands one conversation to an agent. Absent where it has nowhere to land. */
  readonly onFixThread?: (thread: PullRequestReviewThread) => void;
}) {
  const queryClient = useQueryClient();
  const reviewKey = pullRequestReviewKey(environmentId, reference);
  const pendingComments = usePendingReviewComments(environmentId, reference);
  const isSubmittingReview = useIsSubmittingPullRequestReview(environmentId, reference);
  const addComment = usePullRequestReviewStore((store) => store.addComment);
  const editComment = usePullRequestReviewStore((store) => store.editComment);
  const removeComment = usePullRequestReviewStore((store) => store.removeComment);

  const setFileViewedMutation = useMutation(
    pullRequestSetFileViewedMutationOptions({ environmentId, reference, queryClient }),
  );
  const { mutateAsync: mutateFileViewedAsync } = setFileViewedMutation;

  // Explicit user collapse/expand overrides keyed by PR + file render key.
  // Storing the `viewedState` active when the user toggled the chevron lets
  // state transitions (such as `viewed -> dismissed` on a newer push, or
  // `unviewed -> viewed` when marking viewed) take effect automatically in the
  // same render without syncing state in an effect.
  const prIdentityKey = `${environmentId}\0${reference.projectId}\0${reference.repository}\0${reference.number}`;
  const [manualCollapsedOverrides, setManualCollapsedOverrides] = useState<
    ReadonlyMap<
      string,
      {
        readonly collapsed: boolean;
        readonly forViewedState: PullRequestFileViewedState | undefined;
      }
    >
  >(() => new Map());
  const [pendingViewedPaths, setPendingViewedPaths] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [selectedLines, setSelectedLines] = useState<{
    readonly prKey: string;
    readonly id: string;
    readonly range: SelectedLineRange;
  } | null>(null);
  const [draft, setDraft] = useState<(ReviewDraftAnchor & { readonly prKey: string }) | null>(null);
  // Preserves unsent inline comment words across file collapse/remount without
  // invalidating annotation render callbacks on every keystroke.
  const draftBodyRef = useRef("");
  const activeDraft = draft?.prKey === prIdentityKey ? draft : null;
  const activeSelectedLines =
    selectedLines?.prKey === prIdentityKey
      ? { id: selectedLines.id, range: selectedLines.range }
      : null;

  const renderable = useMemo(() => getRenderablePatch(patch ?? undefined, "pull-request"), [patch]);
  const files = useMemo(() => (renderable?.kind === "files" ? renderable.files : []), [renderable]);
  // The pool started loading when the detail opened; on a slow connection it
  // can still be behind the patch, and the viewer draws nothing until it lands.
  const viewerReady = useDiffWorkerReady();

  const canComment =
    detail.capabilities.review.inlineComment && detail.capabilities.review.verdicts.length > 0;

  const viewedTrackingEnabled = viewedFiles !== undefined;
  const viewedByPath = useMemo(() => {
    const map = new Map<string, PullRequestFileViewedEntry>();
    for (const entry of viewedFiles ?? []) {
      map.set(entry.path, entry);
    }
    return map;
  }, [viewedFiles]);

  const viewedProgress = useMemo(() => {
    if (!viewedTrackingEnabled || files.length === 0) {
      return null;
    }
    let trackable = 0;
    let viewed = 0;
    let dismissed = 0;
    for (const fileDiff of files) {
      const path = resolveFileDiffPath(fileDiff);
      const entry = viewedByPath.get(path);
      if (!entry || entry.digest === null) {
        continue;
      }
      trackable += 1;
      if (entry.state === "viewed") {
        viewed += 1;
      } else if (entry.state === "dismissed") {
        dismissed += 1;
      }
    }
    if (trackable === 0) {
      return null;
    }
    return { trackable, viewed, dismissed };
  }, [files, viewedByPath, viewedTrackingEnabled]);

  const effectiveCollapsedByFileId = useMemo(() => {
    const map = new Map<string, boolean>();
    for (const fileDiff of files) {
      const fileId = buildFileDiffRenderKey(fileDiff);
      const path = resolveFileDiffPath(fileDiff);
      const viewedState = viewedByPath.get(path)?.state;
      const override = manualCollapsedOverrides.get(`${prIdentityKey}\0${fileId}`);
      const activeOverride =
        override && override.forViewedState === viewedState ? override.collapsed : undefined;
      map.set(fileId, activeOverride ?? viewedState === "viewed");
    }
    return map;
  }, [files, manualCollapsedOverrides, prIdentityKey, viewedByPath]);

  const viewedStateByFileId = useMemo(() => {
    const map = new Map<string, PullRequestFileViewedState | undefined>();
    for (const fileDiff of files) {
      const fileId = buildFileDiffRenderKey(fileDiff);
      const path = resolveFileDiffPath(fileDiff);
      map.set(fileId, viewedByPath.get(path)?.state);
    }
    return map;
  }, [files, viewedByPath]);

  // Placing a conversation takes more than its file being in the diff: its
  // line has to fall inside a hunk that was rendered. One that does not is
  // drawn nowhere, so it is listed under the files rather than disappearing.
  const placedThreadIds = useMemo(() => {
    const placed = new Set<string>();
    if (!threads) return placed;
    for (const fileDiff of files) {
      const path = resolveFileDiffPath(fileDiff);
      for (const thread of threads) {
        if (thread.path !== path || thread.line === null || thread.isOutdated) continue;
        if (resolvePullRequestReviewPosition(fileDiff, thread.line, thread.side) !== null) {
          placed.add(thread.id);
        }
      }
    }
    return placed;
  }, [files, threads]);

  // Two different reasons a conversation is not on a line, and a reader can act
  // on only one of them: an outdated thread hung on code that has since
  // changed, while the rest are threads this patch simply did not carry (a
  // truncated diff, a file the host left out). Lumping them together would
  // call a missing file outdated.
  const strandedThreads = useMemo(() => {
    const stranded = (threads ?? []).filter((thread) => !placedThreadIds.has(thread.id));
    return {
      outdated: stranded.filter((thread) => thread.isOutdated),
      unplaced: stranded.filter((thread) => !thread.isOutdated),
    };
  }, [placedThreadIds, threads]);

  const items = useMemo<CodeViewDiffItem<ReviewAnnotationGroup>[]>(
    () =>
      files.map((fileDiff) => {
        const fileId = buildFileDiffRenderKey(fileDiff);
        const path = resolveFileDiffPath(fileDiff);
        // One annotation per line, so a line that already carries a
        // conversation shows a new comment under it rather than in place of it.
        const groups = new Map<
          string,
          { side: PullRequestDiffSide; line: number } & {
            threads: PullRequestReviewThread[];
            pending: PendingReviewComment[];
            draft: boolean;
          }
        >();
        const groupAt = (side: PullRequestDiffSide, line: number) => {
          const key = `${side}:${line}`;
          const existing = groups.get(key);
          if (existing) return existing;
          const created = { side, line, threads: [], pending: [], draft: false };
          groups.set(key, created);
          return created;
        };

        for (const thread of threads ?? []) {
          if (thread.path !== path || thread.line === null) continue;
          if (!placedThreadIds.has(thread.id)) continue;
          groupAt(thread.side, thread.line).threads.push(thread);
        }
        for (const comment of pendingComments) {
          if (comment.path !== path) continue;
          const anchor = pullRequestReviewPositionAnchor(comment.position);
          groupAt(anchor.side, anchor.line).pending.push(comment);
        }
        if (activeDraft?.fileId === fileId) {
          const anchor = pullRequestReviewPositionAnchor(activeDraft.position);
          groupAt(anchor.side, anchor.line).draft = true;
        }

        const collapsed = effectiveCollapsedByFileId.get(fileId) ?? false;
        const viewedEntry = viewedByPath.get(path);
        const viewedStateTag = !viewedTrackingEnabled
          ? "off"
          : !viewedEntry
            ? "untracked"
            : viewedEntry.digest === null
              ? "nodigest"
              : `${viewedEntry.state}:${pendingViewedPaths.has(`${prIdentityKey}\0${path}`) ? "1" : "0"}`;
        const annotations = [...groups.values()].map((group) => ({
          side: toViewerSide(group.side),
          lineNumber: group.line,
          metadata: {
            threads: group.threads,
            pending: group.pending,
            draft: group.draft,
          } satisfies ReviewAnnotationGroup,
        }));
        return {
          id: fileId,
          type: "diff" as const,
          fileDiff,
          annotations,
          collapsed,
          // The viewer redraws an item only when its version changes, so
          // everything its header and annotations show has to be part of it.
          // The draft's words are not: that card owns them, and folding them
          // in here would rebuild the file on every keystroke.
          version: fnv1a32(
            `${collapsed ? "1" : "0"}|${viewedStateTag}|${isSubmittingReview ? "s" : ""}|${annotations
              .map(
                ({ side, lineNumber, metadata }) =>
                  `${side}:${lineNumber}:${metadata.draft ? "d" : ""}:${metadata.pending
                    .map((comment) => `${comment.id}:${comment.body}`)
                    .join(",")}:${metadata.threads
                    .map(
                      (thread) =>
                        `${thread.id}:${thread.isResolved ? "r" : ""}:${thread.comments
                          .map(
                            (comment) =>
                              `${comment.id}:${comment.body}:${comment.reactions
                                .map(
                                  (reaction) =>
                                    `${reaction.content}${reaction.count}${reaction.viewerReacted ? "v" : ""}`,
                                )
                                .join("")}`,
                          )
                          .join(";")}`,
                    )
                    .join(",")}`,
              )
              .join("|")}`,
          ),
        };
      }),
    [
      activeDraft,
      effectiveCollapsedByFileId,
      files,
      isSubmittingReview,
      pendingComments,
      pendingViewedPaths,
      placedThreadIds,
      prIdentityKey,
      threads,
      viewedByPath,
      viewedTrackingEnabled,
    ],
  );

  const onToggleCollapsed = useCallback(
    (id: string) => {
      const overrideKey = `${prIdentityKey}\0${id}`;
      const viewedState = viewedStateByFileId.get(id);
      const currentCollapsed = effectiveCollapsedByFileId.get(id) ?? false;
      setManualCollapsedOverrides((previous) => {
        const next = new Map(previous);
        next.set(overrideKey, { collapsed: !currentCollapsed, forViewedState: viewedState });
        return next;
      });
    },
    [effectiveCollapsedByFileId, prIdentityKey, viewedStateByFileId],
  );

  const handleToggleFileViewed = useCallback(
    (path: string, nextViewed: boolean, fileDigest: string | null, fileId: string) => {
      const overrideKey = `${prIdentityKey}\0${fileId}`;
      const previousManualOverride = manualCollapsedOverrides.get(overrideKey);
      const pendingKey = `${prIdentityKey}\0${path}`;
      setPendingViewedPaths((previous) => {
        const next = new Set(previous);
        next.add(pendingKey);
        return next;
      });
      setManualCollapsedOverrides((previous) => {
        const next = new Map(previous);
        if (nextViewed && activeDraft?.fileId === fileId) {
          // Keep the file open while the user is composing an inline comment in it.
          next.set(overrideKey, { collapsed: false, forViewedState: "viewed" });
        } else {
          next.delete(overrideKey);
        }
        return next;
      });

      // Use `mutateAsync` rather than per-call `mutate(..., { onSettled })`:
      // TanStack Query stores `mutate` callbacks on one shared observer, so
      // toggling a second file while the first is in flight would drop the
      // first file's error toast and leave its checkbox disabled.
      void mutateFileViewedAsync({ path, viewed: nextViewed, fileDigest })
        .catch((error: unknown) => {
          setManualCollapsedOverrides((previous) => {
            const next = new Map(previous);
            if (previousManualOverride === undefined) {
              next.delete(overrideKey);
            } else {
              next.set(overrideKey, previousManualOverride);
            }
            return next;
          });
          toastManager.add(
            failureNotice({
              title: nextViewed ? "Couldn't mark file as viewed" : "Couldn't unmark file as viewed",
              reason:
                error instanceof Error && error.message.trim().length > 0
                  ? error.message
                  : "The server rejected the update.",
            }),
          );
        })
        .finally(() => {
          setPendingViewedPaths((previous) => {
            if (!previous.has(pendingKey)) return previous;
            const next = new Set(previous);
            next.delete(pendingKey);
            return next;
          });
        });
    },
    [activeDraft?.fileId, manualCollapsedOverrides, mutateFileViewedAsync, prIdentityKey],
  );

  const renderHeaderTrailing = useCallback(
    (item: CodeViewDiffItem<ReviewAnnotationGroup>) => {
      if (!viewedTrackingEnabled) {
        return null;
      }
      const path = resolveFileDiffPath(item.fileDiff);
      const entry = viewedByPath.get(path);
      if (!entry) {
        return null;
      }
      if (entry.digest === null) {
        return (
          <TooltipWrapper tooltip="Full file diff is unavailable, so viewed state cannot be tracked">
            <span
              className="ml-1 inline-flex h-6 shrink-0 select-none items-center gap-1.5 px-1.5 font-sans text-[11px] text-muted-foreground opacity-60"
              data-testid="pull-request-file-viewed-unavailable"
              data-file-path={path}
            >
              Viewed unavailable
            </span>
          </TooltipWrapper>
        );
      }

      const state = entry.state;
      const isViewed = state === "viewed";
      const isDismissed = state === "dismissed";
      const isPendingFile = pendingViewedPaths.has(`${prIdentityKey}\0${path}`);

      return (
        <div className="flex shrink-0 items-center gap-1.5 pl-1">
          {isDismissed ? (
            <span
              aria-label="Changed since you viewed it"
              data-testid="pull-request-file-changed-badge"
              data-file-path={path}
              className="inline-flex h-4 shrink-0 select-none items-center rounded border border-warning/25 bg-warning/10 px-1.5 font-sans text-[10px] font-medium leading-none text-warning-foreground"
            >
              Changed
            </span>
          ) : null}
          <TooltipWrapper
            tooltip={
              isViewed
                ? "Unmark file as viewed"
                : isDismissed
                  ? "Changed since you viewed it. Mark as viewed again."
                  : "Mark file as viewed"
            }
          >
            <button
              type="button"
              role="checkbox"
              aria-checked={isViewed}
              aria-label={`Mark ${path} as viewed`}
              disabled={isPendingFile}
              data-testid="pull-request-file-viewed-toggle"
              data-file-path={path}
              data-viewed-state={state}
              className={cn(
                "inline-flex h-6 shrink-0 cursor-pointer select-none items-center gap-1.5 rounded-md px-1.5 font-sans text-[11px] font-medium transition-colors focus-ring disabled:cursor-default disabled:opacity-60",
                isViewed
                  ? "text-foreground hover:bg-foreground/10"
                  : "text-muted-foreground hover:bg-foreground/10 hover:text-foreground",
              )}
              onClick={(event) => {
                event.stopPropagation();
                handleToggleFileViewed(path, !isViewed, entry.digest ?? null, item.id);
              }}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "inline-flex size-3.5 shrink-0 items-center justify-center rounded-[4px] border transition-colors",
                  isViewed
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-muted-foreground/50 bg-transparent",
                )}
              >
                {isViewed ? <CheckIcon className="size-2.5 stroke-[3]" /> : null}
              </span>
              <span>Viewed</span>
            </button>
          </TooltipWrapper>
        </div>
      );
    },
    [
      handleToggleFileViewed,
      pendingViewedPaths,
      prIdentityKey,
      viewedByPath,
      viewedTrackingEnabled,
    ],
  );

  const closeDraft = useCallback(() => {
    draftBodyRef.current = "";
    setDraft(null);
    setSelectedLines(null);
  }, []);

  const beginComment = useCallback(
    (
      range: SelectedLineRange | null,
      context: { readonly item: CodeViewItem<ReviewAnnotationGroup> },
    ) => {
      if (!range || !canComment) return;
      const item = context.item;
      if (item.type !== "diff") return;
      const fileDiff = files.find((candidate) => buildFileDiffRenderKey(candidate) === item.id);
      if (!fileDiff) return;
      // The remark hangs on the last line of the run: the host takes one line,
      // and a range that silently lost its first line would be worse.
      const side = fromViewerSide(range.endSide ?? range.side);
      const position = resolvePullRequestReviewPosition(fileDiff, range.end, side);
      if (position === null) return;
      const path = resolveFileDiffPath(fileDiff);
      const previousPath = resolveFileDiffPrevPath(fileDiff);
      draftBodyRef.current = "";
      setDraft({
        prKey: prIdentityKey,
        fileId: item.id,
        path,
        oldPath: previousPath,
        position,
        rangeLabel: formatPullRequestLineRangeLabel(range.start, range.end),
      });
    },
    [canComment, files, prIdentityKey],
  );

  const handleDraftBodyChange = useCallback((nextBody: string) => {
    draftBodyRef.current = nextBody;
  }, []);

  const submitDraft = useCallback(
    (body: string) => {
      if (!activeDraft) return;
      addComment(
        reviewKey,
        {
          id: nextPendingReviewCommentId(),
          path: activeDraft.path,
          ...(activeDraft.oldPath === null ? {} : { oldPath: activeDraft.oldPath }),
          position: activeDraft.position,
          body,
        },
        diffHeadSha,
      );
      closeDraft();
    },
    [activeDraft, addComment, closeDraft, diffHeadSha, reviewKey],
  );

  const renderAnnotation = useCallback(
    (annotation: { readonly metadata: ReviewAnnotationGroup }) => (
      <div className="font-sans text-foreground">
        {annotation.metadata.threads.map((thread) => (
          <ReviewThreadCard
            // Named with the pull request too: a thread id is the host's own,
            // and two pull requests can hand out the same one.
            key={`${reference.projectId}#${reference.number}:${thread.id}`}
            thread={thread}
            environmentId={environmentId}
            reference={reference}
            workspaceRoot={detail.workspaceRoot}
            capabilities={detail.capabilities}
            {...(onFixThread ? { onFix: () => onFixThread(thread) } : {})}
          />
        ))}
        {annotation.metadata.pending.map((comment) => (
          <PendingReviewCommentCard
            key={comment.id}
            comment={comment}
            rangeLabel={`${comment.path}:${pullRequestReviewPositionAnchor(comment.position).line}`}
            disabled={isSubmittingReview}
            onEdit={(body) => editComment(reviewKey, comment.id, body)}
            onRemove={() => removeComment(reviewKey, comment.id)}
          />
        ))}
        {annotation.metadata.draft && activeDraft ? (
          <ReviewDraftCard
            anchor={activeDraft}
            initialBody={draftBodyRef.current}
            onBodyChange={handleDraftBodyChange}
            environmentId={environmentId}
            reference={reference}
            commitId={diffHeadSha}
            onCancel={closeDraft}
            onSubmit={submitDraft}
            onSent={closeDraft}
          />
        ) : null}
      </div>
    ),
    [
      activeDraft,
      closeDraft,
      detail.capabilities,
      detail.workspaceRoot,
      diffHeadSha,
      editComment,
      environmentId,
      handleDraftBodyChange,
      isSubmittingReview,
      onFixThread,
      reference,
      removeComment,
      reviewKey,
      submitDraft,
    ],
  );

  const renderStrandedSection = useCallback(
    (heading: string, list: readonly PullRequestReviewThread[]) =>
      list.length === 0 ? null : (
        <section className="px-4 pt-4 pb-2">
          <h3 className={SECTION_LABEL_CLASS}>
            {heading} · {list.length}
          </h3>
          {list.map((thread) => (
            <ReviewThreadCard
              key={`${reference.projectId}#${reference.number}:${thread.id}`}
              thread={thread}
              environmentId={environmentId}
              reference={reference}
              workspaceRoot={detail.workspaceRoot}
              capabilities={detail.capabilities}
              showLocation
              {...(onFixThread ? { onFix: () => onFixThread(thread) } : {})}
            />
          ))}
        </section>
      ),
    [detail.capabilities, detail.workspaceRoot, environmentId, onFixThread, reference],
  );

  const renderFooter = useCallback(
    () =>
      strandedThreads.outdated.length === 0 && strandedThreads.unplaced.length === 0 ? null : (
        <>
          {renderStrandedSection("Outdated conversations", strandedThreads.outdated)}
          {renderStrandedSection("Other conversations", strandedThreads.unplaced)}
        </>
      ),
    [renderStrandedSection, strandedThreads],
  );

  const viewedProgressStrip = viewedProgress ? (
    <div
      className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-border px-4 py-2 text-xs text-muted-foreground select-none"
      data-testid="pull-request-viewed-progress"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2.5">
        <span className="font-medium text-foreground tabular-nums">
          {viewedProgress.viewed} of {viewedProgress.trackable}{" "}
          {viewedProgress.trackable === 1 ? "file" : "files"} viewed
        </span>
        <div
          className="h-1.5 w-20 shrink-0 overflow-hidden rounded-full bg-muted"
          aria-hidden="true"
        >
          <div
            className="h-full rounded-full bg-primary transition-[width] duration-150"
            style={{
              width: `${Math.round((viewedProgress.viewed / viewedProgress.trackable) * 100)}%`,
            }}
          />
        </div>
        {viewedProgress.dismissed > 0 ? (
          <span className="font-medium text-warning-foreground tabular-nums">
            {viewedProgress.dismissed} changed since viewed
          </span>
        ) : null}
      </div>
      <span className="shrink-0 text-[11px] text-muted-foreground">
        {viewedStateSource === "host"
          ? `Synced with ${pullRequestHostName(detail.provider)}`
          : "Saved on this computer"}
      </span>
    </div>
  ) : null;

  const notices = (
    <>
      {truncated ? (
        <p className="shrink-0 px-4 pt-2 text-xs text-muted-foreground">
          The diff is too large to show in full.{" "}
          <button
            type="button"
            className={TEXT_BUTTON_CLASS}
            onClick={() => openExternalUrl(detail.url)}
          >
            Open on {pullRequestHostName(detail.provider)}
          </button>{" "}
          for the rest.
        </p>
      ) : null}
      {activityTruncated ? (
        <p className="shrink-0 px-4 pt-2 text-xs text-muted-foreground">
          Some review conversations could not be loaded.{" "}
          <button
            type="button"
            className={TEXT_BUTTON_CLASS}
            onClick={() => openExternalUrl(detail.url)}
          >
            Open on {pullRequestHostName(detail.provider)}
          </button>{" "}
          to see all.
        </p>
      ) : null}
      {activityError ? (
        <p className="flex shrink-0 items-center gap-2 px-4 pt-2 text-xs text-muted-foreground">
          The conversations could not be read, so none are shown on the diff.
          <button type="button" className={TEXT_BUTTON_CLASS} onClick={onRetryActivity}>
            Retry
          </button>
        </p>
      ) : null}
    </>
  );

  // The review belongs to the pull request, not to the patch: a diff that
  // cannot be read is still one a reviewer can send remarks about, so the bar
  // survives every branch below.
  return (
    <div className="flex h-full min-h-0 flex-col">
      {isError ? (
        <p className="flex items-center gap-2 px-4 py-3 text-xs text-muted-foreground">
          The diff could not be read.
          <button type="button" className={TEXT_BUTTON_CLASS} onClick={onRetry}>
            Retry
          </button>
        </p>
      ) : isPending ? (
        <PullRequestDiffSkeleton label="Loading diff" />
      ) : !renderable ? (
        <p className="px-4 py-3 text-xs text-muted-foreground">
          This {changeRequestWord(detail.provider)} has no changes.
        </p>
      ) : (
        <>
          {notices}
          {renderable.kind === "files" ? viewedProgressStrip : null}
          {renderable.kind === "raw" ? (
            <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-4 py-3">
              <p className="text-[11px] text-muted-foreground">{renderable.reason}</p>
              <pre className="overflow-x-auto font-mono text-[11px] leading-5 text-foreground/85">
                {renderable.text}
              </pre>
            </div>
          ) : !viewerReady ? (
            <PullRequestDiffSkeleton label="Loading diff viewer" />
          ) : (
            <AnnotatedDiffView<ReviewAnnotationGroup>
              className="min-h-0 flex-1"
              items={items}
              onToggleCollapsed={onToggleCollapsed}
              renderHeaderTrailing={renderHeaderTrailing}
              renderAnnotation={renderAnnotation}
              renderFooter={renderFooter}
              selectedLines={activeSelectedLines}
              onSelectedLinesChange={(next) =>
                setSelectedLines(next ? { prKey: prIdentityKey, ...next } : null)
              }
              onLineSelectionEnd={beginComment}
              // A stray drag must not take the open draft's place, so the
              // gesture is off until it is dealt with.
              enableLineSelection={canComment && activeDraft === null}
            />
          )}
        </>
      )}
      <PullRequestReviewBar
        environmentId={environmentId}
        reference={reference}
        verdicts={detail.capabilities.review.verdicts}
        canReview={detail.viewer.canReview}
        diffHeadSha={diffHeadSha}
        currentHeadSha={detail.headSha ?? null}
      />
    </div>
  );
}

/**
 * The draft on its line. It holds its own words so a keystroke redraws this
 * card rather than the whole file, mirroring them into a parent ref so a
 * collapse or remount does not erase an unsent comment.
 */
function ReviewDraftCard({
  anchor,
  initialBody,
  onBodyChange,
  environmentId,
  reference,
  commitId,
  onCancel,
  onSubmit,
  onSent,
}: {
  readonly anchor: ReviewDraftAnchor;
  readonly initialBody: string;
  readonly onBodyChange: (body: string) => void;
  readonly environmentId: EnvironmentId;
  readonly reference: PullRequestRef;
  readonly commitId: string | null;
  readonly onCancel: () => void;
  readonly onSubmit: (body: string) => void;
  readonly onSent: () => void;
}) {
  const [body, setBody] = useState(initialBody);
  const queryClient = useQueryClient();
  const storeSubmitting = useIsSubmittingPullRequestReview(environmentId, reference);
  const review = useMutation(
    pullRequestReviewMutationOptions({ environmentId, reference, queryClient }),
  );
  const isSubmitting = review.isPending || storeSubmitting;

  const handleChange = useCallback(
    (next: string) => {
      setBody(next);
      onBodyChange(next);
    },
    [onBodyChange],
  );

  return (
    <>
      <DiffCommentDraft
        rangeLabel={anchor.rangeLabel}
        value={body}
        onChange={handleChange}
        onCancel={onCancel}
        onSubmit={onSubmit}
        submitLabel="Add to review"
        pending={isSubmitting}
        secondaryAction={{
          label: "Add single comment",
          onAction: (text) => {
            if (isSubmitting) return;
            review.mutate(
              {
                verdict: "comment",
                body: "",
                ...(commitId ? { commitId } : {}),
                comments: [
                  {
                    path: anchor.path,
                    ...(anchor.oldPath === null ? {} : { oldPath: anchor.oldPath }),
                    position: anchor.position,
                    body: text,
                  },
                ],
              },
              { onSuccess: onSent },
            );
          },
        }}
      />
      {review.isError ? (
        <p className="px-3 pb-2 text-xs text-destructive">
          {review.error instanceof Error && review.error.message.trim().length > 0
            ? review.error.message
            : "That comment could not be posted."}
        </p>
      ) : null}
    </>
  );
}
