import { parseCiRunTail } from "./ciRoute.logic";

/** The job a pull request's check links to, so its steps can be read in place. */
export interface CiCheckJob {
  readonly host: string;
  readonly repository: string;
  readonly runId: string;
  readonly jobId: string;
}

const JOB_PATH = /^\/([^/]+\/[^/]+)\/actions\/runs\/([0-9]{1,20})\/jobs?\/([0-9]{1,20})\/?$/u;

/**
 * Null for a check from anywhere but the pull request's own host: a check's
 * link is whatever its author wrote, and only Actions jobs have steps to read.
 */
export function parseCiCheckUrl(url: string | null, host: string): CiCheckJob | null {
  if (url === null) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.host.toLowerCase() !== host.toLowerCase()) return null;
  const match = JOB_PATH.exec(parsed.pathname);
  if (match === null) return null;
  const run = parseCiRunTail(`${parsed.host}/${match[1]}/${match[2]}`);
  return run === null ? null : { ...run, jobId: match[3]! };
}
