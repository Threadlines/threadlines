import { scopeProjectRef } from "@threadlines/client-runtime";
import type { CiJob, CiRun, CiRunAction, CiStatus } from "@threadlines/contracts";
import { sourceControlHostLabel } from "@threadlines/shared/sourceControl";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLinkIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import {
  ciErrorReason,
  ciErrorText,
  ciJobLogQueryOptions,
  ciQueryKeys,
  ciRunActionMutationOptions,
  ciRunQueryOptions,
  isCiSignInError,
  type CiRunAnswer,
} from "../../lib/ciReactQuery";
import { openExternalUrl } from "../../lib/externalLinks";
import { cn } from "../../lib/utils";
import { handoffPastes } from "../pull-requests/pullRequestHandoffs.logic";
import {
  BackToListButton,
  CloseDetailButton,
  MetaSeparator,
  TEXT_BUTTON_CLASS,
} from "../pull-requests/pullRequestPresentation";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader } from "../ui/empty";
import { Skeleton } from "../ui/skeleton";
import { CiJobs } from "./CiJobs";
import { CiSignIn } from "./CiSignIn";
import {
  CI_STATUS_WORDS,
  ciDetailStatusText,
  ciFailedStep,
  ciRunPlace,
  hasCiJobLog,
  isCiFailed,
  isCiLive,
  type CiRepositoryEntry,
} from "./ci.logic";
import { ciRunLabel, type CiChange } from "./ciChanges.logic";
import { buildCiFailureHandoff, ciRunUrl } from "./ciHandoff.logic";
import { CiElapsed, CiJobBar, CiStatusGlyph } from "./ciPresentation";

/** The frame around whatever stands beside the list: the way out, then a scrolling column. */
export function CiPanelFrame({
  name,
  actions,
  onClose,
  children,
}: {
  /** What the row above says on a wide window, where there is no way back to name. */
  readonly name: string;
  readonly actions?: ReactNode;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col" data-testid="ci-detail">
      <div className="flex min-h-11 shrink-0 items-center gap-2 px-4 pt-2">
        <span className="-ml-2 lg:hidden">
          <BackToListButton label="Back to CI" onClick={onClose} />
        </span>
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{name}</span>
        {actions}
        <CloseDetailButton label="Close" onClick={onClose} />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-10">
        <div className="max-w-3xl">{children}</div>
      </div>
    </div>
  );
}

function OpenOnHostButton({ name, url }: { readonly name: string; readonly url: string }) {
  return (
    <Button variant="ghost" size="sm" onClick={() => openExternalUrl(url)}>
      <ExternalLinkIcon />
      {name}
    </Button>
  );
}

export function CiRunPanel({
  repository,
  repositoryName,
  runId,
  justStarted,
  autoFocusTitle,
  change,
  isChangePending,
  onSelectRun,
  onClose,
}: {
  readonly repository: CiRepositoryEntry;
  readonly repositoryName: string;
  readonly runId: string;
  /** Started from this page a moment ago, so the host may not list it yet. */
  readonly justStarted: boolean;
  /** Opened by a press, so the cursor follows it here. */
  readonly autoFocusTitle: boolean;
  /** What the run belongs to, when the list has it: its other runs are a press away. */
  readonly change: CiChange | null;
  /** The list that may have it is still being read. */
  readonly isChangePending: boolean;
  readonly onSelectRun: (runId: string) => void;
  readonly onClose: () => void;
}) {
  const [request, setRequest] = useState<CiActionRequest | null>(null);
  const answer = useQuery(
    ciRunQueryOptions({
      repositoryKey: repository.key,
      sources: repository.sources,
      runId,
      justStarted,
      awaitsChange: request !== null,
    }),
  );
  return (
    <CiPanelFrame
      name={repositoryName}
      actions={
        <OpenOnHostButton
          name={sourceControlHostLabel(repository.provider, repository.host)}
          url={answer.data?.run.url ?? ciRunUrl(repository, runId, null)}
        />
      }
      onClose={onClose}
    >
      {change && change.runs.length + change.earlier.length > 1 ? (
        <CiRunSwitcher
          change={change}
          runId={runId}
          // The open run is read more often than the list.
          status={answer.data?.run.status ?? null}
          onSelect={onSelectRun}
        />
      ) : isChangePending && answer.data && isPartOfChange(answer.data.run) ? (
        // Keeps the place of the other runs above the title.
        <div className="mb-3 flex h-6 items-center gap-3 pointer-coarse:h-7">
          <Skeleton className="h-2.5 w-14 rounded-full" />
          <Skeleton className="h-2.5 w-20 rounded-full" />
        </div>
      ) : null}
      {answer.data ? (
        <CiRunBody
          repository={repository}
          answer={answer.data}
          refreshError={answer.error}
          request={request}
          onRequestChange={setRequest}
          onRetry={() => void answer.refetch()}
          autoFocusTitle={autoFocusTitle}
        />
      ) : answer.isError ? (
        isCiSignInError(answer.error) ? (
          <CiSignIn error={answer.error} provider={repository.provider} />
        ) : (
          <Empty>
            <EmptyHeader>
              <EmptyDescription>{ciErrorText(answer.error)}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button variant="outline" size="sm" onClick={() => void answer.refetch()}>
                Try again
              </Button>
            </EmptyContent>
          </Empty>
        )
      ) : (
        <CiRunSkeleton label={justStarted ? "Starting run" : "Loading run"} />
      )}
    </CiPanelFrame>
  );
}

/** Whether a run usually has others beside it, as a pull request's checks do. */
const isPartOfChange = ({ kind }: CiRun) => kind === "pull-request" || kind === "merge-queue";

/** The runs of one change side by side, and the ones newer runs replaced on request. */
function CiRunSwitcher({
  change,
  runId,
  status,
  onSelect,
}: {
  readonly change: CiChange;
  readonly runId: string;
  readonly status: CiStatus | null;
  readonly onSelect: (runId: string) => void;
}) {
  const { runs, earlier } = change;
  const [opensEarlier, setOpensEarlier] = useState(false);
  // The run on screen is never folded away.
  const showsEarlier = opensEarlier || earlier.some((run) => run.id === runId);
  return (
    <nav aria-label="Runs of this change" className="mb-3 flex flex-wrap items-center gap-1 -ms-2">
      {(showsEarlier ? [...runs, ...earlier] : runs).map((run) => {
        const isOpen = run.id === runId;
        return (
          <button
            key={run.id}
            type="button"
            className={cn(
              "flex max-w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs transition-colors select-none focus-ring pointer-coarse:py-1.5",
              isOpen
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
            aria-current={isOpen ? "true" : undefined}
            aria-label={[
              ciRunLabel(run),
              ...(earlier.includes(run) ? [`commit ${run.commitSha.slice(0, 7)}`] : []),
              CI_STATUS_WORDS[isOpen && status ? status : run.status].toLowerCase(),
            ].join(", ")}
            onClick={() => {
              if (!isOpen) onSelect(run.id);
            }}
          >
            <CiStatusGlyph status={isOpen && status ? status : run.status} size="step" />
            <span className="truncate">{ciRunLabel(run)}</span>
            {earlier.includes(run) ? (
              <span className="shrink-0 font-mono text-muted-foreground">
                {run.commitSha.slice(0, 7)}
              </span>
            ) : null}
          </button>
        );
      })}
      {earlier.length > 0 && !showsEarlier ? (
        <button
          type="button"
          className="cursor-pointer rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors select-none hover:bg-muted hover:text-foreground focus-ring pointer-coarse:py-1.5"
          onClick={() => setOpensEarlier(true)}
        >
          {earlier.length === 1 ? "1 earlier run" : `${earlier.length} earlier runs`}
        </button>
      ) : null}
    </nav>
  );
}

/** Drawn where the title, its facts, the status and the jobs are about to be. */
export function CiRunSkeleton({ label }: { readonly label: string }) {
  return (
    <div role="status" aria-label={label}>
      <Skeleton className="mt-2 h-4 w-4/5 rounded-full" />
      <Skeleton className="mt-3 h-2.5 w-2/5 rounded-full" />
      <Skeleton className="mt-6 h-3 w-1/3 rounded-full" />
      <div className="mt-8 flex flex-col gap-6">
        <Skeleton className="h-3 w-3/5 rounded-full" />
        <Skeleton className="h-3 w-1/2 rounded-full" />
        <Skeleton className="h-3 w-2/3 rounded-full" />
      </div>
    </div>
  );
}

/** What was asked of the host, until the run shows it. */
interface CiActionRequest {
  readonly action: CiRunAction;
  /** The run as it was then. */
  readonly run: Pick<CiRun, "attempt" | "endedAt">;
}

/** After this long without a sign of it, the button may be pressed again. */
const ACTION_WAIT_MS = 90_000;

function isActionDone(request: CiActionRequest, run: CiRun): boolean {
  if (run.attempt > request.run.attempt) return true;
  if (request.action === "cancel") return !isCiLive(run.status);
  // It can be over again before anyone looks: then only its end has moved.
  return isCiLive(run.status) || run.endedAt !== request.run.endedAt;
}

function CiRunBody({
  repository,
  answer,
  refreshError,
  request,
  onRequestChange,
  onRetry,
  autoFocusTitle,
}: {
  readonly repository: CiRepositoryEntry;
  readonly answer: CiRunAnswer;
  readonly refreshError: unknown;
  readonly request: CiActionRequest | null;
  readonly onRequestChange: (request: CiActionRequest | null) => void;
  readonly onRetry: () => void;
  readonly autoFocusTitle: boolean;
}) {
  const { run, jobs, access, source } = answer;
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (autoFocusTitle) title.current?.focus();
  }, [autoFocusTitle]);

  const isDone = request !== null && isActionDone(request, run);
  const queryClient = useQueryClient();
  useEffect(() => {
    if (request === null) return;
    if (isDone) {
      onRequestChange(null);
      // The lists read themselves again, but not a workflow's further past.
      void queryClient.invalidateQueries({ queryKey: ciQueryKeys.histories(repository.key) });
      return;
    }
    const timer = setTimeout(() => onRequestChange(null), ACTION_WAIT_MS);
    return () => clearTimeout(timer);
  }, [isDone, onRequestChange, queryClient, repository.key, request]);

  return (
    <>
      <h2
        ref={title}
        tabIndex={-1}
        className="mt-1 rounded-sm text-base leading-snug font-semibold wrap-anywhere focus-ring"
      >
        {run.title}
      </h2>
      <p className="mt-1 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
        {[
          ...ciRunPlace(run),
          ...(run.attempt > 1 ? [`attempt ${run.attempt}`] : []),
          ...(run.actor ? [`started by ${run.actor.login}`] : []),
        ].map((fact, index) => (
          <span key={fact} className="flex min-w-0 items-center gap-1.5">
            {index > 0 ? <MetaSeparator /> : null}
            <span className="min-w-0 wrap-anywhere">{fact}</span>
          </span>
        ))}
      </p>
      <p className="mt-3 flex items-start gap-2 text-sm">
        {/* The words beside it say the status already. */}
        <span aria-hidden className="contents">
          <CiStatusGlyph status={run.status} />
        </span>
        <span className="min-w-0">
          <span role="status">{ciDetailStatusText(answer)}</span>
          {run.status === "running" ? (
            <span className="text-muted-foreground">
              {" · "}
              <span className="font-mono text-xs tabular-nums">
                <CiElapsed environmentId={source.environmentId} since={run.startedAt} />
              </span>
            </span>
          ) : null}
        </span>
      </p>
      {run.status === "running" && jobs.length > 0 ? (
        <div className="mt-2.5 max-w-md">
          <CiJobBar statuses={jobs.map((job) => job.status)} />
        </div>
      ) : null}
      <CiRunActions
        repository={repository}
        answer={answer}
        request={isDone ? null : request}
        onRequestChange={onRequestChange}
      />
      {refreshError ? (
        <p className="mt-3 text-xs text-muted-foreground">
          <span className="wrap-anywhere">Couldn't refresh: {ciErrorText(refreshError)}</span>{" "}
          <button
            type="button"
            className={`${TEXT_BUTTON_CLASS} underline underline-offset-2`}
            onClick={onRetry}
          >
            Try again
          </button>
        </p>
      ) : null}
      <h3 className="sr-only">Jobs</h3>
      <div className="mt-4">
        {/* Another attempt has other jobs, and what was open in the last one means nothing there. */}
        <CiJobs
          key={run.attempt}
          source={source}
          detail={{ access, run, jobs, readAt: answer.readAt }}
        />
      </div>
    </>
  );
}

function CiRunActions({
  repository,
  answer,
  request,
  onRequestChange,
}: {
  readonly repository: CiRepositoryEntry;
  readonly answer: CiRunAnswer;
  readonly request: CiActionRequest | null;
  readonly onRequestChange: (request: CiActionRequest | null) => void;
}) {
  const { run, jobs, access, source } = answer;
  const queryClient = useQueryClient();
  const { handleNewThread } = useNewThreadHandler();
  const action = useMutation(
    ciRunActionMutationOptions({ repositoryKey: repository.key, runId: run.id, queryClient }),
  );
  const [isPreparing, setIsPreparing] = useState(false);

  const live = isCiLive(run.status);
  const failed = isCiFailed(run.status);
  const failedJobs = jobs.filter((job) => isCiFailed(job.status));

  const allows = (wanted: CiRunAction) =>
    access.canWrite && (access.runActions?.includes(wanted) ?? true);

  const ask = (next: CiRunAction) => {
    if (request !== null || action.isPending) return;
    onRequestChange({ action: next, run });
    action.mutate({ source, action: next }, { onError: () => onRequestChange(null) });
  };
  const readFailedLog = async (job: CiJob | undefined) => {
    if (!job || (job.steps.length === 0 && !hasCiJobLog(job))) return null;
    try {
      return await queryClient.fetchQuery({
        ...ciJobLogQueryOptions({
          source,
          run,
          job,
          stepNumber: ciFailedStep(job)?.number ?? null,
        }),
        retry: false,
      });
    } catch {
      return null;
    }
  };
  // Opens as a draft with the log in it; the user reads it and presses send.
  const handOff = async () => {
    if (isPreparing) return;
    setIsPreparing(true);
    try {
      const prompt = buildCiFailureHandoff({
        provider: repository.provider,
        host: repository.host,
        repository: repository.repository,
        run,
        jobs,
        log: await readFailedLog(failedJobs[0]),
      });
      await handleNewThread(scopeProjectRef(source.environmentId, source.repository.projectId), {
        initialPrompt: prompt,
        initialPromptPastes: handoffPastes(prompt),
      });
    } finally {
      setIsPreparing(false);
    }
  };

  const buttons = [
    ...(failed
      ? [
          <Button key="fix" size="sm" disabled={isPreparing} onClick={() => void handOff()}>
            Fix with an agent
          </Button>,
        ]
      : []),
    ...(allows("cancel") && live
      ? [
          <Button
            key="cancel"
            variant="outline"
            size="sm"
            disabled={request !== null}
            onClick={() => ask("cancel")}
          >
            {request?.action === "cancel" ? "Cancelling…" : "Cancel run"}
          </Button>,
        ]
      : []),
    ...(allows("rerun-failed") && !live && failedJobs.length > 0
      ? [
          <Button
            key="rerun-failed"
            variant="outline"
            size="sm"
            disabled={request !== null}
            onClick={() => ask("rerun-failed")}
          >
            {request?.action === "rerun-failed"
              ? "Re-running…"
              : failedJobs.length === 1
                ? "Re-run failed job"
                : "Re-run failed jobs"}
          </Button>,
        ]
      : []),
    ...(allows("rerun-all") && !live
      ? [
          <Button
            key="rerun-all"
            variant="outline"
            size="sm"
            disabled={request !== null}
            onClick={() => ask("rerun-all")}
          >
            {request?.action === "rerun-all" ? "Re-running…" : "Re-run all jobs"}
          </Button>,
        ]
      : []),
  ];
  return (
    <>
      {buttons.length > 0 ? <div className="mt-3 flex flex-wrap gap-2">{buttons}</div> : null}
      {action.isError ? (
        <p role="alert" className="mt-2 text-xs wrap-anywhere text-destructive-foreground">
          {ciErrorReason(action.error) === null
            ? "No answer came back, so this may have worked. Check the run before trying again."
            : ciErrorText(action.error)}
        </p>
      ) : null}
    </>
  );
}
