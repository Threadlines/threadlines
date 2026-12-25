import { describe, expect, it } from "vite-plus/test";

import { ciCheckJob } from "./ciCheckUrl.logic";

const onGitHub = (url: string | null) =>
  ciCheckJob({ url }, { provider: "github", host: "github.com", repository: "acme/app" });

describe("ciCheckJob", () => {
  it("finds the job behind an Actions check", () => {
    expect(onGitHub("https://github.com/Acme/app/actions/runs/123/job/456?pr=7")).toEqual({
      host: "github.com",
      repository: "Acme/app",
      runId: "123",
      jobId: "456",
    });
  });

  it("leaves every other check to its own page", () => {
    for (const url of [
      null,
      "not a url",
      "https://vercel.com/acme/app/deployments/1",
      "https://github.com/acme/app/runs/456",
      "https://github.com/acme/app/actions/runs/123",
      "https://github.com.evil.test/acme/app/actions/runs/123/job/456",
      "https://github.com/acme/../actions/runs/123/job/456",
    ]) {
      expect(onGitHub(url)).toBeNull();
    }
  });

  it("goes by what the server says on other hosts, never by an address that looks like GitHub's", () => {
    const url = "https://codeberg.org/acme/app/actions/runs/7/jobs/0";
    const pullRequest = {
      provider: "gitea",
      host: "codeberg.org",
      repository: "acme/app",
    } as const;
    expect(ciCheckJob({ url }, pullRequest)).toBeNull();
    expect(ciCheckJob({ url, ci: { runId: "42", jobId: null } }, pullRequest)).toEqual({
      host: "codeberg.org",
      repository: "acme/app",
      runId: "42",
      jobId: null,
    });
  });
});
