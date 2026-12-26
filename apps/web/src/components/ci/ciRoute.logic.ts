/**
 * The CI page's address: `/ci/<host>/<repository>/<run>` with the tab and the
 * project in the search. Its own small file because routes load at startup.
 */
import type { CiRunsFilter } from "@threadlines/contracts";

/** The run the address names. */
export interface CiRunSelection {
  readonly host: string;
  readonly repository: string;
  readonly runId: string;
}

/** The runs, or what they add up to. */
export type CiTab = CiRunsFilter | "insights";

export interface CiSearch {
  /** Absent for the All tab. */
  readonly tab?: Exclude<CiTab, "all">;
  /** A repository key; absent for every project. */
  readonly project?: string;
  /** Set while Run a workflow is open. */
  readonly start?: true;
}

export function parseCiSearch(search: Record<string, unknown>): CiSearch {
  return {
    ...(search.tab === "pull-requests" || search.tab === "main" || search.tab === "insights"
      ? { tab: search.tab }
      : {}),
    ...(typeof search.project === "string" && search.project.length > 0
      ? { project: search.project.toLowerCase() }
      : {}),
    ...(search.start === true ? { start: true as const } : {}),
  };
}

const HOST = /^[a-z0-9][a-z0-9.-]*(?::[0-9]{1,5})?$/iu;
/** Any but a control character: Azure DevOps allows spaces and accents in a project's name. */
const NAME = /^(?!\.{1,2}$)[^\p{C}\\]+$/u;
const RUN_ID = /^[0-9]{1,20}$/u;

/** The run after `/ci/`, or null for anything that isn't one: the page then shows its list. */
export function parseCiRunTail(tail: string | undefined): CiRunSelection | null {
  // Between them the repository: two names on most hosts, three or more on GitLab and Azure DevOps.
  const names = (tail ?? "").replace(/\/$/u, "").split("/");
  const host = names.shift() ?? "";
  const runId = names.pop() ?? "";
  if (names.length < 2 || !HOST.test(host) || !RUN_ID.test(runId)) return null;
  if (!names.every((name) => NAME.test(name))) return null;
  return { host: host.toLowerCase(), repository: names.join("/"), runId };
}

export function formatCiRunTail(selection: CiRunSelection): string {
  return `${selection.host}/${selection.repository}/${selection.runId}`;
}

/** One repository however many computers have it, and however each spells it. */
export function ciRepositoryKey(ref: {
  readonly host: string;
  readonly repository: string;
}): string {
  return `${ref.host}/${ref.repository}`.toLowerCase();
}
