import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  decodeGiteaAssigneeCandidatesJson,
  decodeGiteaIssueCommentRecordJson,
  decodeGiteaIssueJson,
  decodeGiteaTimelineLinkedPullRequestsJson,
  doesGiteaCommentBelongToIssue,
  normalizeGiteaIssueItem,
} from "./giteaIssue.ts";

describe("giteaIssue decoders and helpers", () => {
  it.effect("decodes issues without numeric actor IDs and rejects pull requests", () =>
    Effect.gen(function* () {
      const issue = yield* decodeGiteaIssueJson(
        JSON.stringify({
          number: 12,
          title: "Fix webhook retry",
          body: "Details",
          html_url: "https://git.corp.internal:8443/team/app/issues/12",
          state: "open",
          user: { id: 99, login: "ada", avatar_url: "https://git.corp.internal:8443/avatars/1" },
          assignee: { id: 100, login: "will" },
          assignees: [
            { id: 100, login: "will" },
            { id: 100, login: "WILL" },
            { id: 101, login: "release-bot" },
          ],
          labels: [{ id: 5, name: "bug", color: "#D73A4A", description: "Something broken" }],
          comments: 2,
          created_at: "2026-12-01T10:00:00Z",
          updated_at: "2026-12-02T10:00:00Z",
          pull_request: null,
        }),
      );

      assert.strictEqual(issue.isPullRequest, false);
      assert.strictEqual(issue.repositoryFullName, "team/app");
      assert.strictEqual("id" in (issue.author ?? {}), false);
      assert.deepStrictEqual(
        issue.assignees.map((a) => ({ login: a.login, isBot: a.isBot, hasId: "id" in a })),
        [
          { login: "will", isBot: false, hasId: false },
          { login: "release-bot", isBot: true, hasId: false },
        ],
      );

      const normalized = normalizeGiteaIssueItem({
        record: issue,
        host: "git.corp.internal:8443",
        viewerLogin: "will",
        viewerWriteAccess: "allowed",
      });
      assert.isNotNull(normalized);
      assert.strictEqual(normalized!.container, "team/app");
      assert.strictEqual(normalized!.viewerIsAssigned, true);
      assert.strictEqual(normalized!.viewerIsAuthor, false);

      const pr = yield* decodeGiteaIssueJson(
        JSON.stringify({
          number: 13,
          title: "PR disguised as issue",
          state: "open",
          pull_request: { merged: false },
        }),
      );
      assert.strictEqual(pr.isPullRequest, true);
      assert.isNull(
        normalizeGiteaIssueItem({
          record: pr,
          host: "codeberg.org",
          fallbackContainer: "team/app",
          viewerLogin: "will",
          viewerWriteAccess: "allowed",
        }),
      );
    }),
  );

  it.effect("verifies comment ownership strictly against the target issue", () =>
    Effect.gen(function* () {
      const issueComment = yield* decodeGiteaIssueCommentRecordJson(
        JSON.stringify({
          id: 501,
          body: "hello",
          html_url: "https://codeberg.org/team/app/issues/7#issuecomment-501",
          issue_url: "https://codeberg.org/api/v1/repos/team/app/issues/7",
          pull_request_url: "",
        }),
      );
      assert.isTrue(doesGiteaCommentBelongToIssue(issueComment, "team", "app", 7));
      assert.isFalse(doesGiteaCommentBelongToIssue(issueComment, "team", "app", 8));
      assert.isFalse(doesGiteaCommentBelongToIssue(issueComment, "other", "app", 7));

      const prComment = yield* decodeGiteaIssueCommentRecordJson(
        JSON.stringify({
          id: 502,
          body: "pr comment",
          html_url: "https://codeberg.org/team/app/pulls/7#issuecomment-502",
          issue_url: "https://codeberg.org/api/v1/repos/team/app/issues/7",
          pull_request_url: "https://codeberg.org/api/v1/repos/team/app/pulls/7",
        }),
      );
      assert.isFalse(doesGiteaCommentBelongToIssue(prComment, "team", "app", 7));
    }),
  );

  it.effect("decodes assignee candidates sorted by login without numeric IDs", () =>
    Effect.gen(function* () {
      const candidates = yield* decodeGiteaAssigneeCandidatesJson(
        JSON.stringify([
          { id: 42, login: "bob", avatar_url: null },
          { id: 43, login: "alice", avatar_url: "https://codeberg.org/a.png" },
        ]),
      );
      assert.deepStrictEqual(
        candidates.map((c) => ({ login: c.login, hasId: "id" in c })),
        [
          { login: "alice", hasId: false },
          { login: "bob", hasId: false },
        ],
      );
    }),
  );

  it.effect("extracts linked pull requests from issue timeline events", () =>
    Effect.gen(function* () {
      const linked = yield* decodeGiteaTimelineLinkedPullRequestsJson(
        JSON.stringify([
          { type: "comment", ref_issue: null },
          {
            type: "issue_ref",
            ref_issue: {
              number: 44,
              title: "WIP: Fix retry",
              html_url: "https://git.corp.internal:8443/team/app/pulls/44",
              state: "open",
              pull_request: { merged: false },
            },
          },
          {
            type: "issue_ref",
            ref_issue: {
              number: 45,
              title: "Merged fix",
              html_url: "https://git.corp.internal:8443/team/app/pulls/45",
              state: "closed",
              pull_request: { merged: true },
            },
          },
          {
            type: "issue_ref",
            ref_issue: {
              number: 99,
              title: "Plain referenced issue",
              html_url: "https://git.corp.internal:8443/team/app/issues/99",
              state: "open",
              pull_request: null,
            },
          },
        ]),
        "git.corp.internal:8443",
        "team/app",
      );

      assert.deepStrictEqual(linked, [
        {
          number: 44,
          title: "WIP: Fix retry",
          url: "https://git.corp.internal:8443/team/app/pulls/44",
          state: "open",
          isDraft: true,
          repository: "team/app",
          host: "git.corp.internal:8443",
        },
        {
          number: 45,
          title: "Merged fix",
          url: "https://git.corp.internal:8443/team/app/pulls/45",
          state: "merged",
          isDraft: false,
          repository: "team/app",
          host: "git.corp.internal:8443",
        },
      ]);
    }),
  );
});
