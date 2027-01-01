/** Review a single scheduled-task proposal on the computer that owns the thread. */
import {
  ScheduledTaskError,
  type ScheduledTaskRequest,
  type ScopedThreadRef,
} from "@threadlines/contracts";
import * as Schema from "effect/Schema";
import { ArrowDownIcon } from "lucide-react";
import { memo, type ReactNode, useEffect, useRef, useState } from "react";

import { readEnvironmentConnection } from "~/environments/runtime";
import { useIsMobile, useMediaQuery } from "~/hooks/useMediaQuery";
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
import { ScrollArea } from "../ui/scroll-area";
import { failureNotice, toastManager } from "../ui/toast";
import { addComputerNotConnectedNotice } from "../computerConnectionNotices";
import "./ComposerScheduleRequestPanel.css";

const isTaskError = Schema.is(ScheduledTaskError);

function runRecords(count: number) {
  return `${count.toLocaleString()} run ${count === 1 ? "record" : "records"}`;
}

/** Include the viewer's time zone, which can differ from the task's schedule. */
function taskTime(iso: string) {
  return (
    <time dateTime={iso}>
      {new Date(iso).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
        second: "2-digit",
        timeZoneName: "short",
      })}
    </time>
  );
}

// Reserve a narrow gutter so the cue never covers the last characters of a name.
const cueSize = 20;

/** Only overflowing details enter the Tab order. The arrow and thumb share one gutter. */
function TaskDetails({
  children,
  maxHeight,
  showScrollbar = false,
}: {
  children: ReactNode;
  maxHeight?: string;
  showScrollbar?: boolean;
}) {
  return (
    <ScrollArea
      className="schedule-task-details focus-ring-within"
      role="region"
      aria-label="Task details"
      style={{ maxHeight }}
      observeContentResize
      hideScrollbars={!showScrollbar}
      render={(props, { overflowYEnd }) => (
        <div {...props}>
          {props.children}
          {!showScrollbar && overflowYEnd && (
            <ArrowDownIcon
              aria-hidden="true"
              data-testid="more-task-details"
              size={cueSize}
              className="pointer-events-none absolute right-0 bottom-0 text-muted-foreground"
            />
          )}
        </div>
      )}
    >
      {children}
    </ScrollArea>
  );
}

/** The name and saved revision belong to the same confirmation request. */
interface DeletionReviewProps {
  name: string;
  task: NonNullable<ScheduledTaskRequest["deletion"]>;
}

/** Show the scheduler's snapshot. Even instructions that look like markup are plain text. */
function DeletionReview({ name, task }: DeletionReviewProps) {
  const mobile = useIsMobile();
  return (
    // Leave room for the composer and both touch targets when a narrow screen also runs short.
    <TaskDetails maxHeight="clamp(1.25rem, 100dvh - 9rem, 40dvh)" showScrollbar={!mobile}>
      <div className="space-y-2 text-sm wrap-anywhere" style={{ paddingRight: cueSize }}>
        <div>
          <div className="mb-1 flex flex-wrap items-baseline gap-x-2">
            <h3
              className="schedule-task-name font-semibold"
              data-testid="schedule-request-panel-heading"
            >
              <bdi>{name}</bdi>
            </h3>
            <span className="text-xs text-muted-foreground">
              Paused task <span className="font-mono">#{task.id.slice(0, 8)}</span>
            </span>
          </div>
          <p>
            Permanently delete this task, its instructions, schedule and {runRecords(task.runCount)}
            ?
          </p>
          <p className="text-muted-foreground">Your threads and project files will stay.</p>
        </div>
        <dl className="schedule-task-facts grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
          <dt>Project</dt>
          <dd>
            <bdi>{task.projectName}</bdi>
          </dd>
          <dt>Computer</dt>
          <dd>
            <bdi>{task.computerName}</bdi>
          </dd>
          <dt>Schedule</dt>
          <dd>
            <bdi>{task.schedule}</bdi>
          </dd>
          {/* The scheduler also records skipped slots. */}
          <dt>Last run record</dt>
          <dd>{task.lastRunAt === null ? "None" : taskTime(task.lastRunAt)}</dd>
        </dl>
        <details>
          <summary className="schedule-task-instructions cursor-pointer py-1 text-sm select-none hover:text-primary-readable">
            Task instructions
          </summary>
          <p className="whitespace-pre-wrap text-muted-foreground" dir="auto">
            {task.prompt}
          </p>
        </details>
      </div>
    </TaskDetails>
  );
}

/** Keep the warning and first line of the name in view even in a short, zoomed window. */
function DeletionConfirmation({ name, task }: DeletionReviewProps) {
  const compact = useMediaQuery("(width < 40rem)");
  return (
    <TaskDetails>
      <AlertDialogHeader
        className="wrap-anywhere"
        style={{
          paddingBlock: "clamp(0.5rem, 100dvh - 10rem, 1.5rem)",
          paddingInline: `clamp(${cueSize}px, 5vw, 1.5rem)`,
        }}
      >
        <AlertDialogTitle className="schedule-task-title">
          {compact ? "Delete forever?" : "Delete task permanently?"}{" "}
          <span
            className="schedule-task-target block text-base font-medium leading-tight"
            style={{ marginTop: "clamp(0px, 100dvh - 10rem, 0.5rem)" }}
          >
            “<bdi>{name}</bdi>”{" "}
            <span className="ml-1 font-mono text-xs font-normal text-muted-foreground">
              #{task.id.slice(0, 8)}
            </span>
          </span>
        </AlertDialogTitle>
        <AlertDialogDescription>
          You’ll lose the instructions, schedule and {runRecords(task.runCount)}.{" "}
          <span>Your threads and project files will stay.</span>
        </AlertDialogDescription>
      </AlertDialogHeader>
    </TaskDetails>
  );
}

/** ChatComposer keys the panel by request. A deletion always requires a fresh explicit answer. */
export const ComposerScheduleRequestPanel = memo(function ComposerScheduleRequestPanel(props: {
  threadRef: ScopedThreadRef;
  request: ScheduledTaskRequest;
}) {
  const { request } = props;
  const [answer, setAnswer] = useState<"allow" | "decline" | "blocked" | null>(null);
  const responding = answer === "allow" || answer === "decline";
  const deleting = request.action === "delete";
  const task = deleting && request.deletion?.id === request.taskId ? request.deletion : undefined;
  const deadline = task && Date.parse(task.expiresAt);
  const [expired, setExpired] = useState(() => deadline !== undefined && deadline <= Date.now());
  const [confirming, setConfirming] = useState(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const inFlight = useRef(false);
  // A withdrawn review must stay closed even if a later snapshot restores it.
  const canDelete = task !== undefined && !expired && answer === null;
  if (confirming && !canDelete) setConfirming(false);

  // A disconnected client may keep the card after its server stops accepting it.
  useEffect(() => {
    if (deadline === undefined || expired) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [deadline, expired]);

  // A background tab can receive either click before its expiry timer runs.
  const checkDeadline = () => {
    if (!canDelete || deadline === undefined) return false;
    if (deadline > Date.now()) return true;
    setExpired(true);
    return false;
  };

  const respond = async (allow: boolean) => {
    if (inFlight.current || responding || (allow && answer === "blocked")) return;
    if (allow && deleting) {
      if (!confirming || !checkDeadline()) return;
      setConfirming(false);
    }
    const connection = readEnvironmentConnection(props.threadRef.environmentId);
    if (!connection) {
      addComputerNotConnectedNotice({
        environmentId: props.threadRef.environmentId,
        fallbackLabel: "This computer",
      });
      return;
    }
    inFlight.current = true;
    setAnswer(allow ? "allow" : "decline");
    try {
      await connection.client.scheduledTasks.respondRequest({
        requestId: request.requestId,
        allow,
        ...(allow && task ? { deleteTaskId: task.id } : {}),
      });
      // Keep a single-use card locked until the next snapshot removes it.
      if (!deleting) setAnswer(null);
    } catch (error) {
      // A failed dismissal restores the previous choices, including any earlier deletion lock.
      setAnswer(deleting && allow ? "blocked" : answer);
      if (deleting && allow) {
        // The card can disappear before the response, so the explanation must outlive it.
        toastManager.add(
          failureNotice({
            title: "Couldn't confirm the deletion",
            reason: isTaskError(error)
              ? error.detail
              : "The task may have been deleted. Check Scheduled on that computer before asking again.",
          }),
        );
        return;
      }
      toastManager.add(
        failureNotice({
          title: allow ? "Couldn't make the change" : "Couldn't answer the agent",
          error,
        }),
      );
    } finally {
      inFlight.current = false;
    }
  };

  if (deleting) {
    return (
      <div
        role="group"
        aria-label={`Request to delete “${request.name}”`}
        className="@container px-2 sm:px-5"
        style={{ paddingBlock: "clamp(0px, 100dvh - 9.5rem, min(0.875rem, 4dvh))" }}
        data-testid="schedule-request-panel"
      >
        {task ? (
          <DeletionReview name={request.name} task={task} />
        ) : (
          <p className="text-sm wrap-anywhere" role="status">
            The request to delete “<bdi>{request.name}</bdi>” is out of date. Ask again to review
            the task.
          </p>
        )}
        {/* Leave the far half free of the opener even when both labels need two lines. */}
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <div className="grid min-w-0 grid-cols-2 gap-2">
            <Button
              className="schedule-task-card-action"
              size="sm"
              variant="destructive-outline"
              aria-haspopup="dialog"
              disabled={!canDelete}
              onClick={(event) => {
                // A click aimed at a replaced card can only open the new review.
                if (event.detail <= 1 && checkDeadline()) setConfirming(true);
              }}
            >
              {answer === "allow" ? "Deleting…" : "Delete task"}
            </Button>
            <Button
              className="schedule-task-card-action"
              size="sm"
              variant="ghost"
              disabled={responding}
              onClick={() => void respond(false)}
            >
              Not now
            </Button>
          </div>
          {task && (
            <p className="ms-auto text-xs text-muted-foreground" role="status">
              {answer === "blocked" ? (
                "Check Scheduled before asking again."
              ) : expired ? (
                "Request expired. Ask again to delete this task."
              ) : (
                <>Expires {taskTime(task.expiresAt)}</>
              )}
            </p>
          )}
        </div>
        {task && (
          <AlertDialog open={confirming && canDelete} onOpenChange={setConfirming}>
            {/* On short screens let the review use the viewport's 3rem sheet gutter or
                both 1rem dialog gutters. Keep the keyboard insets and Cancel in reach. */}
            <AlertDialogPopup
              className="schedule-task-confirmation max-w-md"
              initialFocus={cancelRef}
            >
              <DeletionConfirmation name={request.name} task={task} />
              {/* Keep confirmation on the opposite side. Never wrap it under the opener. */}
              <AlertDialogFooter
                className="@container flex-row justify-end"
                style={{ paddingBlock: "clamp(0.5rem, 100dvh - 10rem, 1rem)" }}
              >
                <AlertDialogClose
                  ref={cancelRef}
                  render={<Button variant="outline" className="schedule-task-dialog-action" />}
                >
                  Cancel
                </AlertDialogClose>
                <Button
                  className="schedule-task-dialog-action"
                  variant="destructive"
                  disabled={!confirming || !canDelete}
                  onClick={(event) => {
                    // A second press can move focus here. Keep Enter on Cancel.
                    if (event.detail > 1) {
                      cancelRef.current?.focus({ preventScroll: true });
                      return;
                    }
                    void respond(true);
                  }}
                >
                  <span>
                    Delete<span className="schedule-task-action-suffix"> permanently</span>
                  </span>
                </Button>
              </AlertDialogFooter>
            </AlertDialogPopup>
          </AlertDialog>
        )}
      </div>
    );
  }

  return (
    <div className="px-4 py-3.5 sm:px-5 sm:py-4" data-testid="schedule-request-panel">
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm tracking-[0.2em] uppercase">Agent request</span>
          <span className="text-sm font-medium" data-testid="schedule-request-panel-heading">
            {request.action === "create"
              ? `The agent wants to schedule "${request.name}"`
              : `The agent wants to change "${request.name}"`}
          </span>
        </div>
        <ul className="space-y-1">
          {request.details.map((detail) => (
            <li
              key={detail}
              className="min-w-0 text-sm break-words text-muted-foreground"
              data-testid="schedule-request-panel-detail"
            >
              {detail}
            </li>
          ))}
        </ul>
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <Button size="sm" variant="ghost" disabled={responding} onClick={() => void respond(false)}>
          Not now
        </Button>
        <Button
          size="sm"
          variant="default"
          disabled={responding}
          onClick={() => void respond(true)}
        >
          Allow
        </Button>
      </div>
    </div>
  );
});
