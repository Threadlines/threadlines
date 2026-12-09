/**
 * Full issue detail pane beside the list: header actions, editable title,
 * assignees and labels editors, linked PRs, body with Markdown/HTML fidelity,
 * paginated comments with inline edit and reactions, and a bottom composer.
 */
import type {
  EnvironmentId,
  IssueActor,
  IssueComment,
  IssueDetail,
  IssueRef,
  IssueStateReason,
} from "@threadlines/contracts";
import { ISSUE_BODY_MAX_LENGTH, ISSUE_TITLE_MAX_LENGTH } from "@threadlines/contracts";
import { defaultSourceControlHost } from "@threadlines/shared/sourceControl";
import { useDebouncedValue } from "@tanstack/react-pacer";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  ExternalLinkIcon,
  FolderGit2Icon,
  GitBranchPlusIcon,
  GitPullRequestIcon,
  MessagesSquareIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  TagIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { ensureEnvironmentApi } from "../../environmentApi";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { openExternalUrl } from "../../lib/externalLinks";
import {
  issueCandidatesQueryOptions,
  issueCommentMutationOptions,
  issueDetailQueryOptions,
  issueQueryKeys,
  issueSetStateMutationOptions,
  issueUpdateCommentMutationOptions,
  issueUpdateMutationOptions,
} from "../../lib/issuesReactQuery";
import { cn, pluralize } from "../../lib/utils";
import ChatMarkdown from "../ChatMarkdown";
import { RelativeTimeLabel } from "../RelativeTimeLabel";
import { PullRequestMarkdownEditor } from "../pull-requests/PullRequestMarkdownEditor";
import {
  BackToListButton,
  CloseDetailButton,
  MetaSeparator,
  PullRequestActorAvatar,
  PullRequestActorLabel,
  PullRequestDetailSkeleton,
  PullRequestLabelPill,
  SECTION_LABEL_CLASS,
  TEXT_BUTTON_CLASS,
} from "../pull-requests/pullRequestPresentation";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Textarea } from "../ui/textarea";
import { failureNotice, toastManager } from "../ui/toast";
import { TooltipWrapper } from "../ui/tooltip";
import { IssueReactionBar } from "./IssueReactionBar";
import {
  formatIssueDisplayKey,
  issueAssigneeValue,
  issueBadgeTone,
  issueCandidatesSearchOnServer,
  issueHasSingleAssignee,
  issueHostName,
} from "./issues.logic";

const CANDIDATE_SEARCH_DEBOUNCE_MS = 250;

export interface IssueDetailPanelProps {
  readonly environmentId: EnvironmentId;
  readonly reference: IssueRef;
  readonly autoFocusTitle?: boolean;
  readonly onClose?: () => void;
  readonly onStartThread?: (detail: IssueDetail) => void;
}

export function IssueDetailPanel({
  environmentId,
  reference,
  autoFocusTitle = false,
  onClose,
  onStartThread,
}: IssueDetailPanelProps) {
  const queryClient = useQueryClient();
  const detailQuery = useQuery(issueDetailQueryOptions({ environmentId, reference }));
  const detail = detailQuery.data;

  const [isRefreshing, setIsRefreshing] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [editingBody, setEditingBody] = useState(false);
  const [extraComments, setExtraComments] = useState<readonly IssueComment[]>([]);
  const [commentsCursor, setCommentsCursor] = useState<string | null>(null);
  const [commentsHasMore, setCommentsHasMore] = useState(false);
  const [loadingMoreComments, setLoadingMoreComments] = useState(false);
  const titleRef = useRef<HTMLHeadingElement | null>(null);

  const detailKey = `${environmentId}:${reference.provider}:${reference.host}:${reference.account ?? ""}:${reference.container}:${reference.number}:${detail?.updatedAt ?? ""}`;
  useEffect(() => {
    setExtraComments([]);
    setCommentsCursor(detail?.commentsNextCursor ?? null);
    setCommentsHasMore(detail?.commentsHasMore ?? false);
  }, [detail?.commentsHasMore, detail?.commentsNextCursor, detailKey]);

  useEffect(() => {
    if (autoFocusTitle && detail) {
      titleRef.current?.focus();
    }
  }, [autoFocusTitle, detail?.number]);

  const allComments = useMemo(() => {
    if (!detail) return [];
    if (extraComments.length === 0) return detail.comments;
    const byId = new Map<string, IssueComment>();
    for (const comment of detail.comments) byId.set(comment.id, comment);
    for (const comment of extraComments) byId.set(comment.id, comment);
    return [...byId.values()];
  }, [detail, extraComments]);

  const updateMutation = useMutation(
    issueUpdateMutationOptions({ environmentId, reference, queryClient }),
  );
  const setStateMutation = useMutation(
    issueSetStateMutationOptions({ environmentId, reference, queryClient }),
  );

  const { copyToClipboard, isCopied } = useCopyToClipboard();

  const handleRefresh = useCallback(async () => {
    setIsRefreshing(true);
    try {
      const fresh = await ensureEnvironmentApi(environmentId).issues.detail({
        ...reference,
        force: true,
      });
      queryClient.setQueryData(issueQueryKeys.detail(environmentId, reference), fresh);
      setExtraComments([]);
      setCommentsCursor(fresh.commentsNextCursor);
      setCommentsHasMore(fresh.commentsHasMore);
    } catch (error) {
      toastManager.add(
        failureNotice({
          title: "Couldn't refresh the issue",
          error,
        }),
      );
    } finally {
      setIsRefreshing(false);
    }
  }, [environmentId, queryClient, reference]);

  const handleLoadMoreComments = useCallback(async () => {
    if (!commentsCursor || loadingMoreComments) return;
    setLoadingMoreComments(true);
    try {
      const page = await ensureEnvironmentApi(environmentId).issues.comments({
        ...reference,
        cursor: commentsCursor,
      });
      setExtraComments((current) => [...current, ...page.comments]);
      setCommentsCursor(page.nextCursor);
      setCommentsHasMore(page.hasMore);
    } catch (error) {
      toastManager.add(
        failureNotice({
          title: "Couldn't load more comments",
          error,
        }),
      );
    } finally {
      setLoadingMoreComments(false);
    }
  }, [commentsCursor, environmentId, loadingMoreComments, reference]);

  if (detailQuery.isPending) {
    return (
      <PullRequestDetailSkeleton
        label="Loading issue"
        backLabel="Back to issues"
        closeLabel="Close issue details"
        {...(onClose ? { onClose } : {})}
      />
    );
  }

  if (detailQuery.isError || !detail) {
    return (
      <div className="flex h-full flex-col">
        {onClose ? (
          <div className="flex items-center justify-between border-b border-border px-4 py-2">
            <BackToListButton label="Back to issues" onClick={onClose} />
            <CloseDetailButton label="Close issue details" onClick={onClose} />
          </div>
        ) : null}
        <Empty className="flex-1">
          <EmptyHeader>
            <EmptyTitle>Couldn't load issue {formatIssueDisplayKey(reference)}</EmptyTitle>
            <EmptyDescription>
              {detailQuery.error instanceof Error
                ? detailQuery.error.message
                : "The host did not return this issue."}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button variant="outline" size="sm" onClick={() => void detailQuery.refetch()}>
              Try again
            </Button>
          </EmptyContent>
        </Empty>
      </div>
    );
  }

  const tone = issueBadgeTone(detail.state, detail.stateReason, detail.hostState);
  const hostName = issueHostName(detail.provider, detail.host);
  const defaultHost = defaultSourceControlHost(detail.provider);
  const isJira = detail.provider === "jira";
  const containerLabel = isJira
    ? detail.host
    : !defaultHost || detail.host.toLowerCase() !== defaultHost.toLowerCase()
      ? `${detail.host}/${detail.container}`
      : detail.container;
  const issueKey = formatIssueDisplayKey(detail);
  const issueRefText = isJira ? issueKey : `${containerLabel}${issueKey}`;
  const bodyEditable = detail.bodyEditable !== false;
  const canEditIssue = detail.viewer.canManage && detail.capabilities.editIssue;
  const canCloseReopen = detail.viewer.canManage && detail.capabilities.closeReopen;
  const canManageLabels = detail.viewer.canManage && detail.capabilities.labels;
  const canManageAssignees = detail.viewer.canManage && detail.capabilities.assignees;

  const saveTitle = () => {
    const trimmed = titleDraft.trim();
    if (!trimmed || trimmed === detail.title) {
      setEditingTitle(false);
      return;
    }
    updateMutation.mutate(
      { title: trimmed },
      {
        onSuccess: () => setEditingTitle(false),
        onError: (error) => {
          toastManager.add(failureNotice({ title: "Couldn't update the title", error }));
        },
      },
    );
  };

  const handleSetState = (nextState: "open" | "closed", stateReason?: IssueStateReason | null) => {
    setStateMutation.mutate(
      {
        state: nextState,
        ...(stateReason !== undefined ? { stateReason } : {}),
      },
      {
        onError: (error) => {
          toastManager.add(
            failureNotice({
              title:
                nextState === "closed" ? "Couldn't close the issue" : "Couldn't reopen the issue",
              error,
            }),
          );
        },
      },
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="issue-detail-panel">
      {/* Header */}
      <header className="shrink-0 border-b border-border px-4 py-3">
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          {onClose ? <BackToListButton label="Back to issues" onClick={onClose} /> : null}
          <span className="min-w-0 truncate font-mono text-[11px]">{containerLabel}</span>
          <span className="shrink-0 font-mono text-[11px] text-foreground/80">{issueKey}</span>
          {detail.workItemType ? (
            <>
              <MetaSeparator />
              <span className="shrink-0 font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
                {detail.workItemType}
              </span>
            </>
          ) : null}
          <TooltipWrapper tooltip={isCopied ? "Copied" : `Copy ${issueRefText}`}>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={`Copy ${issueRefText}`}
              onClick={() => copyToClipboard(issueRefText)}
            >
              {isCopied ? <CheckIcon /> : <CopyIcon />}
            </Button>
          </TooltipWrapper>
          <div className="ml-auto flex shrink-0 items-center gap-0.5">
            <Button
              variant="ghost"
              size="icon-xs"
              tooltip={`Open on ${hostName}`}
              aria-label={`Open on ${hostName}`}
              onClick={() => openExternalUrl(detail.url)}
            >
              <ExternalLinkIcon />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              tooltip="Refresh"
              aria-label="Refresh issue"
              data-testid="issue-detail-refresh"
              onClick={() => void handleRefresh()}
            >
              <RefreshCwIcon
                className={cn(
                  "size-3.5",
                  (isRefreshing || detailQuery.isFetching) &&
                    "animate-spin motion-reduce:animate-none",
                )}
              />
            </Button>
            {onClose ? <CloseDetailButton label="Close issue details" onClick={onClose} /> : null}
          </div>
        </div>

        {/* Title */}
        <div className="mt-2">
          {editingTitle ? (
            <div className="flex items-center gap-1.5">
              <Input
                autoFocus
                size="sm"
                maxLength={ISSUE_TITLE_MAX_LENGTH}
                value={titleDraft}
                aria-label="Issue title"
                data-testid="issue-title-edit-input"
                onChange={(event) => setTitleDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    saveTitle();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    setEditingTitle(false);
                  }
                }}
              />
              <Button
                size="xs"
                disabled={updateMutation.isPending || titleDraft.trim().length === 0}
                data-testid="issue-title-edit-save"
                onClick={saveTitle}
              >
                Save
              </Button>
              <Button
                variant="ghost"
                size="xs"
                disabled={updateMutation.isPending}
                onClick={() => setEditingTitle(false)}
              >
                Cancel
              </Button>
            </div>
          ) : (
            <div className="group/title flex items-start gap-1.5">
              <h2
                ref={titleRef}
                tabIndex={-1}
                className="min-w-0 flex-1 text-base font-medium leading-snug tracking-tight text-foreground outline-none"
                data-testid="issue-detail-title"
              >
                {detail.title}
              </h2>
              {canEditIssue ? (
                <Button
                  variant="ghost"
                  size="icon-xs"
                  tooltip="Edit title"
                  aria-label="Edit title"
                  data-testid="issue-title-edit-button"
                  className="shrink-0 opacity-70 hover:opacity-100"
                  onClick={() => {
                    setTitleDraft(detail.title);
                    setEditingTitle(true);
                  }}
                >
                  <PencilIcon />
                </Button>
              ) : null}
            </div>
          )}
        </div>

        {/* Status and primary actions */}
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <span className={cn("inline-flex items-center gap-1 font-medium", tone.className)}>
              <tone.Icon aria-hidden className="size-3.5" />
              <span data-testid="issue-detail-state">{tone.label}</span>
            </span>
            <MetaSeparator />
            <PullRequestActorLabel actor={detail.author} />
            <span>
              opened <RelativeTimeLabel at={detail.createdAt} />
            </span>
            {detail.inWorkspace ? (
              <>
                <MetaSeparator />
                <span className="inline-flex items-center gap-1 text-muted-foreground">
                  <FolderGit2Icon aria-hidden className="size-3" />
                  In workspace
                </span>
              </>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {onStartThread ? (
              <Button
                size="xs"
                variant="outline"
                data-testid="issue-start-thread-button"
                onClick={() => onStartThread(detail)}
              >
                <GitBranchPlusIcon className="size-3.5" />
                {detail.inWorkspace || detail.repositories.length === 0
                  ? "Start thread"
                  : "Clone & start thread"}
              </Button>
            ) : null}

            {canCloseReopen ? (
              detail.state === "open" ? (
                detail.capabilities.closeReasons ? (
                  <Menu>
                    <MenuTrigger
                      render={
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={setStateMutation.isPending}
                          data-testid="issue-close-menu"
                        />
                      }
                    >
                      Close
                      <ChevronDownIcon className="size-3 opacity-60" />
                    </MenuTrigger>
                    <MenuPopup align="end" className="w-48">
                      <MenuItem
                        data-testid="issue-close-completed"
                        onClick={() => handleSetState("closed", "completed")}
                      >
                        Close as completed
                      </MenuItem>
                      <MenuItem
                        data-testid="issue-close-not-planned"
                        onClick={() => handleSetState("closed", "not-planned")}
                      >
                        Close as not planned
                      </MenuItem>
                    </MenuPopup>
                  </Menu>
                ) : (
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={setStateMutation.isPending}
                    data-testid="issue-close-button"
                    onClick={() => handleSetState("closed", "completed")}
                  >
                    Close issue
                  </Button>
                )
              ) : (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={setStateMutation.isPending}
                  data-testid="issue-reopen-button"
                  onClick={() => handleSetState("open", "reopened")}
                >
                  Reopen issue
                </Button>
              )
            ) : null}
          </div>
        </div>
      </header>

      {/* Scrollable body + metadata + comments */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {/* Metadata rows */}
        <section className="border-b border-border/60 px-4 py-2.5">
          <IssueMetaRow icon={<UsersIcon aria-hidden className="size-3.5" />} label="Assignees">
            <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
              {detail.assignees.length === 0 ? (
                <span className="text-muted-foreground">Unassigned</span>
              ) : (
                detail.assignees.map((assignee) => (
                  <PullRequestActorLabel key={assignee.login} actor={assignee} />
                ))
              )}
            </span>
            {canManageAssignees ? (
              <IssueAssigneesPicker
                environmentId={environmentId}
                detail={detail}
                saving={updateMutation.isPending}
                onSave={(assignees) => {
                  updateMutation.mutate(
                    { assignees },
                    {
                      onError: (error) =>
                        toastManager.add(
                          failureNotice({ title: "Couldn't update assignees", error }),
                        ),
                    },
                  );
                }}
              />
            ) : null}
          </IssueMetaRow>

          <IssueMetaRow icon={<TagIcon aria-hidden className="size-3.5" />} label="Labels">
            <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
              {detail.labels.length === 0 ? (
                <span className="text-muted-foreground">No labels</span>
              ) : (
                detail.labels.map((label) => (
                  <PullRequestLabelPill
                    key={label.name}
                    name={label.name}
                    color={label.color}
                    className="text-xs leading-4"
                  />
                ))
              )}
            </span>
            {canManageLabels ? (
              <IssueLabelsPicker
                environmentId={environmentId}
                detail={detail}
                saving={updateMutation.isPending}
                onSave={(labels) => {
                  updateMutation.mutate(
                    { labels },
                    {
                      onError: (error) =>
                        toastManager.add(failureNotice({ title: "Couldn't update labels", error })),
                    },
                  );
                }}
              />
            ) : null}
          </IssueMetaRow>

          {detail.linkedPullRequests.length > 0 ? (
            <IssueMetaRow
              icon={<GitPullRequestIcon aria-hidden className="size-3.5" />}
              label="Linked PRs"
            >
              <span className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                {detail.linkedPullRequests.map((pr) => (
                  <button
                    key={`${pr.repository}#${pr.number}`}
                    type="button"
                    className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-sm text-foreground/85 hover:underline focus-ring"
                    onClick={() => openExternalUrl(pr.url)}
                  >
                    <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                      #{pr.number}
                    </span>
                    <span className="truncate">{pr.title}</span>
                  </button>
                ))}
              </span>
            </IssueMetaRow>
          ) : null}
        </section>

        {/* Issue description */}
        <section className="group/reactions border-b border-border/60 px-4 py-4">
          <div className="mb-2 flex items-center justify-between gap-2">
            <h3 className={cn(SECTION_LABEL_CLASS, "mb-0")}>Description</h3>
            {canEditIssue && bodyEditable && !editingBody ? (
              <button
                type="button"
                className={cn(TEXT_BUTTON_CLASS, "text-xs")}
                data-testid="issue-body-edit-button"
                onClick={() => setEditingBody(true)}
              >
                Edit
              </button>
            ) : null}
          </div>

          {editingBody ? (
            <div className="flex flex-col gap-1.5">
              {detail.bodyFormat === "html" ? (
                <p className="text-[11px] text-muted-foreground">
                  This work item uses HTML formatting, which will be preserved on save.
                </p>
              ) : null}
              <PullRequestMarkdownEditor
                value={detail.body}
                cwd=""
                environmentId={environmentId}
                label="Edit issue description"
                placeholder="Write a description..."
                saving={updateMutation.isPending}
                allowEmpty
                onCancel={() => setEditingBody(false)}
                onSave={(nextBody) => {
                  updateMutation.mutate(
                    { body: nextBody, bodyFormat: detail.bodyFormat },
                    {
                      onSuccess: () => setEditingBody(false),
                      onError: (error) => {
                        toastManager.add(
                          failureNotice({ title: "Couldn't update the description", error }),
                        );
                      },
                    },
                  );
                }}
              />
            </div>
          ) : detail.body.trim().length > 0 ? (
            <div data-testid="issue-detail-body">
              <ChatMarkdown text={detail.body} cwd="" environmentId={environmentId} html="github" />
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">No description provided.</p>
          )}
          {canEditIssue && !bodyEditable ? (
            <RichBodyNote
              testId="issue-body-readonly-note"
              subject="description"
              hostName={hostName}
              url={detail.url}
            />
          ) : null}

          <IssueReactionBar
            className="mt-3"
            reactions={detail.reactions}
            canReact={detail.capabilities.reactions && detail.viewer.canComment}
            environmentId={environmentId}
            reference={reference}
          />
        </section>

        {/* Comments */}
        <section className="px-4 py-4">
          <h3 className={SECTION_LABEL_CLASS}>
            Comments · {Math.max(detail.commentCount, allComments.length)}
          </h3>
          {allComments.length > 0 ? (
            <div
              className="flex flex-col divide-y divide-border/50"
              data-testid="issue-comments-list"
            >
              {allComments.map((comment) => (
                <IssueCommentRow
                  key={comment.id}
                  comment={comment}
                  environmentId={environmentId}
                  reference={reference}
                  canEdit={comment.viewerIsAuthor && detail.capabilities.editComment}
                  hostName={hostName}
                  fallbackUrl={detail.url}
                  canReact={detail.capabilities.reactions && detail.viewer.canComment}
                />
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">No comments yet.</p>
          )}

          {commentsHasMore && commentsCursor ? (
            <div className="mt-3 flex justify-center">
              <Button
                variant="outline"
                size="xs"
                disabled={loadingMoreComments}
                data-testid="issue-comments-load-more"
                onClick={() => void handleLoadMoreComments()}
              >
                {loadingMoreComments ? "Loading comments..." : "Load more comments"}
              </Button>
            </div>
          ) : null}

          {detail.capabilities.comment && detail.viewer.canComment ? (
            <IssueCommentComposer environmentId={environmentId} reference={reference} />
          ) : null}
        </section>
      </div>
    </div>
  );
}

function IssueMetaRow({
  icon,
  label,
  children,
}: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="grid min-h-7 grid-cols-[5.5rem_minmax(0,1fr)] items-center gap-2 py-1 text-xs">
      <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground select-none">
        {icon}
        {label}
      </span>
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">{children}</span>
    </div>
  );
}

/**
 * Shown where a body holds attachments or formatting that Markdown editing would
 * drop (Jira media, panels, mentions), so the edit happens on the host instead.
 */
function RichBodyNote({
  testId,
  subject,
  hostName,
  url,
}: {
  readonly testId: string;
  readonly subject: "description" | "comment";
  readonly hostName: string;
  readonly url: string;
}) {
  return (
    <p className="mt-2 text-[11px] text-muted-foreground" data-testid={testId}>
      This {subject} has attachments or formatting that editing here would lose.{" "}
      <button
        type="button"
        className={cn(TEXT_BUTTON_CLASS, "inline-flex items-center gap-0.5 text-[11px]")}
        onClick={() => openExternalUrl(url)}
      >
        Edit in {hostName}
        <ExternalLinkIcon aria-hidden className="size-3" />
      </button>
    </p>
  );
}

function IssueCommentRow({
  comment,
  environmentId,
  reference,
  canEdit: canEditComment,
  hostName,
  fallbackUrl,
  canReact,
}: {
  readonly comment: IssueComment;
  readonly environmentId: EnvironmentId;
  readonly reference: IssueRef;
  readonly canEdit: boolean;
  readonly hostName: string;
  readonly fallbackUrl: string;
  readonly canReact: boolean;
}) {
  const richBody = comment.bodyEditable === false;
  const canEdit = canEditComment && !richBody;
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const updateComment = useMutation(
    issueUpdateCommentMutationOptions({ environmentId, reference, queryClient }),
  );

  return (
    <article className="group/reactions py-3" data-testid={`issue-comment-${comment.id}`}>
      <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        <PullRequestActorLabel actor={comment.author} className="text-foreground/85" />
        <MetaSeparator />
        <span className="shrink-0 font-mono text-[11px] tabular-nums">
          <RelativeTimeLabel at={comment.createdAt} />
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {canEdit && !editing ? (
            <button
              type="button"
              className={cn(TEXT_BUTTON_CLASS, "text-[11px]")}
              data-testid={`issue-comment-edit-${comment.id}`}
              onClick={() => setEditing(true)}
            >
              Edit
            </button>
          ) : null}
          {comment.url ? (
            <Button
              variant="ghost"
              size="icon-xs"
              tooltip="Open comment on host"
              aria-label="Open comment on host"
              onClick={() => openExternalUrl(comment.url!)}
            >
              <ExternalLinkIcon />
            </Button>
          ) : null}
        </div>
      </div>

      <div className="mt-1.5">
        {editing ? (
          <PullRequestMarkdownEditor
            value={comment.body}
            cwd=""
            environmentId={environmentId}
            label="Edit comment"
            saving={updateComment.isPending}
            rows={4}
            onCancel={() => setEditing(false)}
            onSave={(nextBody) => {
              updateComment.mutate(
                { commentId: comment.id, body: nextBody, bodyFormat: comment.bodyFormat },
                {
                  onSuccess: () => setEditing(false),
                  onError: (error) => {
                    toastManager.add(
                      failureNotice({ title: "Couldn't update the comment", error }),
                    );
                  },
                },
              );
            }}
          />
        ) : (
          <ChatMarkdown text={comment.body} cwd="" environmentId={environmentId} html="github" />
        )}
        {canEditComment && richBody ? (
          <RichBodyNote
            testId={`issue-comment-readonly-note-${comment.id}`}
            subject="comment"
            hostName={hostName}
            url={comment.url ?? fallbackUrl}
          />
        ) : null}
      </div>

      <IssueReactionBar
        className="mt-2"
        reactions={comment.reactions}
        canReact={canReact}
        subjectId={comment.id}
        environmentId={environmentId}
        reference={reference}
      />
    </article>
  );
}

function IssueCommentComposer({
  environmentId,
  reference,
}: {
  readonly environmentId: EnvironmentId;
  readonly reference: IssueRef;
}) {
  const queryClient = useQueryClient();
  const [body, setBody] = useState("");
  const [preview, setPreview] = useState(false);
  const addComment = useMutation(
    issueCommentMutationOptions({ environmentId, reference, queryClient }),
  );

  const canPost = body.trim().length > 0 && !addComment.isPending;

  const submit = () => {
    const trimmed = body.trim();
    if (!trimmed) return;
    addComment.mutate(trimmed, {
      onSuccess: () => {
        setBody("");
        setPreview(false);
      },
      onError: (error) => {
        toastManager.add(failureNotice({ title: "Couldn't post the comment", error }));
      },
    });
  };

  return (
    <div className="mt-4 flex flex-col gap-2 border-t border-border/60 pt-4">
      <div className="flex items-center justify-between">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground/80">
          <MessagesSquareIcon aria-hidden className="size-3.5 text-muted-foreground" />
          Add a comment
        </span>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="text-muted-foreground"
          aria-pressed={preview}
          onClick={() => setPreview((current) => !current)}
        >
          {preview ? "Write" : "Preview"}
        </Button>
      </div>
      {preview ? (
        <div className="min-h-20 rounded-lg border border-border px-3 py-2">
          {body.trim().length === 0 ? (
            <p className="text-xs text-muted-foreground">Nothing to preview.</p>
          ) : (
            <ChatMarkdown text={body} cwd="" environmentId={environmentId} html="github" />
          )}
        </div>
      ) : (
        <Textarea
          size="sm"
          rows={3}
          maxLength={ISSUE_BODY_MAX_LENGTH}
          value={body}
          disabled={addComment.isPending}
          placeholder="Leave a comment"
          aria-label="Leave a comment"
          data-testid="issue-comment-input"
          onChange={(event) => setBody(event.target.value)}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && canPost) {
              event.preventDefault();
              submit();
            }
          }}
        />
      )}
      <div className="flex justify-end">
        <Button size="xs" disabled={!canPost} data-testid="issue-comment-submit" onClick={submit}>
          {addComment.isPending ? "Commenting..." : "Comment"}
        </Button>
      </div>
    </div>
  );
}

function IssueLabelsPicker({
  environmentId,
  detail,
  saving,
  onSave,
}: {
  readonly environmentId: EnvironmentId;
  readonly detail: IssueDetail;
  readonly saving: boolean;
  readonly onSave: (labels: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [draft, setDraft] = useState<string[]>(detail.labels.map((label) => label.name));

  useEffect(() => {
    if (open) {
      setDraft(detail.labels.map((label) => label.name));
      setSearch("");
    }
  }, [detail.labels, open]);

  const searchOnServer = issueCandidatesSearchOnServer(detail.provider);
  const [debouncedSearch] = useDebouncedValue(search.trim(), {
    wait: CANDIDATE_SEARCH_DEBOUNCE_MS,
  });
  const candidatesQuery = useQuery({
    ...issueCandidatesQueryOptions({
      environmentId,
      containerInput: {
        provider: detail.provider,
        host: detail.host,
        container: detail.container,
        ...(detail.account ? { account: detail.account } : {}),
        ...(searchOnServer && debouncedSearch.length > 0 ? { query: debouncedSearch } : {}),
      },
    }),
    enabled: open && detail.capabilities.listLabelCandidates,
    placeholderData: keepPreviousData,
  });

  const choices = useMemo(() => {
    const map = new Map<string, { readonly name: string; readonly color: string | null }>();
    for (const label of detail.labels) map.set(label.name.toLowerCase(), label);
    for (const label of candidatesQuery.data?.labels ?? []) {
      if (!map.has(label.name.toLowerCase())) map.set(label.name.toLowerCase(), label);
    }
    const needle = search.trim().toLowerCase();
    return [...map.values()].filter((label) => label.name.toLowerCase().includes(needle));
  }, [candidatesQuery.data?.labels, detail.labels, search]);

  const toggle = (name: string) => {
    setDraft((current) =>
      current.some((item) => item.toLowerCase() === name.toLowerCase())
        ? current.filter((item) => item.toLowerCase() !== name.toLowerCase())
        : [...current, name],
    );
  };

  const trimmedSearch = search.trim();
  const canAddCustom =
    trimmedSearch.length > 0 &&
    !choices.some((choice) => choice.name.toLowerCase() === trimmedSearch.toLowerCase());

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            className={cn(TEXT_BUTTON_CLASS, "shrink-0 text-xs")}
            data-testid="issue-labels-edit"
          />
        }
      >
        Edit
      </PopoverTrigger>
      <PopoverPopup align="end" className="w-64 p-2">
        <div className="flex flex-col gap-2">
          <Input
            size="sm"
            value={search}
            placeholder={
              detail.capabilities.listLabelCandidates ? "Search labels..." : "Type a tag and Enter"
            }
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && trimmedSearch.length > 0) {
                event.preventDefault();
                toggle(trimmedSearch);
                setSearch("");
              }
            }}
          />
          <div className="flex max-h-44 flex-col gap-0.5 overflow-y-auto">
            {canAddCustom ? (
              <button
                type="button"
                className="flex cursor-pointer items-center gap-1.5 rounded px-2 py-1 text-left text-xs text-foreground hover:bg-muted"
                onClick={() => {
                  toggle(trimmedSearch);
                  setSearch("");
                }}
              >
                <PlusIcon aria-hidden className="size-3" />
                Add "{trimmedSearch}"
              </button>
            ) : null}
            {choices.map((label) => {
              const selected = draft.some(
                (item) => item.toLowerCase() === label.name.toLowerCase(),
              );
              return (
                <button
                  key={label.name}
                  type="button"
                  aria-pressed={selected}
                  className={cn(
                    "flex cursor-pointer items-center justify-between gap-2 rounded px-1.5 py-1 text-left text-xs hover:bg-muted",
                    selected && "bg-accent",
                  )}
                  onClick={() => toggle(label.name)}
                >
                  <PullRequestLabelPill name={label.name} color={label.color} />
                  {selected ? <CheckIcon aria-hidden className="size-3 shrink-0" /> : null}
                </button>
              );
            })}
          </div>
          <div className="flex justify-end gap-1.5 border-t border-border/60 pt-2">
            <Button size="xs" variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              size="xs"
              disabled={saving}
              data-testid="issue-labels-save"
              onClick={() => {
                onSave(draft);
                setOpen(false);
              }}
            >
              Apply
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function IssueAssigneesPicker({
  environmentId,
  detail,
  saving,
  onSave,
}: {
  readonly environmentId: EnvironmentId;
  readonly detail: IssueDetail;
  readonly saving: boolean;
  readonly onSave: (assignees: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [draft, setDraft] = useState<readonly IssueActor[]>(detail.assignees);

  useEffect(() => {
    if (open) {
      setDraft(detail.assignees);
      setSearch("");
    }
  }, [detail.assignees, open]);

  const searchOnServer = issueCandidatesSearchOnServer(detail.provider);
  const [debouncedSearch] = useDebouncedValue(search.trim(), {
    wait: CANDIDATE_SEARCH_DEBOUNCE_MS,
  });
  const candidatesQuery = useQuery({
    ...issueCandidatesQueryOptions({
      environmentId,
      containerInput: {
        provider: detail.provider,
        host: detail.host,
        container: detail.container,
        ...(detail.account ? { account: detail.account } : {}),
        ...(searchOnServer && debouncedSearch.length > 0 ? { query: debouncedSearch } : {}),
      },
    }),
    enabled: open && detail.capabilities.listAssigneeCandidates,
    placeholderData: keepPreviousData,
  });

  const choices = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const matches = (person: IssueActor) => person.login.toLowerCase().includes(needle);
    const byValue = new Map<string, IssueActor>();
    for (const person of [...detail.assignees, ...draft]) {
      const value = issueAssigneeValue(person).toLowerCase();
      if (!byValue.has(value) && matches(person)) byValue.set(value, person);
    }
    for (const person of candidatesQuery.data?.assignees ?? []) {
      const value = issueAssigneeValue(person).toLowerCase();
      // Server-searched hosts already matched names and emails; keep their results.
      if (!byValue.has(value) && (searchOnServer || matches(person))) byValue.set(value, person);
    }
    return [...byValue.values()];
  }, [candidatesQuery.data?.assignees, detail.assignees, draft, search, searchOnServer]);

  const isSingleAssignee = issueHasSingleAssignee(detail.provider);

  const toggle = (person: IssueActor) => {
    const value = issueAssigneeValue(person).toLowerCase();
    setDraft((current) => {
      if (current.some((item) => issueAssigneeValue(item).toLowerCase() === value)) {
        return current.filter((item) => issueAssigneeValue(item).toLowerCase() !== value);
      }
      return isSingleAssignee ? [person] : [...current, person];
    });
  };

  const typedPerson = (login: string): IssueActor => ({ login, isBot: false, avatarUrl: null });

  const trimmedSearch = search.trim();
  const canAddCustom =
    trimmedSearch.length > 0 &&
    !choices.some((choice) => choice.login.toLowerCase() === trimmedSearch.toLowerCase());

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            className={cn(TEXT_BUTTON_CLASS, "shrink-0 text-xs")}
            data-testid="issue-assignees-edit"
          />
        }
      >
        Edit
      </PopoverTrigger>
      <PopoverPopup align="end" className="w-64 p-2">
        <div className="flex flex-col gap-2">
          <Input
            size="sm"
            value={search}
            placeholder={
              detail.capabilities.listAssigneeCandidates
                ? "Search assignees..."
                : "Type login or email and Enter"
            }
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && trimmedSearch.length > 0) {
                event.preventDefault();
                toggle(typedPerson(trimmedSearch));
                setSearch("");
              }
            }}
          />
          <div className="flex max-h-44 flex-col gap-0.5 overflow-y-auto">
            {canAddCustom ? (
              <button
                type="button"
                className="flex cursor-pointer items-center gap-1.5 rounded px-2 py-1 text-left text-xs text-foreground hover:bg-muted"
                onClick={() => {
                  toggle(typedPerson(trimmedSearch));
                  setSearch("");
                }}
              >
                <PlusIcon aria-hidden className="size-3" />
                Assign "{trimmedSearch}"
              </button>
            ) : null}
            {choices.map((person) => {
              const value = issueAssigneeValue(person).toLowerCase();
              const selected = draft.some(
                (item) => issueAssigneeValue(item).toLowerCase() === value,
              );
              return (
                <button
                  key={issueAssigneeValue(person)}
                  type="button"
                  aria-pressed={selected}
                  className={cn(
                    "flex cursor-pointer items-center justify-between gap-2 rounded px-1.5 py-1 text-left text-xs hover:bg-muted",
                    selected && "bg-accent",
                  )}
                  onClick={() => toggle(person)}
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <PullRequestActorAvatar
                      actor={{ login: person.login, isBot: false, avatarUrl: person.avatarUrl }}
                    />
                    <span className="truncate">{person.login}</span>
                  </span>
                  {selected ? (
                    <XIcon aria-hidden className="size-3 shrink-0" />
                  ) : (
                    <PlusIcon aria-hidden className="size-3 shrink-0 opacity-50" />
                  )}
                </button>
              );
            })}
          </div>
          <div className="flex items-center justify-between gap-1.5 border-t border-border/60 pt-2">
            {draft.length > 0 ? (
              <button
                type="button"
                className={cn(TEXT_BUTTON_CLASS, "text-xs")}
                onClick={() => setDraft([])}
              >
                Clear ({pluralize(draft.length, "assignee")})
              </button>
            ) : (
              <span />
            )}
            <div className="flex items-center gap-1.5">
              <Button size="xs" variant="ghost" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button
                size="xs"
                disabled={saving}
                data-testid="issue-assignees-save"
                onClick={() => {
                  onSave(draft.map(issueAssigneeValue));
                  setOpen(false);
                }}
              >
                Apply
              </Button>
            </div>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
