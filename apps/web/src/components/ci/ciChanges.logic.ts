/**
 * The run list as changes: a pull request's runs from its first check to main
 * are one row, and so are the runs of one commit. What is started by hand or by
 * a clock is a row of its own.
 */
import type { CiRun, CiStatus, EnvironmentId } from "@threadlines/contracts";

import { startOfLocalDayMs } from "../../timestampFormat";
import { ciRunTarget, isCiFailed, isCiLive, type CiRunRow } from "./ci.logic";

export interface CiChange {
  readonly key: string;
  readonly repositoryKey: string;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  /** All of `runs` as one: live while any is, failed when any did. */
  readonly status: CiStatus;
  readonly pullRequestNumber: number | null;
  readonly actor: CiRun["actor"];
  /** The newest run of each workflow at each stage, from the first checks to main. */
  readonly runs: readonly CiRun[];
  /** What a newer run of the same workflow replaced, newest first. */
  readonly earlier: readonly CiRun[];
  /** When the live runs began, or the last one ended. */
  readonly at: string;
}

/** Events about one commit. An issue, a clock or a button only borrows main's newest one. */
const COMMIT_EVENTS: ReadonlySet<string> = new Set([
  "push",
  "pull_request",
  "pull_request_target",
  "merge_group",
  "workflow_run",
  "deployment",
  "deployment_status",
  "release",
]);

const STAGE_ORDER = { "pull-request": 0, other: 0, "merge-queue": 1, main: 2, release: 3 } as const;

/** How GitHub titles what it squashes, and a merge commit: its number, the owner and the branch. */
const PULL_REQUEST_SUFFIX = / \(#([0-9]{1,9})\)$/u;
const MERGE_COMMIT = /^Merge pull request #([0-9]{1,9}) from ([^/]+)\/(.+)$/u;

const isLanding = (run: CiRun) =>
  run.kind === "merge-queue" || (run.kind === "main" && run.event === "push");

/** The pull request a run is for. A merged one's commit on main says so in its title only. */
function pullRequestOf(run: CiRun): number | null {
  if (run.pullRequestNumber !== null || !isLanding(run)) return run.pullRequestNumber;
  const named = PULL_REQUEST_SUFFIX.exec(run.title) ?? MERGE_COMMIT.exec(run.title);
  return named ? Number(named[1]) : null;
}

const plainTitle = (run: CiRun) => run.title.replace(PULL_REQUEST_SUFFIX, "");

const isPullRequestRun = (run: CiRun) => run.kind === "pull-request";

/** What ties a run to others for certain: any two runs that share one belong together. */
function linksOf(run: CiRun): readonly [string, ...string[]] {
  if (!COMMIT_EVENTS.has(run.event)) return [`run ${run.id}`];
  // A tag is a release of its own, also on a commit that main has too.
  if (run.kind === "release") return [`release ${run.branch ?? ""} ${run.commitSha}`];
  const number = pullRequestOf(run);
  return [`commit ${run.commitSha}`, ...(number === null ? [] : [`pull request ${number}`])];
}

export function groupBy<Item>(
  items: Iterable<Item>,
  keyOf: (item: Item) => string,
): ReadonlyMap<string, readonly [Item, ...Item[]]> {
  const groups = new Map<string, [Item, ...Item[]]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

/** The runs of one repository, in groups that share a link. */
function linkRuns(runs: readonly CiRun[]): CiRun[][] {
  const groupOf = new Map<string, Set<CiRun>>();
  for (const run of runs) {
    const links = linksOf(run);
    const joined = new Set<CiRun>([run]);
    for (const link of links) for (const other of groupOf.get(link) ?? []) joined.add(other);
    for (const member of joined) for (const link of linksOf(member)) groupOf.set(link, joined);
  }
  return [...new Set(groupOf.values())].map((group) => [...group]);
}

const startOf = (group: readonly CiRun[]) =>
  Math.min(...group.map((run) => Date.parse(run.createdAt)));

/** The last time it went to main: a pull request can enter the merge queue again. */
const landedAt = (group: readonly CiRun[]) =>
  Math.max(...group.filter(isLanding).map((run) => Date.parse(run.createdAt)));

/**
 * A branch, and whose: two forks can both call theirs "patch-1". An older server
 * doesn't say, and then who pushed has to do.
 */
const sourceOf = (run: CiRun) =>
  `${run.headRepository?.toLowerCase() ?? `@${run.actor?.login ?? ""}`}:${run.branch ?? ""}`;

/** Whether what landed can be the pull request a check without a number ran for. */
function isLandingOf(landing: CiRun, check: CiRun, repositoryKey: string): boolean {
  const from = check.headRepository?.toLowerCase();
  const merge = MERGE_COMMIT.exec(landing.title);
  if (merge) {
    const isOwner = from === undefined || from.startsWith(`${merge[2]!.toLowerCase()}/`);
    return isOwner && merge[3] === check.branch;
  }
  // A rebased commit has no number either. Then only a branch of this repository
  // counts, whose checks lose theirs with the merge: a fork's never have one.
  if (pullRequestOf(landing) === null && !(from && repositoryKey.endsWith(`/${from}`)))
    return false;
  return plainTitle(landing) === check.title;
}

/**
 * The runs of one repository, one group per change. GitHub forgets a pull
 * request's number on its own runs once it is merged, and never tells it for a
 * fork. Such checks go to what landed from their branch next, or else stay with
 * the others of their branch and title.
 */
function groupRuns(repositoryKey: string, runs: readonly CiRun[]): (readonly CiRun[])[] {
  const groups = linkRuns(runs);
  const isNameless = (group: readonly CiRun[]) =>
    group.some(isPullRequestRun) && group.every((run) => pullRequestOf(run) === null);
  let open = groups.filter((group) => isNameless(group) && !group.some(isLanding));
  const unclear: (readonly CiRun[])[] = [];
  const checksOf = (group: readonly CiRun[]) => group.find(isPullRequestRun)!;
  const isLanded = (group: readonly CiRun[]) =>
    group.some(isLanding) && !group.some(isPullRequestRun);
  const others = groups.filter((group) => !open.includes(group) && !isLanded(group));
  const landed = groups
    .filter(isLanded)
    // A branch can be used again, so each pull request takes its own checks first.
    .toSorted((left, right) => landedAt(left) - landedAt(right))
    .map((group) => {
      const before = open.filter((checks) => startOf(checks) <= landedAt(group));
      const sources = new Set(
        before
          .map(checksOf)
          .filter((check) =>
            group.some((run) => isLanding(run) && isLandingOf(run, check, repositoryKey)),
          )
          .map(sourceOf),
      );
      const fitting = before.filter((checks) => sources.has(sourceOf(checksOf(checks))));
      open = open.filter((checks) => !fitting.includes(checks));
      if (sources.size === 1) return [...group, ...fitting.flat()];
      // Two branches that fit are a guess, and a wrong one shows a failure where
      // it isn't. Nor are these checks of what lands from there later.
      unclear.push(...fitting);
      return group;
    });
  const rest = groupBy(
    [...open, ...unclear],
    (group) => `${sourceOf(checksOf(group))} ${checksOf(group).title}`,
  );
  return [...others, ...landed, ...[...rest.values()].map((of) => of.flat())];
}

/** By when a run was made: a new attempt of an old one is still the old one. */
export const newestCiRunFirst = (left: CiRun, right: CiRun) =>
  Date.parse(right.createdAt) - Date.parse(left.createdAt) || right.number - left.number;

export const ciRunMs = (run: Pick<CiRun, "startedAt" | "updatedAt">) =>
  Date.parse(run.updatedAt) - Date.parse(run.startedAt);

/** Several runs as one status, the one that matters most first. */
export function ciRollup(statuses: readonly CiStatus[]): CiStatus {
  const order = [
    "running",
    "waiting",
    "queued",
    "failure",
    "timed-out",
    "cancelled",
    "success",
    "neutral",
  ] as const;
  return order.find((status) => statuses.includes(status)) ?? "skipped";
}

export const isCiBot = (actor: { readonly login: string }) => actor.login.endsWith("[bot]");

function toChange(row: CiRunRow, group: readonly CiRun[]): CiChange {
  const seen = new Set<string>();
  const runs: CiRun[] = [];
  const earlier: CiRun[] = [];
  for (const run of group.toSorted(newestCiRunFirst)) {
    // On main a later commit doesn't make up for an earlier one.
    const place = `${run.workflowId} ${run.kind} ${run.kind === "main" ? run.commitSha : ""}`;
    (seen.has(place) ? earlier : runs).push(run);
    seen.add(place);
  }
  runs.sort(
    (left, right) =>
      STAGE_ORDER[left.kind] - STAGE_ORDER[right.kind] ||
      left.workflowName.localeCompare(right.workflowName),
  );
  const number = group.map(pullRequestOf).find((found) => found !== null) ?? null;
  // The pull request's own words, before a merge adds a number or a commit its own.
  const named = runs.find(isPullRequestRun) ?? runs.find((run) => run.event === "push") ?? runs[0]!;
  const live = runs.filter((run) => isCiLive(run.status));
  // Stays the same while commits are added, so the row does too.
  const own =
    isPullRequestRun(named) && !group.some(isLanding)
      ? `branch ${sourceOf(named)} ${named.title}`
      : linksOf(group.find(isLanding) ?? named)[0];
  return {
    key: `${row.repositoryKey}/${number === null ? own : `#${number}`}`,
    repositoryKey: row.repositoryKey,
    environmentId: row.environmentId,
    title: number === null ? named.title : plainTitle(named),
    status: ciRollup(runs.map((run) => run.status)),
    pullRequestNumber: number,
    // A push to main by the merge queue's bot names nobody worth a mention.
    actor:
      runs.find((run) => run.actor && !isCiBot(run.actor))?.actor ??
      (named.event === "push" ? null : named.actor),
    runs,
    earlier,
    at:
      live.length > 0
        ? live.map((run) => run.startedAt).toSorted()[0]!
        : runs
            .map((run) => run.updatedAt)
            .toSorted()
            .at(-1)!,
  };
}

export function toCiChanges(rows: readonly CiRunRow[]): CiChange[] {
  return [...groupBy(rows, (row) => row.repositoryKey).values()].flatMap((of) =>
    groupRuns(
      of[0].repositoryKey,
      of.map(({ run }) => run),
    ).map((group) => toChange(of[0], group)),
  );
}

export interface CiChangeGroups {
  readonly live: readonly CiChange[];
  readonly finished: readonly CiChange[];
  /** Quick passing runs that check no code, shown as one line. */
  readonly background: readonly CiChange[];
}

const BACKGROUND_RUN_MAX_MS = 60_000;
/** Runs that check or ship code. The rest mind labels, sizes and schedules. */
const CODE_EVENTS: ReadonlySet<string> = new Set([
  "push",
  "pull_request",
  "merge_group",
  "release",
  "workflow_dispatch",
]);

const isBackgroundRun = (run: CiRun) =>
  run.status === "success" && !CODE_EVENTS.has(run.event) && ciRunMs(run) < BACKGROUND_RUN_MAX_MS;

export function arrangeCiChanges(changes: readonly CiChange[]): CiChangeGroups {
  const newest = changes.toSorted((left, right) => Date.parse(right.at) - Date.parse(left.at));
  const live = newest.filter((change) => isCiLive(change.status));
  const done = newest.filter((change) => !isCiLive(change.status));
  const background = done.filter((change) => change.runs.every(isBackgroundRun));
  // Alone on the page they are what there is to see.
  if (live.length === 0 && background.length === done.length) {
    return { live, finished: done, background: [] };
  }
  return { live, finished: done.filter((change) => !background.includes(change)), background };
}

export interface CiDay {
  readonly label: string;
  readonly changes: readonly CiChange[];
}

/** Changes that are sorted by time, under the viewer's calendar days. */
export function ciDays(changes: readonly CiChange[], nowMs: number): CiDay[] {
  const days: { label: string; changes: CiChange[] }[] = [];
  const labelOf = (at: number) => {
    if (at >= startOfLocalDayMs(nowMs)) return "Today";
    if (at >= startOfLocalDayMs(nowMs, 1)) return "Yesterday";
    const isThisYear = new Date(at).getFullYear() === new Date(nowMs).getFullYear();
    return new Intl.DateTimeFormat(undefined, {
      weekday: "long",
      month: "long",
      day: "numeric",
      ...(isThisYear ? {} : { year: "numeric" }),
    }).format(at);
  };
  for (const change of changes) {
    const label = labelOf(Date.parse(change.at));
    const last = days.at(-1);
    if (last?.label === label) last.changes.push(change);
    else days.push({ label, changes: [change] });
  }
  return days;
}

/** The run a press on the whole row opens: what failed, else what runs, else the longest. */
export function ciMainRun({ runs }: Pick<CiChange, "runs">): CiRun {
  return (
    runs.find((run) => isCiFailed(run.status)) ??
    runs.find((run) => run.status === "running") ??
    runs.find((run) => isCiLive(run.status)) ??
    runs.toSorted((left, right) => ciRunMs(right) - ciRunMs(left))[0]!
  );
}

export function ciChangeHasRun(change: CiChange, repositoryKey: string, runId: string): boolean {
  return (
    change.repositoryKey === repositoryKey &&
    (change.runs.some((run) => run.id === runId) || change.earlier.some((run) => run.id === runId))
  );
}

/** Where a change is: its number or branch, and how far past its own checks it got. */
export function ciChangePlace(
  change: Pick<CiChange, "runs" | "pullRequestNumber" | "title">,
): string[] {
  const { runs, pullRequestNumber, title } = change;
  const [first] = runs;
  const target = pullRequestNumber === null ? ciRunTarget(first!) : `#${pullRequestNumber}`;
  const last = runs.at(-1)!;
  const stage =
    last.kind === "merge-queue"
      ? "merge queue"
      : last.kind === "main"
        ? `on ${last.branch ?? "main"}`
        : null;
  return [
    // A release is often titled after its tag.
    ...(target === title ? [] : [target]),
    ...(stage !== null && (pullRequestNumber !== null || isPullRequestRun(first!)) ? [stage] : []),
  ];
}

/** A run's name among the others of its change, which can hold one workflow at every stage. */
export function ciRunLabel(run: Pick<CiRun, "workflowName" | "kind" | "event" | "branch">): string {
  if (run.kind === "merge-queue") return `${run.workflowName} in merge queue`;
  return run.kind === "main" && run.event === "push" && run.branch !== null
    ? `${run.workflowName} on ${run.branch}`
    : run.workflowName;
}

/** A failed run, or one with a failed job whose other jobs go on. */
export const isCiFailing = (run: Pick<CiRun, "status" | "failure">): boolean =>
  isCiFailed(run.status) || (isCiLive(run.status) && run.failure !== undefined);

/** Where a run stopped: "CI failed at Typecheck", or "Failed at Typecheck" when it is alone. */
export function ciFailureText(run: CiRun, isAlone = false): string {
  const isLive = isCiLive(run.status);
  const verb = isLive ? "failing" : run.status === "timed-out" ? "timed out" : "failed";
  const place = run.failure ? (run.failure.step ?? run.failure.job) : null;
  // A workflow of one job often names the two alike.
  const where = place === null || place === run.workflowName ? "" : ` at ${place}`;
  return isAlone
    ? `${verb.charAt(0).toUpperCase()}${verb.slice(1)}${where}`
    : `${ciRunLabel(run)} ${isLive ? "is " : ""}${verb}${where}`;
}

/** The title without what changes from run to run, so a nightly and a stable release stay apart. */
export const ciSteadyTitle = (run: Pick<CiRun, "event" | "title">): string =>
  run.event === "push"
    ? "push"
    : run.title
        .toLowerCase()
        .split(/\s+/u)
        .map((word) => (/\d/u.test(word) ? "#" : word))
        .join(" ");

const ESTIMATE_FROM = 9;
const ESTIMATE_MIN = 3;

/** How long a run like this one usually takes to pass, or null with too few to tell. */
export function ciUsualMs(rows: readonly CiRunRow[], row: CiRunRow): number | null {
  const isAlike = ({ repositoryKey, run }: CiRunRow) =>
    repositoryKey === row.repositoryKey &&
    run.workflowId === row.run.workflowId &&
    run.kind === row.run.kind &&
    run.event === row.run.event &&
    (row.run.event !== "workflow_dispatch" || ciSteadyTitle(run) === ciSteadyTitle(row.run)) &&
    run.status === "success";
  const took = rows
    .filter(isAlike)
    .map(({ run }) => run)
    .toSorted(newestCiRunFirst)
    .slice(0, ESTIMATE_FROM)
    .map(ciRunMs)
    .toSorted((left, right) => left - right);
  return took.length < ESTIMATE_MIN ? null : took[Math.floor(took.length / 2)]!;
}

/** "about 2m left", "about 1h 5m left", or null once a run takes longer than it usually does. */
export function ciTimeLeft(usualMs: number | null, elapsedMs: number): string | null {
  if (usualMs === null || elapsedMs >= usualMs) return null;
  const minutes = Math.round((usualMs - elapsedMs) / 60_000);
  if (minutes < 1) return "under 1m left";
  const hours = Math.floor(minutes / 60);
  return `about ${hours === 0 ? "" : `${hours}h `}${minutes % 60}m left`;
}
