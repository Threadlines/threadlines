/** What runs on main and in releases, one line per workflow with its latest runs. */
import type { CiRun, EnvironmentId } from "@threadlines/contracts";

import { isCiFailed, isCiLive, type CiRunRow } from "./ci.logic";
import { ciRunLabel, ciRunMs, ciSteadyTitle, groupBy, newestCiRunFirst } from "./ciChanges.logic";

export interface CiTrack {
  readonly key: string;
  readonly repositoryKey: string;
  readonly environmentId: EnvironmentId;
  readonly workflowId: string;
  readonly name: string;
  /** Newest first. */
  readonly runs: readonly CiRun[];
  /** Someone started it by hand before, so it can be started again. */
  readonly canStart: boolean;
}

/** The events whose runs say how main and the releases are doing. */
const TRACKED_EVENTS: ReadonlySet<string> = new Set([
  "push",
  "schedule",
  "workflow_dispatch",
  "repository_dispatch",
  "workflow_run",
  "release",
  "deployment",
]);
const QUICK_MS = 60_000;
/** More titles than this and they are not kinds of run, so the workflow is one line. */
const MAX_TITLES = 3;
/** A line for something that no longer runs says nothing. */
const FORGET_AFTER_MS = 30 * 24 * 60 * 60_000;

/** A job that only looks whether there is something to do: quick, and never about code. */
const isErrand = (run: CiRun) =>
  (run.event === "schedule" || run.event === "workflow_run") &&
  !isCiFailed(run.status) &&
  ciRunMs(run) < QUICK_MS;

export function ciTracks(rows: readonly CiRunRow[], nowMs: number): CiTrack[] {
  const workflows = groupBy(
    rows.filter(
      ({ run: { kind, event } }) =>
        (kind === "main" || kind === "release") && TRACKED_EVENTS.has(event),
    ),
    ({ repositoryKey, run }) => `${repositoryKey}/${run.workflowId}`,
  );
  return [...workflows]
    .flatMap(([key, of]) => {
      const titles = groupBy(of, ({ run }) => ciSteadyTitle(run));
      return titles.size > MAX_TITLES
        ? [toTrack(key, of, false)]
        : [...titles].map(([title, runs]) => toTrack(`${key}/${title}`, runs, titles.size > 1));
    })
    .filter(
      ({ runs }) =>
        !runs.every(isErrand) && nowMs - Date.parse(runs[0]!.updatedAt) < FORGET_AFTER_MS,
    )
    .toSorted(
      (left, right) =>
        left.repositoryKey.localeCompare(right.repositoryKey) ||
        left.name.localeCompare(right.name),
    );
}

function toTrack(key: string, rows: readonly CiRunRow[], usesTitle: boolean): CiTrack {
  const runs = rows.map(({ run }) => run).toSorted(newestCiRunFirst);
  const [latest] = runs;
  return {
    key,
    repositoryKey: rows[0]!.repositoryKey,
    environmentId: rows[0]!.environmentId,
    workflowId: latest!.workflowId,
    name: usesTitle && latest!.event !== "push" ? latest!.title : ciRunLabel(latest!),
    runs,
    canStart: runs.some((run) => run.event === "workflow_dispatch"),
  };
}

/** How long a run at full height took: not the longest one, which could flatten all the others. */
export function ciFullBarMs(runs: readonly CiRun[]): number {
  const took = runs
    .filter((run) => !isCiLive(run.status))
    .map(ciRunMs)
    .toSorted((left, right) => left - right);
  return Math.max(1, took[Math.floor((took.length - 1) * 0.9)] ?? 1);
}

const TRACKS_SHOWN = 4;

/** The lines worth their room, in the order they came: what is broken, then what ran last. */
export function pickCiTracks(tracks: readonly CiTrack[]): readonly CiTrack[] {
  // One line that hides one workflow saves nothing.
  if (tracks.length <= TRACKS_SHOWN + 1) return tracks;
  const isBroken = ({ runs }: CiTrack) =>
    isCiFailed(
      runs.find((run) => run.status === "success" || isCiFailed(run.status))?.status ?? "success",
    );
  const picked = new Set(
    tracks
      .toSorted(
        (left, right) =>
          Number(isBroken(right)) - Number(isBroken(left)) ||
          Date.parse(right.runs[0]!.startedAt) - Date.parse(left.runs[0]!.startedAt),
      )
      .slice(0, TRACKS_SHOWN),
  );
  return tracks.filter((track) => picked.has(track));
}
