/** A session action is an explicit app command, independent of the message draft. */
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
interface ReviewProps {
  readonly source: ScopedThreadRef;
  readonly computerLabel: string;
  readonly projectId: ProjectId;
  readonly request: Request;
}

/** Check the sidebar even for affected threads whose transcripts have not loaded here. */
function reviewMode(
  { source, projectId, request }: ReviewProps,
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
    (thread.goal != null && thread.goal.status !== "complete") ||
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

  // Archived sessions are absent from the open list. If one reappears, the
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

/** User content and pending commands are device-local. Never discard them on approval. */
export function ThreadActionRequestCard(props: ReviewProps) {
  const { source, request } = props;
  const affected = [
    source,
    ...[request.targetThreadId, ...request.children.map((c) => c.threadId)]
      .filter((id) => id !== source.threadId)
      .map((id) => scopeThreadRef(source.environmentId, id)),
  ];
  const hasDraft = (state: ReturnType<typeof useComposerDraftStore.getState>) =>
    affected.some((ref) => composerDraftHasUserContent(state.getComposerDraft(ref)));
  const busy = (state: ReturnType<typeof useTerminalStateStore.getState>) =>
    selectBusyTerminals(state, source.environmentId).some((term) =>
      affected.some((ref) => scopedThreadKey(ref) === term.threadKey),
    );
  const mode = useStore((state) => reviewMode(props, state));
  const draft = useComposerDraftStore(hasDraft);
  const running = useTerminalStateStore(busy);
  if (!mode || draft || running) return null;

  // A stale request must lose any open confirmation, even if the target later returns.
  return (
    <Review
      key={mode}
      {...props}
      dismissOnly={mode === "dismiss"}
      stillCurrent={() =>
        reviewMode(props, useStore.getState()) === mode &&
        !hasDraft(useComposerDraftStore.getState()) &&
        !busy(useTerminalStateStore.getState())
      }
    />
  );
}

function ChildList({ label, sessions }: { label: string; sessions: Request["children"] }) {
  if (!sessions.length) return null;
  return (
    <details className="mt-1">
      <summary className="cursor-pointer select-none text-muted-foreground">
        {label} {sessions.length} child {sessions.length === 1 ? "session" : "sessions"}
      </summary>
      <ul className="space-y-1 py-1">
        {sessions.map((child) => (
          <li key={child.threadId}>
            <bdi>{child.title}</bdi>
            {child.archived && " (archived)"} ·{" "}
            <bdi className="font-mono text-xs text-muted-foreground">{child.threadId}</bdi>
          </li>
        ))}
      </ul>
    </details>
  );
}

/** Show the exact target and the complete set of children in a scrollable preview. */
function Scope({ request, computerLabel }: Pick<ReviewProps, "request" | "computerLabel">) {
  return (
    <div className="min-w-0 text-sm [overflow-wrap:anywhere]">
      <p className="font-medium">
        <bdi>{request.targetTitle}</bdi>
        {request.targetArchivedAt !== undefined && " (archived)"}
      </p>
      <p className="text-xs text-muted-foreground">
        <bdi>{request.projectTitle}</bdi> · <bdi>{computerLabel}</bdi>
        <bdi className="block font-mono">{request.targetThreadId}</bdi>
      </p>
      {request.action === "archive" ? (
        <>
          <ChildList label="Also archive" sessions={request.children.filter((c) => !c.archived)} />
          <ChildList
            label="Keep archived and separate"
            sessions={request.children.filter((c) => c.archived)}
          />
        </>
      ) : (
        <ChildList
          label={request.action === "delete" ? "Keep and separate" : "Also restore"}
          sessions={request.children}
        />
      )}
    </div>
  );
}

/** One answer at a time. A rejected request leaves the user in the current chat. */
function Review({
  source,
  computerLabel,
  projectId,
  request,
  dismissOnly,
  stillCurrent,
}: ReviewProps & { dismissOnly: boolean; stillCurrent: () => boolean }) {
  const router = useRouter();
  const { handleNewThread } = useNewThreadHandler();
  const confirmArchive = useSettings((settings) => settings.confirmThreadArchive);
  const [confirming, setConfirming] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [answered, setAnswered] = useState(false);
  const inFlight = useRef(false);
  const archive = request.action === "archive";
  const deleting = request.action === "delete";
  const self = source.threadId === request.targetThreadId;
  const verb = deleting ? "Delete" : archive ? "Archive" : "Restore";
  const effect = deleting
    ? "This removes the session and its history. Any open terminals close. Worktrees are kept. This cannot be undone."
    : archive
      ? request.children.some((child) => !child.archived)
        ? "Archiving stops these sessions and closes their terminals."
        : "Archiving stops the session and closes its terminals."
      : "Restoring brings back the history. Closed terminals stay closed.";
  const onSource = () => {
    const route = resolveThreadRouteRef(router.state.matches.at(-1)?.params ?? {});
    return route?.threadId === source.threadId && route.environmentId === source.environmentId;
  };

  async function respond(action: Request["action"] | "dismiss") {
    if (inFlight.current || !onSource() || !stillCurrent()) return;
    if (dismissOnly && action !== "dismiss") return;
    if (action === "delete" && !confirming) return;
    setConfirming(false);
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
            : "Couldn't confirm this change. Check the session before requesting a new review.",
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
            title: "Couldn't open a new chat",
            reason: `The session was ${deleting ? "deleted" : "archived"}. Choose another chat in the sidebar.`,
          }),
        );
      }
    }
  }

  if (answered) return null;
  const error = failed && (
    <p role="alert" className="text-sm text-destructive-foreground [overflow-wrap:anywhere]">
      {failed}
    </p>
  );
  if (dismissOnly) {
    return (
      <div className="mb-2 min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted-foreground">
            This session request is out of date.
          </span>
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
  return (
    <div
      data-testid="session-action-request"
      className="surface-group mb-2 flex min-w-0 flex-col gap-2 p-3"
    >
      <div className="max-h-36 overflow-y-auto">
        <Scope request={request} computerLabel={computerLabel} />
        <p className="mt-1 text-xs text-muted-foreground">{effect}</p>
      </div>
      {error}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant={deleting ? "destructive-outline" : "outline"}
          disabled={submitted || failed !== null}
          onClick={() =>
            deleting || (archive && confirmArchive)
              ? setConfirming(true)
              : void respond(request.action)
          }
        >
          {deleting ? <Trash2Icon /> : archive ? <ArchiveIcon /> : <ArchiveRestoreIcon />}
          {self ? `${verb} this session` : `${verb} session`}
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
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogPopup className="max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {self ? `${verb} this session?` : `${verb} another session?`}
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
            <Scope request={request} computerLabel={computerLabel} />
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
              disabled={submitted}
              onClick={(event) => {
                // Never count the second press of a double-click as confirmation.
                if (confirming && event.detail <= 1) void respond(request.action);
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
