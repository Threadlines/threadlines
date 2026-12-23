import { describe, expect, it } from "vite-plus/test";

import { parseCiCheckUrl } from "./ciCheckUrl.logic";

describe("parseCiCheckUrl", () => {
  it("finds the job behind an Actions check", () => {
    expect(
      parseCiCheckUrl("https://github.com/Acme/app/actions/runs/123/job/456?pr=7", "github.com"),
    ).toEqual({ host: "github.com", repository: "Acme/app", runId: "123", jobId: "456" });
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
      expect(parseCiCheckUrl(url, "github.com")).toBeNull();
    }
  });
});
