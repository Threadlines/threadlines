import type { PullRequestCheck } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  pullRequestArmedToMerge,
  pullRequestChecksInMotion,
  pullRequestChecksWait,
  sameCommitSha,
  shouldPollPullRequestDetail,
} from "./pullRequestPolling.ts";

describe("pullRequestArmedToMerge", () => {
  it("counts a queue position as armed even once the instruction is gone", () => {
    expect(pullRequestArmedToMerge({ autoMergeEnabled: null, mergeQueue: { position: 2 } })).toBe(
      true,
    );
    expect(
      pullRequestArmedToMerge({ autoMergeEnabled: true, mergeQueue: { position: null } }),
    ).toBe(true);
    expect(pullRequestArmedToMerge({ autoMergeEnabled: false })).toBe(false);
  });
});

describe("shouldPollPullRequestDetail", () => {
  const now = Date.parse("2026-09-04T12:00:00.000Z");
  const check = (status: PullRequestCheck["status"]) => ({
    name: status,
    status,
    description: null,
    url: null,
  });
  const settled = {
    state: "open" as const,
    mergeability: "mergeable" as const,
    updatedAt: "2026-09-04T11:00:00.000Z",
    autoMergeEnabled: null,
  };

  it("polls while a check runs, and for a while after a push before any check exists", () => {
    expect(shouldPollPullRequestDetail({ ...settled, checks: [check("pending")] }, now)).toBe(true);
    expect(shouldPollPullRequestDetail({ ...settled, checks: [check("success")] }, now)).toBe(
      false,
    );
    expect(shouldPollPullRequestDetail({ ...settled, checks: [] }, now)).toBe(false);

    const justPushed = { ...settled, updatedAt: "2026-09-04T11:59:30.000Z" };
    expect(shouldPollPullRequestDetail({ ...justPushed, checks: [] }, now)).toBe(true);
    expect(
      shouldPollPullRequestDetail(
        { ...justPushed, mergeability: "unknown", checks: [check("success")] },
        now,
      ),
    ).toBe(true);
    // Checks that have arrived and settled end the watch early.
    expect(shouldPollPullRequestDetail({ ...justPushed, checks: [check("success")] }, now)).toBe(
      false,
    );
    expect(
      shouldPollPullRequestDetail({ ...justPushed, state: "merged" as const, checks: [] }, now),
    ).toBe(false);
  });

  it("keeps watching a pull request the host has taken into its merge queue", () => {
    const inQueue = { ...settled, checks: [check("success")] };
    const queued = { ...inQueue, mergeQueue: { position: 2 } };
    expect(shouldPollPullRequestDetail(queued, now)).toBe(true);
    expect(shouldPollPullRequestDetail({ ...inQueue, mergeQueue: { position: null } }, now)).toBe(
      false,
    );
    // The host landing it is not a check about to report: the server's
    // watcher keeps its quicker look for that.
    expect(pullRequestChecksInMotion(queued, now)).toBe(false);
  });

  it("keeps watching an armed pull request with nothing in its way", () => {
    // The host can take or merge it at any moment, and the composer's chip and
    // the sidebar badge are what say it happened.
    const armed = { ...settled, checks: [check("success")], autoMergeEnabled: true };
    expect(shouldPollPullRequestDetail({ ...armed, mergeGate: "clear" as const }, now)).toBe(true);
    expect(shouldPollPullRequestDetail(armed, now)).toBe(true);
    expect(
      shouldPollPullRequestDetail(
        { ...armed, mergeGate: "behind", mergeQueue: { position: null } },
        now,
      ),
    ).toBe(true);
    // Outside a queue, blocked or behind is a settled state: a review still owed or a
    // stale branch does not clear itself, and reading every twenty seconds would
    // only find that out.
    expect(shouldPollPullRequestDetail({ ...armed, mergeGate: "blocked" as const }, now)).toBe(
      false,
    );
    expect(shouldPollPullRequestDetail({ ...armed, mergeGate: "behind" as const }, now)).toBe(
      false,
    );
  });

  it("fast-polls expected required checks only right after a push, while truly running checks keep polling", () => {
    const expectedOnly = {
      ...settled,
      checks: [
        {
          name: "Browser Test",
          status: "pending" as const,
          description: "Waiting for status to be reported",
          url: null,
          required: true,
          expected: true,
        },
      ],
    };
    expect(pullRequestChecksInMotion(expectedOnly, now)).toBe(false);
    expect(shouldPollPullRequestDetail(expectedOnly, now)).toBe(false);
    expect(
      pullRequestChecksInMotion({ ...expectedOnly, updatedAt: "2026-09-04T11:59:30.000Z" }, now),
    ).toBe(true);
    expect(
      pullRequestChecksInMotion(
        {
          ...expectedOnly,
          checks: [...expectedOnly.checks, check("pending")],
        },
        now,
      ),
    ).toBe(true);
  });
});

describe("pullRequestChecksWait", () => {
  const readAt = Date.parse("2026-09-04T12:00:00.000Z");
  const passed = [{ name: "CI", status: "success" as const, description: null, url: null }];
  const open = {
    state: "open" as const,
    headSha: "9e0b7a1",
    checks: passed,
    updatedAt: "2026-09-04T11:00:00.000Z",
  };

  it("waits while the read names another commit than the one just pushed", () => {
    expect(pullRequestChecksWait(open, "c3d4e5f", readAt)).toBe("push");
    expect(pullRequestChecksWait(open, "9e0b7a1", readAt)).toBeNull();
    // Nothing to compare: a checkout that does not know, or a host that does not say.
    expect(pullRequestChecksWait(open, null, readAt)).toBeNull();
    const { headSha: _headSha, ...unsaid } = open;
    expect(pullRequestChecksWait(unsaid, "c3d4e5f", readAt)).toBeNull();
  });

  it("reads no checks right after a push as not queued yet, and later as none", () => {
    const justPushed = { ...open, checks: [], updatedAt: "2026-09-04T11:59:30.000Z" };
    expect(pullRequestChecksWait(justPushed, "9e0b7a1", readAt)).toBe("checks");
    expect(
      pullRequestChecksWait({ ...justPushed, checksState: "success" }, null, readAt),
    ).toBeNull();
    expect(
      pullRequestChecksWait({ ...justPushed, updatedAt: open.updatedAt }, null, readAt),
    ).toBeNull();
  });

  it("has nothing to wait for once the pull request is settled", () => {
    expect(pullRequestChecksWait({ ...open, state: "merged" }, "c3d4e5f", readAt)).toBeNull();
  });

  it("matches 12-char Bitbucket short SHAs against 40-char git SHAs", () => {
    const fullSha = "9e0b7a1f3c4d5e6f708192a3b4c5d6e7f8091a2b";
    expect(sameCommitSha("9e0b7a1f3c4d", fullSha)).toBe(true);
    expect(sameCommitSha("9E0B7A1F3C4D", fullSha)).toBe(true);
    expect(sameCommitSha("9e0b7a1f3c4e", fullSha)).toBe(false);
    expect(sameCommitSha("9e0b7a", fullSha)).toBe(false);
    expect(sameCommitSha("sha-commit-1", "sha-commit-1")).toBe(true);
    expect(sameCommitSha("sha-commit-1", "sha-commit-2")).toBe(false);
    expect(pullRequestChecksWait({ ...open, headSha: "9e0b7a1f3c4d" }, fullSha, readAt)).toBeNull();
    expect(pullRequestChecksWait({ ...open, headSha: "9e0b7a1f3c4e" }, fullSha, readAt)).toBe(
      "push",
    );
  });
});
