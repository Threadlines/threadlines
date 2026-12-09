import { assert, describe, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { GiteaPullRequestSchema, normalizeGiteaPullRequestRecord } from "./giteaPullRequests.ts";

const decodeGiteaPullRequest = Schema.decodeUnknownSync(GiteaPullRequestSchema);

describe("giteaPullRequests", () => {
  it("normalizes open, draft, closed, and merged pull request records", () => {
    const rawOpen = decodeGiteaPullRequest({
      number: 12,
      title: "WIP: Add Gitea support",
      body: "Details",
      state: "open",
      draft: true,
      merged: false,
      html_url: "https://codeberg.org/alice/widget/pulls/12",
      updated_at: "2026-05-01T12:00:00Z",
      head: {
        ref: "feature/gitea",
        label: "alice:feature/gitea",
        sha: "abc1234",
        repo: {
          full_name: "alice/widget",
          owner: { login: "alice" },
        },
      },
      base: {
        ref: "main",
        repo: {
          full_name: "alice/widget",
          owner: { login: "alice" },
        },
      },
    });
    const open = normalizeGiteaPullRequestRecord(rawOpen);
    assert.deepStrictEqual(open, {
      number: 12,
      title: "WIP: Add Gitea support",
      url: "https://codeberg.org/alice/widget/pulls/12",
      baseRefName: "main",
      headRefName: "feature/gitea",
      state: "open",
      draft: true,
      isCrossRepository: false,
      updatedAt: Option.some(DateTime.makeUnsafe("2026-05-01T12:00:00.000Z")),
      headRepositoryNameWithOwner: "alice/widget",
      headRepositoryOwnerLogin: "alice",
    });

    const rawMerged = decodeGiteaPullRequest({
      number: 7,
      title: "Ship it",
      state: "closed",
      merged: true,
      merged_at: "2026-05-02T10:00:00Z",
      html_url: "https://codeberg.org/alice/widget/pulls/7",
      head: {
        ref: "fix/thing",
      },
      base: {
        ref: "main",
      },
    });
    assert.strictEqual(normalizeGiteaPullRequestRecord(rawMerged).state, "merged");

    const rawClosed = decodeGiteaPullRequest({
      number: 8,
      title: "Abandoned",
      state: "closed",
      merged: false,
      merged_at: null,
      html_url: "https://codeberg.org/alice/widget/pulls/8",
      head: {
        ref: "old-branch",
      },
      base: {
        ref: "main",
      },
    });
    assert.strictEqual(normalizeGiteaPullRequestRecord(rawClosed).state, "closed");
  });

  it("falls back to head.label for deleted fork branches with synthetic refs/pull/<n>/head", () => {
    const rawFork = decodeGiteaPullRequest({
      number: 4,
      title: "Fork fix",
      state: "closed",
      merged: true,
      html_url: "https://codeberg.org/upstream/widget/pulls/4",
      head: {
        ref: "refs/pull/4/head",
        label: "contributor:fix/deleted-branch",
        repo: {
          full_name: "contributor/widget",
          owner: { login: "contributor" },
        },
      },
      base: {
        ref: "main",
        repo: {
          full_name: "upstream/widget",
          owner: { login: "upstream" },
        },
      },
    });

    const normalized = normalizeGiteaPullRequestRecord(rawFork);
    assert.strictEqual(normalized.headRefName, "fix/deleted-branch");
    assert.strictEqual(normalized.headRepositoryOwnerLogin, "contributor");
    assert.strictEqual(normalized.headRepositoryNameWithOwner, "contributor/widget");
    assert.strictEqual(normalized.isCrossRepository, true);
  });
});
