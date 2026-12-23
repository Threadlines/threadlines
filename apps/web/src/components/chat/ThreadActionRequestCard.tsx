/** A thread action is an explicit app command, independent of the message draft. */
import {
  scopedProjectKey,
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@threadlines/client-runtime";
import {
  OrchestrationDispatchCommandError,
  type ProjectId,
  type ScopedThreadRef,
} from "@threadlines/contracts";
import { hasLiveCommandRun } from "@threadlines/shared/commandRuns";
import { hasWaitingCommandCard } from "@threadlines/shared/goalWaitPause";
import { pendingThreadActionRequest } from "@threadlines/shared/threadActionRequest";
import { goalUnfinished } from "@threadlines/shared/threadGoal";
import { useRouter } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { ArchiveIcon, ArchiveRestoreIcon, Trash2Icon } from "lucide-react";
import { useRef, useState } from "react";

import { composerDraftHasUserContent, useComposerDraftStore } from "../../composerDraftStore";
import { readEnvironmentApi } from "../../environmentApi";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useSettings } from "../../hooks/useSettings";
import { refreshArchivedThreadsForEnvironment } from "../../lib/archivedThreadsState";
import { newCommandId } from "../../lib/utils";
import {
  selectProjectByRef,
  selectSidebarThreadSummaryByRef,
  selectThreadByRef,
  selectThreadIdsByProjectRef,
  useStore,
} from "../../store";
import { selectBusyTerminals, useTerminalStateStore } from "../../terminalStateStore";
import { isAutoArchiveProtectedThread } from "../../threadAutoArchive";
import { resolveThreadRouteRef } from "../../threadRoutes";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { failureNotice, toastManager } from "../ui/toast";
import { useDraftScreenNoticeStore } from "./draftSurface";

type Request = NonNullable<ReturnType<typeof pendingThreadActionRequest>>;
const isDispatchError = Schema.is(OrchestrationDispatchCommandError);

/** Bind all checks and the answer to the computer where the request was made. */
export interface ThreadActionReviewProps {
  readonly source: ScopedThreadRef;
  readonly computerLabel: string;
  readonly projectId: ProjectId;
  readonly request: Request;
}

export interface ClosingThreadTarget {
  readonly ref: ScopedThreadRef;
  readonly title: string;
  readonly isCurrent: boolean;
}

/** Threads whose open terminals and unsent drafts would be lost if the action runs. */
export function closingThreadsForAction(
  source: ScopedThreadRef,
  request: Pick<Request, "action" | "targetThreadId" | "targetTitle" | "children">,
): ReadonlyArray<ClosingThreadTarget> {
  if (request.action === "unarchive") return [];
  const targets: ClosingThreadTarget[] = [
    {
      ref: scopeThreadRef(source.environmentId, request.targetThreadId),
      title: request.targetTitle,
      isCurrent: request.targetThreadId === source.threadId,
    },
  ];
  if (request.action === "archive") {
    for (const child of request.children) {
      if (child.archived) continue;
      targets.push({
        ref: scopeThreadRef(source.environmentId, child.threadId),
        title: child.title,
        isCurrent: child.threadId === source.threadId,
      });
    }
  }
  return targets;
}

/** Check the sidebar even for affected threads whose transcripts have not loaded here. */
export function threadActionReviewMode(
  { source, projectId, request }: Pick<ThreadActionReviewProps, "source" | "projectId" | "request">,
  state: ReturnType<typeof useStore.getState>,
): "review" | "dismiss" | null {
  const thread = selectThreadByRef(state, source);
  const project = selectProjectByRef(state, scopeProjectRef(source.environmentId, projectId));
  if (!thread || !project) return null;
  const current = pendingThreadActionRequest(thread.activities, thread.latestTurn);
  if (current?.activityId !== request.activityId || current.guard !== request.guard) {
    return null;
  }
  if (
    hasWaitingCommandCard(thread) ||
    hasLiveCommandRun(thread.commandRuns) ||
    thread.agentRequests?.open.length ||
    thread.childRequests?.open.length ||
    goalUnfinished(thread.goal) ||
    thread.checkBacks?.some((job) => !job.dormant) ||
    thread.voiceActive ||
    thread.workflowRuns?.some((run) => run.status === "running") ||
    thread.subagents?.some((agent) => ["running", "starting", "waiting"].includes(agent.status))
  ) {
    return null;
  }
  const from = selectSidebarThreadSummaryByRef(state, source);
  if (
    !from ||
    from.projectId !== projectId ||
    from.latestTurn?.state !== "completed" ||
    from.latestTurn.turnId !== thread.latestTurn?.turnId ||
    isAutoArchiveProtectedThread({ ...from, pinnedAt: null })
  ) {
    return null;
  }

  // Archived threads are absent from the open list. If one reappears, the
  // review is stale. The server also checks the exact archive time on approval.
  const targets = [
    {
      threadId: request.targetThreadId,
      title: request.targetTitle,
      archived: request.targetArchivedAt !== undefined,
    },
    ...request.children,
  ];
  // A changed target can leave a request open in the source. Allow only a
  // dismissal, and still check every other participant for outstanding work.
  let stale = project.name !== request.projectTitle;
  for (const { threadId, title, archived } of targets) {
    const summary = selectSidebarThreadSummaryByRef(
      state,
      scopeThreadRef(source.environmentId, threadId),
    );
    const wasArchived = request.action === "unarchive" || archived === true;
    if (!summary) {
      if (!wasArchived) stale = true;
      continue;
    }
    if (
      summary.session?.orchestrationStatus === "starting" ||
      summary.pendingPeerMessage === true ||
      (summary.goalStatus != null && summary.goalStatus !== "complete") ||
      summary.goalEndedByLimit === true ||
      isAutoArchiveProtectedThread({ ...summary, pinnedAt: null })
    ) {
      return null;
    }
    if (
      wasArchived ||
      summary.projectId !== projectId ||
      summary.pinnedAt !== null ||
      project.leadThreadId === threadId ||
      summary.title !== title ||
      (threadId !== request.targetThreadId &&
        (summary.parentThreadId !== request.targetThreadId || !summary.attachedToParent))
    ) {
      stale = true;
    }
  }
  return stale ? "dismiss" : "review";
}

function formatArchivedDate(iso: string | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

function localBlockerReason(
  action: Request["action"],
  busyTarget: ClosingThreadTarget | null,
  draftTarget: ClosingThreadTarget | null,
): string | null {
  if (action === "unarchive") return null;
  const gerund = action === "delete" ? "deleting" : "archiving";
  if (busyTarget) {
    return busyTarget.isCurrent
      ? `Finish or close running terminals before ${gerund} this thread.`
      : `Finish or close running terminals in “${busyTarget.title}” before ${gerund}.`;
  }
  if (draftTarget) {
    return draftTarget.isCurrent
      ? `Send or clear your draft before ${gerund} this thread.`
      : `Send or clear the unsent draft in “${draftTarget.title}” before ${gerund}.`;
  }
  return null;
}

/** Keep the card visible and explain local blockers rather than hiding it silently. */
export function ThreadActionRequestCard(props: ThreadActionReviewProps) {
  const { source, projectId, request } = props;
  const closingTargets = closingThreadsForAction(source, request);
  const findDraftBlocker = (state: ReturnType<typeof useComposerDraftStore.getState>) =>
    closingTargets.find((target) =>
      composerDraftHasUserContent(state.getComposerDraft(target.ref)),
    ) ?? null;
  const findBusyBlocker = (state: ReturnType<typeof useTerminalStateStore.getState>) => {
    if (closingTargets.length === 0) return null;
    const busyKeys = new Set(
      selectBusyTerminals(state, source.environmentId).map((term) => term.threadKey),
    );
    return closingTargets.find((target) => busyKeys.has(scopedThreadKey(target.ref))) ?? null;
  };
  const mode = useStore((state) => threadActionReviewMode(props, state));
  const targetBranch = useStore(
    (state) =>
      selectSidebarThreadSummaryByRef(
        state,
        scopeThreadRef(source.environmentId, request.targetThreadId),
      )?.branch ?? null,
  );
  const ambiguousTitle = useStore((state) => {
    if (request.targetAmbiguous === true) return true;
    if (request.action === "unarchive" || request.targetArchivedAt !== undefined) return false;
    const projectRef = scopeProjectRef(source.environmentId, projectId);
    const normalized = request.targetTitle.trim().toLowerCase();
    let matches = 0;
    for (const id of selectThreadIdsByProjectRef(state, projectRef)) {
      const summary = selectSidebarThreadSummaryByRef(
        state,
        scopeThreadRef(source.environmentId, id),
      );
      if (
        summary &&
        summary.title.trim().toLowerCase() === normalized &&
        (summary.branch ?? null) === targetBranch
      ) {
        matches += 1;
        if (matches > 1) return true;
      }
    }
    return false;
  });
  const busyBlockerKey = useTerminalStateStore((state) => {
    const found = findBusyBlocker(state);
    return found ? scopedThreadKey(found.ref) : null;
  });
  const draftBlockerKey = useComposerDraftStore((state) => {
    const found = findDraftBlocker(state);
    return found ? scopedThreadKey(found.ref) : null;
  });
  if (!mode) return null;

  const busyTarget =
    busyBlockerKey !== null
      ? (closingTargets.find((target) => scopedThreadKey(target.ref) === busyBlockerKey) ?? null)
      : null;
  const draftTarget =
    draftBlockerKey !== null
      ? (closingTargets.find((target) => scopedThreadKey(target.ref) === draftBlockerKey) ?? null)
      : null;
  const blockedReason =
    mode === "review" ? localBlockerReason(request.action, busyTarget, draftTarget) : null;

  // A stale request must lose any open confirmation, even if the target later returns.
  return (
    <Review
      key={mode}
      {...props}
      dismissOnly={mode === "dismiss"}
      targetBranch={targetBranch}
      ambiguousTitle={ambiguousTitle}
      blockedReason={blockedReason}
      stillCurrent={(action) =>
        threadActionReviewMode(props, useStore.getState()) === mode &&
        (action === "dismiss" ||
          (findDraftBlocker(useComposerDraftStore.getState()) === null &&
            findBusyBlocker(useTerminalStateStore.getState()) === null))
      }
    />
  );
}

function ChildList({ label, threads }: { label: string; threads: Request["children"] }) {
  if (!threads.length) return null;
  return (
    <details className="mt-1">
      <summary className="cursor-pointer select-none text-muted-foreground">
        {label} {threads.length} child {threads.length === 1 ? "thread" : "threads"}
      </summary>
      <ul className="space-y-1 py-1">
        {threads.map((child) => (
          <li key={child.threadId}>
            <bdi>{child.title}</bdi>
            {child.archived && " (archived)"}
          </li>
        ))}
      </ul>
    </details>
  );
}

/** Show the target thread, readable context, and affected children in a scrollable preview. */
function Scope({
  request,
  computerLabel,
  targetBranch,
  ambiguousTitle,
}: Pick<ThreadActionReviewProps, "request" | "computerLabel"> & {
  targetBranch: string | null;
  ambiguousTitle: boolean;
}) {
  const isArchived = request.action === "unarchive" || request.targetArchivedAt !== undefined;
  const archivedDate = formatArchivedDate(request.targetArchivedAt);
  return (
    <div className="min-w-0 text-sm [overflow-wrap:anywhere]">
      <p className="font-medium">
        <bdi>{request.targetTitle}</bdi>
        {isArchived && " (archived)"}
      </p>
      <p className="text-xs text-muted-foreground">
        <bdi>{request.projectTitle}</bdi> · <bdi>{computerLabel}</bdi>
        {targetBranch ? (
          <>
            {" · "}
            <bdi className="font-mono">{targetBranch}</bdi>
          </>
        ) : archivedDate ? (
          <> · Archived {archivedDate}</>
        ) : null}
        {ambiguousTitle ? (
          <>
            {" · "}
            <bdi className="font-mono">#{request.targetThreadId.slice(0, 8)}</bdi>
          </>
        ) : null}
      </p>
      {request.action === "archive" ? (
        <>
          <ChildList label="Also archive" threads={request.children.filter((c) => !c.archived)} />
          <ChildList
            label="Keep archived and separate"
            threads={request.children.filter((c) => c.archived)}
          />
        </>
      ) : (
        <ChildList
          label={request.action === "delete" ? "Keep and separate" : "Also restore"}
          threads={request.children}
        />
      )}
    </div>
  );
}

/** One answer at a time. A rejected request leaves the user in the current thread. */
function Review({
  source,
  computerLabel,
  projectId,
  request,
  dismissOnly,
  targetBranch,
  ambiguousTitle,
  blockedReason,
  stillCurrent,
}: ThreadActionReviewProps & {
  dismissOnly: boolean;
  targetBranch: string | null;
  ambiguousTitle: boolean;
  blockedReason: string | null;
  stillCurrent: (action: Request["action"] | "dismiss") => boolean;
}) {
  const router = useRouter();
  const { handleNewThread } = useNewThreadHandler();
  const confirmArchive = useSettings((settings) => settings.confirmThreadArchive);
  const [confirming, setConfirming] = useState(false);
  const [wasBlocked, setWasBlocked] = useState(blockedReason !== null);
  if (wasBlocked !== (blockedReason !== null)) {
    setWasBlocked(blockedReason !== null);
    if (blockedReason !== null) {
      setConfirming(false);
    }
  }
  const [submitted, setSubmitted] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [answered, setAnswered] = useState(false);
  const inFlight = useRef(false);
  const archive = request.action === "archive";
  const deleting = request.action === "delete";
  const self = source.threadId === request.targetThreadId;
  const verb = deleting ? "Delete" : archive ? "Archive" : "Restore";
  const effect = deleting
    ? "This removes the thread and its history. Any open terminals close. Worktrees are kept. This cannot be undone."
    : archive
      ? request.children.some((child) => !child.archived)
        ? "Archiving stops these threads and closes their terminals."
        : "Archiving stops the thread and closes its terminals."
      : "Restoring brings back the history. Closed terminals stay closed.";

  const onSource = () => {
    const route = resolveThreadRouteRef(router.state.matches.at(-1)?.params ?? {});
    return route?.threadId === source.threadId && route.environmentId === source.environmentId;
  };

  async function respond(action: Request["action"] | "dismiss") {
    if (inFlight.current || !onSource() || !stillCurrent(action)) return;
    if (dismissOnly && action !== "dismiss") return;
    if (action === "delete" && !confirming) return;
    setConfirming(false);
    setFailed(null);
    const api = readEnvironmentApi(source.environmentId);
    if (!api) {
      setFailed("Reconnect this computer to review the request.");
      return;
    }
    inFlight.current = true;
    setSubmitted(true);
    try {
      await api.orchestration.dispatchCommand({
        type: "thread.action.respond",
        commandId: newCommandId(),
        activityId: request.activityId,
        threadId: request.targetThreadId,
        sourceThreadId: source.threadId,
        action,
      });
    } catch (cause) {
      // A lost reply doesn't establish whether the server applied the action.
      // Only a typed refusal is safe to describe as the reason it didn't happen.
      setFailed(
        isDispatchError(cause)
          ? cause.message
          : action === "dismiss"
            ? "Couldn't dismiss this request. Try again when connected."
            : "Couldn't confirm this change. Check the thread and try again.",
      );
      setSubmitted(false);
      inFlight.current = false;
      return;
    }
    setAnswered(true);
    if (action === "dismiss") return;
    refreshArchivedThreadsForEnvironment(source.environmentId);
    if (self && (action === "archive" || action === "delete") && onSource()) {
      const projectRef = scopeProjectRef(source.environmentId, projectId);
      try {
        if (action === "delete") {
          useDraftScreenNoticeStore.getState().show({
            text: `“${request.targetTitle}” was deleted.`,
            target: { kind: "project", projectKey: scopedProjectKey(projectRef) },
          });
          await handleNewThread(projectRef, { replace: true, focusComposer: false });
        } else {
          await handleNewThread(projectRef);
        }
      } catch {
        toastManager.add(
          failureNotice({
            title: "Couldn't open a new thread",
            reason: `The thread was ${deleting ? "deleted" : "archived"}. Choose another thread in the sidebar.`,
          }),
        );
      }
    }
  }

  if (answered) return null;
  const error = failed && (
    <p role="alert" className="text-xs text-destructive-foreground [overflow-wrap:anywhere]">
      {failed}
    </p>
  );
  if (dismissOnly) {
    return (
      <div className="surface-group mb-2 flex min-w-0 flex-col gap-2 px-3 py-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">This request is out of date.</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={submitted}
            onClick={() => void respond("dismiss")}
          >
            Dismiss request
          </Button>
        </div>
        {error}
      </div>
    );
  }
  const dialogOpen = confirming && blockedReason === null;
  return (
    <div
      data-testid="thread-action-request"
      className="surface-group mb-2 flex min-w-0 flex-col gap-2 p-3"
    >
      <div className="max-h-36 overflow-y-auto">
        <Scope
          request={request}
          computerLabel={computerLabel}
          targetBranch={targetBranch}
          ambiguousTitle={ambiguousTitle}
        />
        <p className="mt-1 text-xs text-muted-foreground">{effect}</p>
      </div>
      {blockedReason ? (
        <p className="text-xs text-warning-foreground [overflow-wrap:anywhere]">{blockedReason}</p>
      ) : null}
      {error}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant={deleting ? "destructive-outline" : "outline"}
          disabled={submitted || blockedReason !== null}
          onClick={() => {
            if (blockedReason !== null) return;
            if (deleting || (archive && confirmArchive)) {
              setConfirming(true);
            } else {
              void respond(request.action);
            }
          }}
        >
          {deleting ? <Trash2Icon /> : archive ? <ArchiveIcon /> : <ArchiveRestoreIcon />}
          {self ? `${verb} this thread` : `${verb} thread`}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={submitted}
          onClick={() => void respond("dismiss")}
        >
          Not now
        </Button>
      </div>
      <AlertDialog open={dialogOpen} onOpenChange={setConfirming}>
        <AlertDialogPopup className="max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {self ? `${verb} this thread?` : `${verb} another thread?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              <span className="sr-only">
                <bdi>{request.targetTitle}</bdi> in <bdi>{request.projectTitle}</bdi> on{" "}
                <bdi>{computerLabel}</bdi>.{" "}
              </span>
              {effect}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="max-h-52 overflow-y-auto px-6 pb-4">
            <Scope
              request={request}
              computerLabel={computerLabel}
              targetBranch={targetBranch}
              ambiguousTitle={ambiguousTitle}
            />
          </div>
          <AlertDialogFooter>
            <AlertDialogClose
              render={<Button variant="outline" data-alert-dialog-primary-action="true" />}
            >
              Cancel
            </AlertDialogClose>
            <Button
              type="button"
              variant={deleting ? "destructive" : "default"}
              disabled={submitted || blockedReason !== null}
              onClick={(event) => {
                // Never count the second press of a double-click as confirmation.
                if (dialogOpen && event.detail <= 1) void respond(request.action);
              }}
            >
              {deleting ? "Delete permanently" : "Confirm archive"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}
