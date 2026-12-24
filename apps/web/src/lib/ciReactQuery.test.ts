import { CiServiceError, EnvironmentId, ProjectId } from "@threadlines/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { CiSource } from "~/components/ci/ci.logic";
import {
  ciRunsRefetchInterval,
  ciServerTime,
  noteCiReadAt,
  readFromCiSources,
} from "./ciReactQuery";

const refusal = (reason: CiServiceError["reason"]) =>
  new CiServiceError({ operation: "runs", detail: reason, reason });

const source = (id: string) => ({
  environmentId: EnvironmentId.make(id),
  provider: "github" as const,
  repository: { projectId: ProjectId.make(id), host: "github.com", repository: "acme/app" },
});

describe("which computer answers", () => {
  const sources = [source("one"), source("two")];

  it.each(["missing-tool", "unauthenticated"] as const)(
    "asks the next one after %s",
    async (reason) => {
      const read = vi.fn(async (from: CiSource) => {
        if (from === sources[0]) throw refusal(reason);
        return { runs: 3 };
      });
      expect(await readFromCiSources(sources, read)).toEqual({ runs: 3, source: sources[1] });
    },
  );

  it("does not spend another account's requests on any other refusal", async () => {
    const read = vi.fn(async () => {
      throw refusal("rate-limited");
    });
    await expect(readFromCiSources(sources, read)).rejects.toMatchObject({
      reason: "rate-limited",
    });
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe("how often runs are read", () => {
  const readAt = "2026-12-23T12:00:00Z";
  const interval = (
    run: { status: string; updatedAt: string } | null,
    overrides: Partial<Parameters<typeof ciRunsRefetchInterval>[0]> = {},
  ) =>
    ciRunsRefetchInterval({
      data: { readAt, runs: (run ? [run] : []) as never },
      error: null,
      repositoryCount: 1,
      pages: 1,
      ...overrides,
    });
  const recent = { status: "success", updatedAt: "2026-12-23T11:00:00Z" };

  it("follows a live run closely, a recent one each minute, a quiet repository rarely", () => {
    expect(interval({ status: "running", updatedAt: readAt })).toBe(10_000);
    expect(interval(recent)).toBe(60_000);
    expect(interval({ status: "success", updatedAt: "2026-12-20T12:00:00Z" })).toBe(300_000);
    expect(interval(null)).toBe(300_000);
  });

  it("slows down with more repositories, and stops for five minutes when told it was too many", () => {
    expect(interval(recent, { repositoryCount: 8 })).toBe(120_000);
    expect(interval(recent, { error: refusal("rate-limited") })).toBe(300_000);
  });
});

describe("a computer's clock", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is followed whatever this device's clock says, and a cached answer does not set it back", () => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    vi.setSystemTime("2020-01-01T00:00:00Z");
    const { environmentId } = source("clock");
    const serverNow = () => new Date(ciServerTime(environmentId, Date.now())).toISOString();
    noteCiReadAt(environmentId, "2026-12-23T12:00:00.000Z");
    vi.advanceTimersByTime(20_000);
    expect(serverNow()).toBe("2026-12-23T12:00:20.000Z");
    noteCiReadAt(environmentId, "2026-12-23T12:00:00.000Z");
    expect(serverNow()).toBe("2026-12-23T12:00:20.000Z");
  });
});
