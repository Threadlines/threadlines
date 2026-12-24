import type { PullRequestCheck, SourceControlProviderKind } from "@threadlines/contracts";

import { parseCiRunTail } from "./ciRoute.logic";

/** The job behind a pull request's check, so its steps can be read in place. */
export interface CiCheckJob {
  readonly host: string;
  readonly repository: string;
  readonly runId: string;
  /** Null when the check only says which run it is of. */
  readonly jobId: string | null;
}

/**
 * GitHub's checks say it in their address. On other hosts the server does:
 * their addresses differ, and Gitea's look like GitHub's with other numbers.
 */
export function ciCheckJob(
  check: Pick<PullRequestCheck, "url" | "ci">,
  pullRequest: {
    readonly provider: SourceControlProviderKind;
    readonly host: string;
    readonly repository: string;
  },
): CiCheckJob | null {
  const { provider, host, repository } = pullRequest;
  if (provider === "github") return parseCiCheckUrl(check.url, host);
  return check.ci === undefined ? null : { host, repository, ...check.ci };
}

const JOB_PATH = /^\/([\w.-]+\/[\w.-]+)\/actions\/runs\/([0-9]{1,20})\/jobs?\/([0-9]{1,20})\/?$/u;

/**
 * Null for a check from anywhere but the pull request's own host: a check's
 * link is whatever its author wrote, and only Actions jobs have steps to read.
 */
function parseCiCheckUrl(url: string | null, host: string): CiCheckJob | null {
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
