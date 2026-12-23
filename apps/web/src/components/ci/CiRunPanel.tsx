import { scopeProjectRef } from "@threadlines/client-runtime";
import type { CiJob, CiRunAction, CiRunDetail } from "@threadlines/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLinkIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import {
  ciErrorText,
  ciJobLogQueryOptions,
  ciRunActionMutationOptions,
  ciRunQueryOptions,
  isCiSignInError,
  type CiRunAnswer,
} from "../../lib/ciReactQuery";
import { openExternalUrl } from "../../lib/externalLinks";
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
  ciDetailStatusText,
  ciFailedStep,
  ciRunPlace,
  isCiFailed,
  isCiLive,
  type CiRepositoryEntry,
} from "./ci.logic";
import { buildCiFailureHandoff } from "./ciHandoff.logic";
import { CiElapsed, CiStatusGlyph } from "./ciPresentation";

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

function OpenOnGitHubButton({ url }: { readonly url: string }) {
  return (
    <Button variant="ghost" size="sm" onClick={() => openExternalUrl(url)}>
      <ExternalLinkIcon />
      GitHub
    </Button>
  );
}

export function CiRunPanel({
  repository,
  repositoryName,
  runId,
  justStarted,
  autoFocusTitle,
  onClose,
}: {
  readonly repository: CiRepositoryEntry;
  readonly repositoryName: string;
  readonly runId: string;
  /** Started from this page a moment ago, so the host may not list it yet. */
  readonly justStarted: boolean;
  /** Opened by a press, so the cursor follows it here. */
  readonly autoFocusTitle: boolean;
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
  const url =
    answer.data?.run.url ??
    `https://${repository.host}/${repository.repository}/actions/runs/${runId}`;
  return (
    <CiPanelFrame
      name={repositoryName}
      actions={<OpenOnGitHubButton url={url} />}
      onClose={onClose}
    >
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
          <CiSignIn error={answer.error} />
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
  readonly attempt: number;
}

/** After this long without a sign of it, the button may be pressed again. */
const ACTION_WAIT_MS = 90_000;

function isActionDone(request: CiActionRequest, { run }: CiRunDetail): boolean {
  if (run.attempt > request.attempt) return true;
  return request.action === "cancel" ? !isCiLive(run.status) : isCiLive(run.status);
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

  const isDone = request !== null && isActionDone(request, answer);
  useEffect(() => {
    if (request === null) return;
    if (isDone) {
      onRequestChange(null);
      return;
    }
    const timer = setTimeout(() => onRequestChange(null), ACTION_WAIT_MS);
    return () => clearTimeout(timer);
  }, [isDone, onRequestChange, request]);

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
        <CiStatusGlyph status={run.status} />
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
          environmentId={source.environmentId}
          repository={source.repository}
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

  const ask = (next: CiRunAction) => {
    if (request !== null || action.isPending) return;
    onRequestChange({ action: next, attempt: run.attempt });
    action.mutate({ source, action: next }, { onError: () => onRequestChange(null) });
  };
  const readFailedLog = async (job: CiJob | undefined) => {
    if (!job || job.message !== undefined) return null;
    try {
      return await queryClient.fetchQuery({
        ...ciJobLogQueryOptions({
          source,
          runId: run.id,
          jobId: job.id,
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
    ...(access.canWrite && live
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
    ...(access.canWrite && !live && failedJobs.length > 0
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
    ...(access.canWrite && !live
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
          {ciErrorText(action.error)}
        </p>
      ) : null}
    </>
  );
}
