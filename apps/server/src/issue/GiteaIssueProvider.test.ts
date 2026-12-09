import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  GiteaApi,
  GiteaApiError,
  type GiteaApiResponse,
  type GiteaApiShape,
} from "../sourceControl/GiteaApi.ts";
import * as GiteaIssueProvider from "./GiteaIssueProvider.ts";

interface RecordedRequest {
  readonly host: string;
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
}

function makeStubGiteaApi(options: {
  readonly probeAuth?: GiteaApiShape["probeAuth"];
  readonly onRequest: (req: RecordedRequest) => Effect.Effect<GiteaApiResponse, GiteaApiError>;
}) {
  const requests: RecordedRequest[] = [];
  const api = {
    listConfiguredHosts: Effect.succeed([]),
    probeAuth:
      options.probeAuth ??
      Effect.succeed({
        status: "authenticated",
        account: Option.some("alice"),
        host: Option.some("codeberg.org"),
        detail: Option.none(),
        accounts: [
          {
            host: "codeberg.org",
            account: Option.some("alice"),
            status: "authenticated",
            source: "saved",
            detail: Option.none(),
          },
        ],
      }),
    request: (input: Parameters<GiteaApiShape["request"]>[0]) => {
      const rec: RecordedRequest = {
        host: input.host,
        method: input.method,
        path: input.path,
        ...(input.body !== undefined ? { body: input.body } : {}),
      };
      requests.push(rec);
      return options.onRequest(rec);
    },
  } as unknown as GiteaApiShape;
  return { api, requests };
}

function jsonResponse(
  data: unknown,
  headers: Readonly<Record<string, string>> = {},
  status = 200,
): Effect.Effect<GiteaApiResponse, GiteaApiError> {
  return Effect.succeed({
    status,
    body: JSON.stringify(data),
    headers,
  });
}

describe("GiteaIssueProvider", () => {
  it.effect("discovers configured hosts and unauthenticated workspace hosts", () =>
    Effect.gen(function* () {
      const { api } = makeStubGiteaApi({
        probeAuth: Effect.succeed({
          status: "authenticated",
          account: Option.some("alice"),
          host: Option.some("codeberg.org"),
          detail: Option.none(),
          accounts: [
            {
              host: "codeberg.org",
              account: Option.some("alice"),
              status: "authenticated",
              source: "saved",
              detail: Option.none(),
            },
            {
              host: "git.corp.internal:8443",
              account: Option.none(),
              status: "unauthenticated",
              source: "saved",
              detail: Option.some("Token expired."),
            },
          ],
        }),
        onRequest: () => jsonResponse([]),
      });

      const provider = yield* GiteaIssueProvider.make().pipe(Effect.provideService(GiteaApi, api));
      const accounts = yield* provider.discoverAccounts({
        cwd: "/repo",
        workspaceHosts: ["codeberg.org", "forgejo.example:9443"],
      });

      assert.deepStrictEqual(accounts, [
        {
          provider: "gitea",
          host: "codeberg.org",
          account: "alice",
          status: "ready",
          detail: null,
        },
        {
          provider: "gitea",
          host: "git.corp.internal:8443",
          account: null,
          status: "unauthenticated",
          detail: "Token expired.",
        },
        {
          provider: "gitea",
          host: "forgejo.example:9443",
          account: null,
          status: "unauthenticated",
          detail:
            "Sign in to forgejo.example:9443 in Settings → Source Control to view its issues.",
        },
      ]);
    }),
  );

  it.effect(
    "discovers maintained containers across paginated /user/repos and probes missing workspace repos",
    () =>
      Effect.gen(function* () {
        const { api } = makeStubGiteaApi({
          onRequest: (req) => {
            if (req.path === "/user/repos?limit=50&page=1") {
              return jsonResponse(
                [
                  {
                    full_name: "team/app",
                    archived: false,
                    has_issues: true,
                    open_issues_count: 2,
                    clone_url: "https://git.corp.internal:8443/team/app.git",
                    ssh_url: "ssh://git@git.corp.internal:2222/team/app.git",
                    permissions: { push: true, admin: false, pull: true },
                  },
                  {
                    full_name: "team/readonly",
                    archived: false,
                    has_issues: true,
                    open_issues_count: 5,
                    permissions: { push: false, admin: false, pull: true },
                  },
                  {
                    full_name: "team/archived",
                    archived: true,
                    has_issues: true,
                    permissions: { push: true, admin: true, pull: true },
                  },
                  {
                    full_name: "team/ext-tracker",
                    archived: false,
                    has_issues: true,
                    external_tracker: { external_tracker_url: "https://jira.example.com/{index}" },
                    permissions: { push: true, admin: true, pull: true },
                  },
                ],
                {
                  link: '<https://git.corp.internal:8443/api/v1/user/repos?limit=50&page=2>; rel="next"',
                },
              );
            }
            if (req.path.includes("/user/repos?limit=50&page=2")) {
              return jsonResponse([
                {
                  full_name: "team/cli",
                  archived: false,
                  has_issues: true,
                  open_issues_count: 0,
                  permissions: { admin: true, push: true, pull: true },
                },
              ]);
            }
            if (req.path === "/repos/org/workspace-extra") {
              return jsonResponse({
                full_name: "org/workspace-extra",
                archived: false,
                has_issues: true,
                open_issues_count: 1,
                permissions: { push: true, admin: false, pull: true },
              });
            }
            return Effect.fail(
              new GiteaApiError({ operation: "test", detail: "404", status: 404 }),
            );
          },
        });

        const provider = yield* GiteaIssueProvider.make().pipe(
          Effect.provideService(GiteaApi, api),
        );
        const containers = yield* provider.discoverMaintainedContainers({
          cwd: "/repo",
          host: "git.corp.internal:8443",
          workspaceContainers: ["team/app", "org/workspace-extra", "org/missing"],
        });

        assert.deepStrictEqual(
          containers.map((c) => ({
            host: c.host,
            container: c.container,
            openIssueCount: c.openIssueCount,
          })),
          [
            { host: "git.corp.internal:8443", container: "team/app", openIssueCount: 2 },
            { host: "git.corp.internal:8443", container: "team/cli", openIssueCount: 0 },
            { host: "git.corp.internal:8443", container: "org/workspace-extra", openIssueCount: 1 },
          ],
        );
      }),
  );

  it.effect(
    "uses repository endpoint for container-scoped authored lists and scans pages to sort by updated",
    () =>
      Effect.gen(function* () {
        const { api, requests } = makeStubGiteaApi({
          onRequest: (req) => {
            if (req.path === "/user") {
              return jsonResponse({ login: "alice" });
            }
            if (req.path.startsWith("/repos/team/app/issues?") && req.path.includes("page=1")) {
              return jsonResponse(
                [
                  {
                    number: 20,
                    title: "Created recently, updated yesterday",
                    state: "open",
                    user: { login: "alice" },
                    created_at: "2026-12-08T10:00:00Z",
                    updated_at: "2026-12-08T10:00:00Z",
                  },
                  {
                    number: 19,
                    title: "PR that must be excluded",
                    state: "open",
                    user: { login: "alice" },
                    created_at: "2026-12-08T09:00:00Z",
                    updated_at: "2026-12-08T15:00:00Z",
                    pull_request: { merged: false },
                  },
                ],
                {
                  link: '<https://codeberg.org/api/v1/repos/team/app/issues?type=issues&state=open&limit=50&page=2>; rel="next"',
                },
              );
            }
            if (req.path.includes("/repos/team/app/issues?") && req.path.includes("page=2")) {
              return jsonResponse([
                {
                  number: 2,
                  title: "Old issue updated today",
                  state: "open",
                  user: { login: "alice" },
                  created_at: "2026-01-01T10:00:00Z",
                  updated_at: "2026-12-09T01:00:00Z",
                },
              ]);
            }
            return jsonResponse([]);
          },
        });

        const provider = yield* GiteaIssueProvider.make().pipe(
          Effect.provideService(GiteaApi, api),
        );
        const page = yield* provider.listIssues({
          cwd: "/repo",
          host: "codeberg.org",
          scope: "authored",
          state: "open",
          container: "team/app",
          sort: "updated",
          limit: 1,
        });

        // Must never hit /repos/issues/search when container is set (Gitea ignores `repo`).
        assert.isFalse(requests.some((r) => r.path.startsWith("/repos/issues/search")));
        // Older issue from upstream page 2 updated today MUST appear first on page 1.
        assert.deepStrictEqual(
          page.items.map((item) => item.number),
          [2],
        );
        assert.isNotNull(page.nextCursor);

        const page2 = yield* provider.listIssues({
          cwd: "/repo",
          host: "codeberg.org",
          scope: "authored",
          state: "open",
          container: "team/app",
          sort: "updated",
          limit: 1,
          cursor: page.nextCursor,
        });
        assert.deepStrictEqual(
          page2.items.map((item) => item.number),
          [20],
        );
        assert.isNull(page2.nextCursor);
      }),
  );

  it.effect(
    "rejects pull request numbers across detail, comments, and every indexed issue write",
    () =>
      Effect.gen(function* () {
        const { api, requests } = makeStubGiteaApi({
          onRequest: (req) => {
            if (req.method === "GET" && req.path === "/repos/team/app/issues/42") {
              return jsonResponse({
                number: 42,
                title: "Actually a PR",
                state: "open",
                pull_request: { merged: false },
              });
            }
            return jsonResponse({});
          },
        });

        const provider = yield* GiteaIssueProvider.make().pipe(
          Effect.provideService(GiteaApi, api),
        );
        const base = { cwd: "/repo", host: "codeberg.org", container: "team/app", number: 42 };

        const detailErr = yield* provider.getIssue(base).pipe(Effect.flip);
        assert.strictEqual(detailErr.reason, "not-found");

        const stateErr = yield* provider.setState({ ...base, state: "closed" }).pipe(Effect.flip);
        assert.strictEqual(stateErr.reason, "not-found");

        const commentErr = yield* provider.comment({ ...base, body: "hi" }).pipe(Effect.flip);
        assert.strictEqual(commentErr.reason, "not-found");

        const updateErr = yield* provider.updateIssue({ ...base, title: "new" }).pipe(Effect.flip);
        assert.strictEqual(updateErr.reason, "not-found");

        const reactErr = yield* provider
          .setReaction({ ...base, content: "thumbs-up", reacted: true })
          .pipe(Effect.flip);
        assert.strictEqual(reactErr.reason, "not-found");

        // Zero write requests were ever sent for the pull request number.
        assert.isFalse(requests.some((r) => r.method !== "GET"));
      }),
  );

  it.effect(
    "slices unpaginated Gitea 1.24 comments locally and aggregates multi-page issue reactions",
    () =>
      Effect.gen(function* () {
        const { api } = makeStubGiteaApi({
          onRequest: (req) => {
            if (req.path === "/user") return jsonResponse({ login: "alice" });
            if (req.path === "/repos/team/app/issues/5") {
              return jsonResponse({
                number: 5,
                title: "Lots of comments",
                state: "open",
                user: { login: "alice" },
                created_at: "2026-12-01T10:00:00Z",
                updated_at: "2026-12-01T10:00:00Z",
              });
            }
            if (req.path === "/repos/team/app") {
              return jsonResponse({
                full_name: "team/app",
                has_issues: true,
                permissions: { push: true },
              });
            }
            if (req.path.startsWith("/repos/team/app/issues/5/comments")) {
              // Simulate Gitea 1.24 ignoring limit=2 and returning all 3 comments every time.
              return jsonResponse([
                { id: 1, body: "c1", created_at: "2026-12-01T11:00:00Z", user: { login: "alice" } },
                { id: 2, body: "c2", created_at: "2026-12-01T12:00:00Z", user: { login: "bob" } },
                { id: 3, body: "c3", created_at: "2026-12-01T13:00:00Z", user: { login: "carol" } },
              ]);
            }
            if (req.path === "/repos/team/app/issues/5/reactions?limit=50&page=1") {
              return jsonResponse([{ content: "+1", user: { login: "bob" } }], {
                link: '<https://codeberg.org/api/v1/repos/team/app/issues/5/reactions?limit=50&page=2>; rel="next"',
              });
            }
            if (
              req.path.includes("/repos/team/app/issues/5/reactions") &&
              req.path.includes("page=2")
            ) {
              return jsonResponse([{ content: "+1", user: { login: "alice" } }]);
            }
            return jsonResponse([]);
          },
        });

        const provider = yield* GiteaIssueProvider.make().pipe(
          Effect.provideService(GiteaApi, api),
        );
        const detail = yield* provider.getIssue({
          cwd: "/repo",
          host: "codeberg.org",
          container: "team/app",
          number: 5,
        });
        assert.deepStrictEqual(detail.reactions, [
          { content: "thumbs-up", count: 2, viewerReacted: true },
        ]);

        const page1 = yield* provider.listComments({
          cwd: "/repo",
          host: "codeberg.org",
          container: "team/app",
          number: 5,
          limit: 2,
        });
        assert.deepStrictEqual(
          page1.comments.map((c) => c.id),
          ["1", "2"],
        );
        assert.strictEqual(page1.hasMore, true);
        assert.strictEqual(page1.nextCursor, "offset:2");

        const page2 = yield* provider.listComments({
          cwd: "/repo",
          host: "codeberg.org",
          container: "team/app",
          number: 5,
          limit: 2,
          cursor: page1.nextCursor!,
        });
        assert.deepStrictEqual(
          page2.comments.map((c) => c.id),
          ["3"],
        );
        assert.strictEqual(page2.hasMore, false);
        assert.isNull(page2.nextCursor);
      }),
  );

  it.effect(
    "resolves label IDs on create/update, reports partial label failure, and checks comment ownership",
    () =>
      Effect.gen(function* () {
        let failPutLabels = false;
        const { api, requests } = makeStubGiteaApi({
          onRequest: (req) => {
            if (req.method === "GET" && req.path === "/repos/team/app") {
              return jsonResponse({
                full_name: "team/app",
                has_issues: true,
                permissions: { push: true },
              });
            }
            if (req.method === "GET" && req.path === "/repos/team/app/issues/9") {
              return jsonResponse({ number: 9, title: "Target", state: "open" });
            }
            if (req.method === "GET" && req.path.startsWith("/repos/team/app/labels")) {
              return jsonResponse([{ id: 10, name: "bug", color: "d73a4a" }]);
            }
            if (req.method === "GET" && req.path.startsWith("/orgs/team/labels")) {
              return jsonResponse([{ id: 20, name: "org-only", color: "0e8a16" }]);
            }
            if (req.method === "POST" && req.path === "/repos/team/app/issues") {
              return jsonResponse({
                number: 9,
                title: "Created",
                state: "open",
                html_url: "https://codeberg.org/team/app/issues/9",
              });
            }
            if (req.method === "PATCH" && req.path === "/repos/team/app/issues/9") {
              return jsonResponse({ number: 9, title: "Updated", state: "open" });
            }
            if (req.method === "PUT" && req.path === "/repos/team/app/issues/9/labels") {
              if (failPutLabels) {
                return Effect.fail(
                  new GiteaApiError({ operation: "putLabels", detail: "500 boom", status: 500 }),
                );
              }
              return jsonResponse([]);
            }
            if (req.method === "GET" && req.path === "/repos/team/app/issues/comments/777") {
              return jsonResponse({
                id: 777,
                body: "belongs to issue 10, not 9",
                issue_url: "https://codeberg.org/api/v1/repos/team/app/issues/10",
                pull_request_url: "",
              });
            }
            if (req.method === "GET" && req.path === "/repos/team/app/issues/comments/888") {
              return Effect.succeed({ status: 204, body: "", headers: {} });
            }
            return jsonResponse({});
          },
        });

        const provider = yield* GiteaIssueProvider.make().pipe(
          Effect.provideService(GiteaApi, api),
        );

        const created = yield* provider.createIssue({
          cwd: "/repo",
          host: "codeberg.org",
          container: "team/app",
          title: "Created",
          labels: ["bug", "org-only"],
          assignees: ["alice"],
        });
        assert.strictEqual(created.number, 9);
        const postReq = requests.find(
          (r) => r.method === "POST" && r.path === "/repos/team/app/issues",
        );
        assert.deepStrictEqual(JSON.parse(String(postReq?.body)), {
          title: "Created",
          labels: [10, 20],
          assignees: ["alice"],
        });

        // Unknown label fails BEFORE PATCH is sent.
        const unknownLabelErr = yield* provider
          .updateIssue({
            cwd: "/repo",
            host: "codeberg.org",
            container: "team/app",
            number: 9,
            title: "Should not patch",
            labels: ["does-not-exist"],
          })
          .pipe(Effect.flip);
        assert.strictEqual(unknownLabelErr.reason, "not-found");
        assert.isFalse(requests.some((r) => r.method === "PATCH"));

        // Partial update error when PATCH succeeds and PUT labels fails.
        failPutLabels = true;
        const partialErr = yield* provider
          .updateIssue({
            cwd: "/repo",
            host: "codeberg.org",
            container: "team/app",
            number: 9,
            title: "Updated",
            assignees: [],
            labels: [],
          })
          .pipe(Effect.flip);
        assert.include(partialErr.detail, "Updated issue details, but updating labels failed");
        const patchReq = requests.find((r) => r.method === "PATCH");
        assert.deepStrictEqual(JSON.parse(String(patchReq?.body)), {
          title: "Updated",
          assignees: [],
        });

        // Comment belonging to another issue in the same repo is rejected before PATCH/reaction.
        const wrongIssueErr = yield* provider
          .updateComment({
            cwd: "/repo",
            host: "codeberg.org",
            container: "team/app",
            number: 9,
            commentId: "777",
            body: "hijack",
          })
          .pipe(Effect.flip);
        assert.strictEqual(wrongIssueErr.reason, "not-found");

        // HTTP 204 non-ordinary comment is rejected before reaction write.
        const nonOrdinaryErr = yield* provider
          .setReaction({
            cwd: "/repo",
            host: "codeberg.org",
            container: "team/app",
            number: 9,
            subjectId: "888",
            content: "heart",
            reacted: true,
          })
          .pipe(Effect.flip);
        assert.strictEqual(nonOrdinaryErr.reason, "not-found");
        assert.isFalse(
          requests.some((r) => r.path.includes("/comments/777") && r.method !== "GET"),
        );
        assert.isFalse(
          requests.some((r) => r.path.includes("/comments/888") && r.method !== "GET"),
        );
      }),
  );

  it.effect(
    "fails instead of reporting silent success when unknown-permission create drops requested labels",
    () =>
      Effect.gen(function* () {
        const { api } = makeStubGiteaApi({
          onRequest: (req) => {
            if (req.method === "GET" && req.path === "/repos/team/app") {
              // Permissions omitted -> writeAccess === "unknown".
              return jsonResponse({ full_name: "team/app", has_issues: true });
            }
            if (req.method === "GET" && req.path.startsWith("/repos/team/app/labels")) {
              return jsonResponse([{ id: 10, name: "bug", color: "d73a4a" }]);
            }
            if (req.method === "GET" && req.path.startsWith("/orgs/team/labels")) {
              return Effect.fail(
                new GiteaApiError({ operation: "orgLabels", detail: "404", status: 404 }),
              );
            }
            if (req.method === "POST" && req.path === "/repos/team/app/issues") {
              // Simulate Gitea silently dropping labels when caller lacks write access.
              return jsonResponse({
                number: 15,
                title: "Dropped labels",
                state: "open",
                labels: [],
                assignees: [],
                html_url: "https://codeberg.org/team/app/issues/15",
              });
            }
            return jsonResponse({});
          },
        });

        const provider = yield* GiteaIssueProvider.make().pipe(
          Effect.provideService(GiteaApi, api),
        );
        const err = yield* provider
          .createIssue({
            cwd: "/repo",
            host: "codeberg.org",
            container: "team/app",
            title: "Dropped labels",
            labels: ["bug"],
          })
          .pipe(Effect.flip);
        assert.include(err.detail, "did not apply requested labels or assignees");
      }),
  );
});
