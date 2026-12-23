import { EnvironmentId, type CiRun } from "@threadlines/contracts";

import type { CiRunRow } from "./ci.logic";

/** A finished run of CI on main, for the unit tests here. */
export function ciRunFixture(overrides: Partial<CiRun> = {}): CiRun {
  return {
    id: "1",
    attempt: 1,
    number: 1,
    title: "fix(onboarding): start on an agent that is ready",
    workflowId: "10",
    workflowName: "CI",
    workflowPath: ".github/workflows/ci.yml",
    event: "push",
    kind: "main",
    status: "success",
    branch: "main",
    commitSha: "0123456789abcdef",
    actor: null,
    pullRequestNumber: null,
    createdAt: "2026-12-23T10:00:00Z",
    startedAt: "2026-12-23T10:00:00Z",
    updatedAt: "2026-12-23T10:05:00Z",
    url: "https://github.com/acme/app/actions/runs/1",
    ...overrides,
  };
}

export const ciRowFixture = (run: CiRun, repositoryKey = "github.com/acme/app"): CiRunRow => ({
  repositoryKey,
  environmentId: EnvironmentId.make("this-computer"),
  run,
});
