/**
 * Which failed runs are worth telling the user about. Pure: what is stored
 * about a stream of runs and the runs just read in, what to store next out.
 * A stream is one workflow on one branch under one title
 * (docs/design/ci-page.md, "Failure alerts").
 */
import {
  CiId,
  CiRunKind,
  IsoDateTime,
  PositiveInt,
  TrimmedNonEmptyString,
  type CiRun,
} from "@threadlines/contracts";
import * as Schema from "effect/Schema";

import { cleanName } from "../pushAlerts/pushAlertRules.ts";

const HOUR_MS = 60 * 60_000;
/** The furthest back a look reads. An older failure is listed, never announced. */
export const LOOK_BACK_MS = 24 * HOUR_MS;
/** While a stream stays broken it is announced again only after this. */
export const REPEAT_AFTER_MS = 12 * HOUR_MS;
/** A phone hears of a failure no later than this after it happened. */
export const PHONE_NOTICE_MAX_AGE_MS = 2 * HOUR_MS;
/** GitHub, for one, re-runs a run for 30 days. A stream that is silent for longer is forgotten. */
export const FORGET_AFTER_MS = 30 * 24 * HOUR_MS;

/** What starts a run whose failure is news. GitHub's own `dynamic` runs are not in it. */
const WATCHED_EVENTS: ReadonlySet<string> = new Set([
  "push",
  "schedule",
  "workflow_dispatch",
  "repository_dispatch",
  "workflow_run",
  "release",
  "deployment",
]);

export const countsForAlerts = (run: Pick<CiRun, "kind" | "event">): boolean =>
  (run.kind === "main" || run.kind === "release") && WATCHED_EVENTS.has(run.event);

type RunState = Pick<CiRun, "status" | "passedSoFar">;

/** What a run says about its stream; null while it runs, and when it was cancelled or skipped. */
export function runVerdict({ status, passedSoFar }: RunState): "passed" | "failed" | null {
  // One that stops at a manual step may never go on, and it did fix what was broken.
  if (status === "success" || passedSoFar === true) return "passed";
  return status === "failure" || status === "timed-out" ? "failed" : null;
}

/** Whether to look at it again. One that goes on after a manual step and fails is found as a late failure. */
export const isUnfinished = ({ status, passedSoFar }: RunState): boolean =>
  passedSoFar !== true && (status === "queued" || status === "waiting" || status === "running");

export const repositoryKey = (ref: { readonly host: string; readonly repository: string }) =>
  `${ref.host}/${ref.repository}`.toLowerCase();

/** The same on every computer that watches the repository, and never the same for another attempt. */
export const failureId = (
  repository: { readonly host: string; readonly repository: string },
  run: Pick<CiRun, "id" | "attempt" | "endedAt">,
) => {
  const end = run.endedAt === undefined ? "" : `/${Date.parse(run.endedAt)}`;
  return `${repositoryKey(repository)}/${run.id}/${run.attempt}${end}`;
};

/** The title without what changes from run to run: versions, dates and numbers. */
const steadyTitle = (title: string) =>
  title
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word.length > 0)
    .map((word) => (/\d/.test(word) ? "#" : word))
    .join(" ");

export function streamKey(
  repository: string,
  run: Pick<CiRun, "workflowId" | "kind" | "branch" | "event" | "title">,
): string {
  // Each release has a tag or branch of its own, and a push's title is its commit message.
  const branch = run.kind === "release" ? "release" : `branch:${run.branch ?? ""}`;
  const title = run.event === "push" ? "push" : `title:${steadyTitle(run.title)}`;
  return JSON.stringify([repository, run.workflowId, branch, title]);
}

export const RunPosition = Schema.Struct({
  runId: CiId,
  attempt: PositiveInt,
  createdAt: IsoDateTime,
  /** Tells attempts apart where the host doesn't count them. */
  endedAt: Schema.optionalKey(IsoDateTime),
});
export type RunPosition = typeof RunPosition.Type;

const positionOf = (run: CiRun): RunPosition => {
  // One that got past what failed and stopped at a manual step has no end yet, and is still newer.
  const endedAt = run.endedAt ?? (run.passedSoFar === true ? run.updatedAt : undefined);
  return {
    runId: run.id,
    attempt: run.attempt,
    createdAt: run.createdAt,
    ...(endedAt === undefined ? {} : { endedAt }),
  };
};

/** Host ids count up, so this is also the order runs were made in. */
export const compareRunIds = (left: string, right: string): number =>
  left.length - right.length || (left === right ? 0 : left < right ? -1 : 1);

/** By creation, so a slow old run that ends last doesn't overrule a newer one. */
export function comparePositions(left: RunPosition, right: RunPosition): number {
  const created = Date.parse(left.createdAt) - Date.parse(right.createdAt);
  if (created !== 0) return created;
  if (left.runId === right.runId) {
    return (
      left.attempt - right.attempt ||
      Date.parse(left.endedAt ?? left.createdAt) - Date.parse(right.endedAt ?? right.createdAt)
    );
  }
  return compareRunIds(left.runId, right.runId);
}

/** What is broken now: the run that broke it, or the one it was last announced for. */
export const OpenFailure = Schema.Struct({
  id: TrimmedNonEmptyString,
  host: TrimmedNonEmptyString,
  repository: TrimmedNonEmptyString,
  runId: CiId,
  attempt: PositiveInt,
  endedAt: Schema.optionalKey(IsoDateTime),
  workflowName: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  event: TrimmedNonEmptyString,
  kind: CiRunKind,
  branch: Schema.NullOr(TrimmedNonEmptyString),
  job: Schema.NullOr(TrimmedNonEmptyString),
  /** Whether the host was asked for the job; it may not name one. */
  jobRead: Schema.Boolean,
  url: TrimmedNonEmptyString,
  failedAt: IsoDateTime,
  announce: Schema.Boolean,
  /** The last time this break was announced, by this computer's clock. */
  announcedAt: Schema.NullOr(IsoDateTime),
  seen: Schema.Boolean,
  /** The phone alert still owed, and the registrations that need nothing more. */
  notice: Schema.NullOr(Schema.Struct({ settled: Schema.Array(Schema.String) })),
});
export type OpenFailure = typeof OpenFailure.Type;

export interface FailureStream {
  readonly key: string;
  readonly repositoryKey: string;
  /** The newest run that passed or failed. */
  readonly latest: RunPosition;
  /** Null while it passes. */
  readonly failure: OpenFailure | null;
}

export interface LookContext {
  readonly host: string;
  readonly repository: string;
  readonly now: number;
  /** Nothing was known about the repository: record, don't announce. */
  readonly firstLook: boolean;
}

/** One stream after `runs`, all of them its own; null when none of them decides anything. */
function followStream(
  key: string,
  known: FailureStream | undefined,
  runs: ReadonlyArray<CiRun>,
  look: LookContext,
): FailureStream | null {
  let latest = known?.latest ?? null;
  let failure = known?.failure ?? null;
  let announcedAt = failure?.announcedAt ?? null;
  const inOrder = runs.toSorted((left, right) =>
    comparePositions(positionOf(left), positionOf(right)),
  );
  for (const run of inOrder) {
    const verdict = runVerdict(run);
    const position = positionOf(run);
    if (verdict === null || (latest !== null && comparePositions(position, latest) <= 0)) continue;
    latest = position;
    if (verdict === "passed") {
      failure = null;
      announcedAt = null;
      continue;
    }
    const failedAt = Date.parse(run.updatedAt);
    if (failure !== null && failedAt - Date.parse(failure.failedAt) < REPEAT_AFTER_MS) continue;
    const announce =
      !look.firstLook &&
      look.now - failedAt <= LOOK_BACK_MS &&
      (announcedAt === null || look.now - Date.parse(announcedAt) >= REPEAT_AFTER_MS);
    failure = {
      id: failureId(look, run),
      host: look.host,
      repository: look.repository,
      runId: run.id,
      attempt: run.attempt,
      ...(run.endedAt === undefined ? {} : { endedAt: run.endedAt }),
      workflowName: run.workflowName,
      title: run.title,
      event: run.event,
      kind: run.kind,
      branch: run.branch,
      job: null,
      jobRead: false,
      url: run.url,
      failedAt: run.updatedAt,
      announce,
      announcedAt: announce ? new Date(look.now).toISOString() : announcedAt,
      seen: !announce && failure?.seen === true,
      notice: announce && look.now - failedAt < PHONE_NOTICE_MAX_AGE_MS ? { settled: [] } : null,
    };
  }
  if (latest === null) return null;
  return { key, repositoryKey: repositoryKey(look), latest, failure };
}

/** A repository's streams after the runs one look read, in any order and with repeats. */
export function followRuns(
  known: ReadonlyMap<string, FailureStream>,
  runs: ReadonlyArray<CiRun>,
  look: LookContext,
): Map<string, FailureStream> {
  const byStream = new Map<string, CiRun[]>();
  for (const run of runs) {
    if (!countsForAlerts(run)) continue;
    const key = streamKey(repositoryKey(look), run);
    const others = byStream.get(key);
    if (others) others.push(run);
    else byStream.set(key, [run]);
  }
  const next = new Map(known);
  for (const [key, own] of byStream) {
    const stream = followStream(key, known.get(key), own, look);
    if (stream !== null) next.set(key, stream);
  }
  for (const [key, stream] of next) {
    const lastNews = Math.max(
      Date.parse(stream.latest.createdAt),
      stream.failure === null ? 0 : Date.parse(stream.failure.failedAt),
    );
    if (look.now - lastNews > FORGET_AFTER_MS) next.delete(key);
  }
  return next;
}

/** The phone alert's words. Workflow, job and branch names are the host's: cut to length and cleaned. */
export function failureNoticeText(failure: OpenFailure): {
  readonly title: string;
  readonly body: string;
} {
  // As the app names it: the title says more when it starts with the workflow's name
  // ("Desktop Release nightly"). Otherwise it can be a commit message or a release's name.
  const named = failure.title.startsWith(`${failure.workflowName} `)
    ? failure.title
    : failure.workflowName;
  const name = cleanName(named, 80) || "A workflow";
  const job = failure.job === null ? "" : cleanName(failure.job, 100);
  // A main run is on the default branch, which goes without saying.
  const branch =
    failure.kind === "main" || failure.branch === null ? "" : cleanName(failure.branch, 60);
  return {
    title: `${name} failed`,
    body: `${cleanName(failure.repository, 100)}${job ? `: ${job}` : ""}${branch ? ` (${branch})` : ""}`,
  };
}

/** The app's address of the run. */
export const failurePath = (failure: OpenFailure): string =>
  [
    "/ci",
    ...[failure.host, ...failure.repository.split("/"), failure.runId].map(encodeURIComponent),
  ].join("/");
