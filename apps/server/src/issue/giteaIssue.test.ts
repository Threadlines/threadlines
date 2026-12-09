import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  decodeGiteaAssigneeCandidatesJson,
  decodeGiteaIssueCommentRecordJson,
  decodeGiteaIssueJson,
  decodeGiteaLabelsJson,
  decodeGiteaRepositoryIssueMetaJson,
  decodeGiteaTimelineLinkedPullRequestsJson,
  doesGiteaCommentBelongToIssue,
  matchesGiteaIssueFilters,
  mergeGiteaLabels,
  normalizeGiteaIssueItem,
  resolveGiteaLabelIds,
} from "./giteaIssue.ts";

describe("giteaIssue decoders and helpers", () => {
  it.effect("decodes repository metadata including permissions and external tracker", () =>
    Effect.gen(function* () {
      const internal = yield* decodeGiteaRepositoryIssueMetaJson(
        JSON.stringify({
          full_name: "team/app",
          archived: false,
          has_issues: true,
          external_tracker: null,
          open_issues_count: 4,
          clone_url: "https://codeberg.org/team/app.git",
          ssh_url: "git@codeberg.org:team/app.git",
          permissions: { admin: false, push: true, pull: true },
        }),
      );
      assert.isNotNull(internal);
      assert.strictEqual(internal!.hasInternalIssueTracker, true);
      assert.strictEqual(internal!.writeAccess, "allowed");
      assert.strictEqual(internal!.openIssueCount, 4);

      const external = yield* decodeGiteaRepositoryIssueMetaJson(
        JSON.stringify({
          full_name: "team/ext",
          archived: false,
          has_issues: true,
          external_tracker: { external_tracker_url: "https://jira.example.com/browse/{index}" },
          permissions: { admin: true, push: true, pull: true },
        }),
      );
      assert.strictEqual(external!.hasInternalIssueTracker, false);

      const readOnly = yield* decodeGiteaRepositoryIssueMetaJson(
        JSON.stringify({
          full_name: "team/ro",
          archived: false,
          has_issues: true,
          permissions: { admin: false, push: false, pull: true },
        }),
      );
      assert.strictEqual(readOnly!.writeAccess, "denied");
    }),
  );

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

  it.effect("enforces AND labels, unassigned, author, and scope post-filters", () =>
    Effect.gen(function* () {
      const record = yield* decodeGiteaIssueJson(
        JSON.stringify({
          number: 7,
          title: "Unassigned bug",
          html_url: "https://codeberg.org/team/app/issues/7",
          state: "open",
          user: { login: "alice" },
          assignees: [],
          labels: [
            { id: 1, name: "bug", color: "d73a4a" },
            { id: 2, name: "p1", color: "e11d48" },
          ],
          created_at: "2026-12-01T10:00:00Z",
          updated_at: "2026-12-02T10:00:00Z",
        }),
      );
      const item = normalizeGiteaIssueItem({
        record,
        host: "codeberg.org",
        viewerLogin: "alice",
        viewerWriteAccess: "allowed",
      })!;

      assert.isTrue(
        matchesGiteaIssueFilters(item, {
          scope: "maintained",
          state: "open",
          labels: ["BUG", "p1"],
          assignee: "unassigned",
          author: "ALICE",
        }),
      );
      assert.isFalse(
        matchesGiteaIssueFilters(item, {
          scope: "maintained",
          state: "open",
          labels: ["bug", "nonexistent"],
        }),
      );
      assert.isFalse(
        matchesGiteaIssueFilters(item, {
          scope: "assigned",
          state: "open",
          viewerLogin: "alice",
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

  it.effect("merges repo and org labels preferring repo labels and resolves IDs strictly", () =>
    Effect.gen(function* () {
      const repoLabels = yield* decodeGiteaLabelsJson(
        JSON.stringify([{ id: 10, name: "bug", color: "ff0000" }]),
      );
      const orgLabels = yield* decodeGiteaLabelsJson(
        JSON.stringify([
          { id: 20, name: "BUG", color: "00ff00" },
          { id: 21, name: "infra", color: "0000ff" },
        ]),
      );
      const merged = mergeGiteaLabels(repoLabels, orgLabels);
      assert.deepStrictEqual(
        merged.map((l) => ({ id: l.id, name: l.name })),
        [
          { id: 10, name: "bug" },
          { id: 21, name: "infra" },
        ],
      );

      assert.deepStrictEqual(resolveGiteaLabelIds(["BUG", "infra"], merged), {
        ok: true,
        ids: [10, 21],
      });
      assert.deepStrictEqual(resolveGiteaLabelIds(["bug", "missing"], merged), {
        ok: false,
        missingNames: ["missing"],
      });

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
