import { assert, it, vi } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { ServerSecretStore } from "../auth/Services/ServerSecretStore.ts";
import * as BitbucketApi from "./BitbucketApi.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import type * as VcsDriver from "../vcs/VcsDriver.ts";

const bitbucketPullRequest = {
  id: 42,
  title: "Add Bitbucket provider",
  state: "OPEN",
  updated_on: "2026-01-02T00:00:00.000Z",
  links: {
    html: {
      href: "https://bitbucket.org/pingdotgg/t3code/pull-requests/42",
    },
  },
  source: {
    branch: { name: "feature/source-control" },
    repository: {
      full_name: "octocat/t3code",
      workspace: { slug: "octocat" },
    },
  },
  destination: {
    branch: { name: "main" },
    repository: {
      full_name: "pingdotgg/t3code",
      workspace: { slug: "pingdotgg" },
    },
  },
};

const repositoryJson = {
  full_name: "pingdotgg/t3code",
  links: {
    html: { href: "https://bitbucket.org/pingdotgg/t3code" },
    clone: [
      { name: "https", href: "https://bitbucket.org/pingdotgg/t3code.git" },
      { name: "ssh", href: "git@bitbucket.org:pingdotgg/t3code.git" },
    ],
  },
  mainbranch: { name: "main" },
};

function makeLayer(input: {
  readonly response: (request: HttpClientRequest.HttpClientRequest) => Response;
  readonly git?: Partial<GitVcsDriver.GitVcsDriverShape>;
  readonly remotes?: ReadonlyArray<{ readonly name: string; readonly url: string }>;
  readonly env?: Record<string, string>;
  readonly secretStore?: Map<string, Uint8Array>;
}) {
  const execute = vi.fn((request: HttpClientRequest.HttpClientRequest) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, input.response(request))),
  );
  const gitMock = {
    readConfigValue: vi.fn<GitVcsDriver.GitVcsDriverShape["readConfigValue"]>(() =>
      Effect.succeed<string | null>("git@bitbucket.org:pingdotgg/t3code.git"),
    ),
    resolvePrimaryRemoteName: vi.fn<GitVcsDriver.GitVcsDriverShape["resolvePrimaryRemoteName"]>(
      () => Effect.succeed("origin"),
    ),
    ensureRemote: vi.fn<GitVcsDriver.GitVcsDriverShape["ensureRemote"]>(() =>
      Effect.succeed("octocat"),
    ),
    fetchRemoteBranch: vi.fn<GitVcsDriver.GitVcsDriverShape["fetchRemoteBranch"]>(
      () => Effect.void,
    ),
    fetchRemoteTrackingBranch: vi.fn<GitVcsDriver.GitVcsDriverShape["fetchRemoteTrackingBranch"]>(
      () => Effect.void,
    ),
    setBranchUpstream: vi.fn<GitVcsDriver.GitVcsDriverShape["setBranchUpstream"]>(
      () => Effect.void,
    ),
    switchRef: vi.fn<GitVcsDriver.GitVcsDriverShape["switchRef"]>((request) =>
      Effect.succeed({ refName: request.refName }),
    ),
    listLocalBranchNames: vi.fn<GitVcsDriver.GitVcsDriverShape["listLocalBranchNames"]>(() =>
      Effect.succeed([]),
    ),
  };
  const git = {
    ...gitMock,
    ...input.git,
  } satisfies Partial<GitVcsDriver.GitVcsDriverShape>;

  const driver = {
    listRemotes: () =>
      Effect.succeed({
        remotes: (
          input.remotes ?? [{ name: "origin", url: "git@bitbucket.org:pingdotgg/t3code.git" }]
        ).map((remote) => ({
          ...remote,
          pushUrl: Option.none(),
          isPrimary: remote.name === "origin",
        })),
        freshness: {
          source: "live-local" as const,
          observedAt: DateTime.makeUnsafe("1970-01-01T00:00:00.000Z"),
          expiresAt: Option.none(),
        },
      }),
  } satisfies Partial<VcsDriver.VcsDriverShape>;

  const secretStoreLayer =
    input.secretStore === undefined
      ? Layer.empty
      : Layer.succeed(ServerSecretStore, {
          get: (name) => Effect.sync(() => input.secretStore?.get(name) ?? null),
          set: (name, value) =>
            Effect.sync(() => {
              input.secretStore?.set(name, Uint8Array.from(value));
            }),
          getOrCreateRandom: (name, bytes) =>
            Effect.sync(() => {
              const existing = input.secretStore?.get(name);
              if (existing) return existing;
              const created = new Uint8Array(bytes);
              input.secretStore?.set(name, created);
              return created;
            }),
          remove: (name) =>
            Effect.sync(() => {
              input.secretStore?.delete(name);
            }),
          list: (prefix) =>
            Effect.succeed(
              [...(input.secretStore?.keys() ?? [])].filter((name) => name.startsWith(prefix)),
            ),
        });

  const layer = BitbucketApi.layer.pipe(
    Layer.provide(secretStoreLayer),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => execute(request)),
      ),
    ),
    Layer.provide(
      Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
        resolve: () =>
          Effect.succeed({
            kind: "git",
            repository: {
              kind: "git",
              rootPath: "/repo",
              metadataPath: null,
              freshness: {
                source: "live-local" as const,
                observedAt: DateTime.makeUnsafe("1970-01-01T00:00:00.000Z"),
                expiresAt: Option.none(),
              },
            },
            driver: driver as unknown as VcsDriver.VcsDriverShape,
          }),
      }),
    ),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)(git)),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: input.env ?? {
            THREADLINES_BITBUCKET_API_BASE_URL: "https://api.test.local/2.0",
            THREADLINES_BITBUCKET_EMAIL: "user@example.com",
            THREADLINES_BITBUCKET_API_TOKEN: "token",
          },
        }),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

  return { execute, git: gitMock, layer };
}

it.effect(
  "refuses to send self-hosted Bitbucket remotes to Bitbucket Cloud even with a Cloud upstream",
  () => {
    const { execute, layer } = makeLayer({
      env: {
        THREADLINES_BITBUCKET_EMAIL: "user@example.com",
        THREADLINES_BITBUCKET_API_TOKEN: "token",
      },
      remotes: [
        { name: "origin", url: "git@bitbucket.corp.internal:pingdotgg/t3code.git" },
        { name: "upstream", url: "git@bitbucket.org:pingdotgg/t3code.git" },
      ],
      response: () => Response.json(bitbucketPullRequest),
    });

    return Effect.gen(function* () {
      const bitbucket = yield* BitbucketApi.BitbucketApi;
      const error = yield* bitbucket
        .getPullRequest({
          cwd: "/repo",
          context: {
            provider: {
              kind: "bitbucket",
              name: "Bitbucket Self-Hosted",
              baseUrl: "https://bitbucket.corp.internal",
            },
            remoteName: "origin",
            remoteUrl: "git@bitbucket.corp.internal:pingdotgg/t3code.git",
          },
          reference: "42",
        })
        .pipe(Effect.flip);

      assert.strictEqual(error.operation, "resolveRepository");
      assert.strictEqual(execute.mock.calls.length, 0);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "refuses off-origin and protocol-relative URLs in request without sending credentials",
  () => {
    const { execute, layer } = makeLayer({
      response: () => Response.json({ ok: true }),
    });

    return Effect.gen(function* () {
      const bitbucket = yield* BitbucketApi.BitbucketApi;
      const offOrigin = yield* Effect.result(
        bitbucket.request({
          method: "GET",
          path: "https://evil.example/2.0/repositories?page=2",
        }),
      );
      const protocolRelative = yield* Effect.result(
        bitbucket.request({
          method: "GET",
          path: "//evil.example/2.0/repositories",
        }),
      );

      assert.strictEqual(offOrigin._tag, "Failure");
      assert.strictEqual(protocolRelative._tag, "Failure");
      assert.strictEqual(execute.mock.calls.length, 0);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "saves, probes, uses, and clears Bitbucket credentials in ServerSecretStore without restarting",
  () => {
    const secrets = new Map<string, Uint8Array>();
    const { execute, layer } = makeLayer({
      env: { THREADLINES_BITBUCKET_API_BASE_URL: "https://api.test.local/2.0" },
      secretStore: secrets,
      response: (request) => {
        const auth = request.headers["authorization"] ?? "";
        if (
          request.url.endsWith("/user") &&
          auth === `Basic ${Buffer.from("dev@example.com:good-api-token").toString("base64")}`
        ) {
          return Response.json({ username: "bb-dev" });
        }
        if (request.url.endsWith("/user") && auth === "Bearer workspace-token") {
          return new Response("forbidden", { status: 403 });
        }
        if (request.url.endsWith("/workspaces?pagelen=1") && auth === "Bearer workspace-token") {
          return Response.json({ values: [{ slug: "acme" }] });
        }
        if (request.url.endsWith("/user") && auth === "Bearer double-403-token") {
          return new Response("forbidden", { status: 403 });
        }
        if (request.url.endsWith("/workspaces?pagelen=1") && auth === "Bearer double-403-token") {
          return new Response("forbidden", { status: 403 });
        }
        if (
          request.url.endsWith("/repositories/acme/private-repo") &&
          auth === "Bearer repo-token"
        ) {
          return Response.json({ ...repositoryJson, is_private: true });
        }
        if (
          request.url.endsWith("/repositories/acme/public-repo") &&
          auth === "Bearer public-repo-token"
        ) {
          return Response.json({ ...repositoryJson, is_private: false });
        }
        if (request.url.endsWith("/user") && auth === "Bearer public-repo-token") {
          return new Response("forbidden", { status: 403 });
        }
        if (request.url.endsWith("/workspaces?pagelen=1") && auth === "Bearer public-repo-token") {
          return new Response("forbidden", { status: 403 });
        }
        if (
          request.url.endsWith("/user") &&
          auth === `Basic ${Buffer.from("dev@example.com:html-proxy").toString("base64")}`
        ) {
          return new Response("<html><body>Captive Portal</body></html>", {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        }
        if (request.url.endsWith("/user") && auth === "Bearer redirect-token") {
          return new Response(null, {
            status: 302,
            headers: { location: "https://evil.example/2.0/user" },
          });
        }
        if (request.url.endsWith("/user") && auth === "Bearer repo-token") {
          return new Response("forbidden", { status: 403 });
        }
        if (request.url.endsWith("/workspaces?pagelen=1") && auth === "Bearer repo-token") {
          return new Response("forbidden", { status: 403 });
        }
        return new Response("upstream secret text", { status: 401 });
      },
    });

    return Effect.gen(function* () {
      const bitbucket = yield* BitbucketApi.BitbucketApi;

      // Initially unconfigured: no network request is wasted on /user.
      const initial = yield* bitbucket.probeAuth;
      assert.strictEqual(initial.status, "unauthenticated");
      assert.strictEqual(execute.mock.calls.length, 0);

      // Save Email + API token.
      const savedApiToken = yield* bitbucket.saveCredentials({
        authType: "api-token",
        email: "dev@example.com",
        apiToken: "good-api-token",
      });
      assert.strictEqual(savedApiToken.status, "authenticated");
      assert.deepStrictEqual(savedApiToken.account, Option.some("bb-dev"));
      assert.strictEqual(secrets.has(BitbucketApi.BITBUCKET_CREDENTIALS_SECRET_KEY), true);

      // Double-403 without a repository slug fails and preserves the existing saved credential.
      const inconclusive = yield* Effect.result(
        bitbucket.saveCredentials({
          authType: "access-token",
          accessToken: "double-403-token",
        }),
      );
      assert.strictEqual(inconclusive._tag, "Failure");
      const stillValid = yield* bitbucket.probeAuth;
      assert.strictEqual(stillValid.status, "authenticated");
      assert.deepStrictEqual(stillValid.account, Option.some("bb-dev"));

      // Invalid token fails with fixed safe diagnostic (never echoing upstream body).
      const rejected = yield* Effect.result(
        bitbucket.saveCredentials({
          authType: "access-token",
          accessToken: "bad-token",
        }),
      );
      assert.strictEqual(rejected._tag, "Failure");
      if (rejected._tag === "Failure") {
        assert.notMatch(rejected.failure.detail, /upstream secret text/);
      }

      // HTML proxy 200, redirects, and public repositories must fail without overwriting the saved credential.
      const htmlProxy = yield* Effect.result(
        bitbucket.saveCredentials({
          authType: "api-token",
          email: "dev@example.com",
          apiToken: "html-proxy",
        }),
      );
      assert.strictEqual(htmlProxy._tag, "Failure");

      const redirected = yield* Effect.result(
        bitbucket.saveCredentials({
          authType: "access-token",
          accessToken: "redirect-token",
        }),
      );
      assert.strictEqual(redirected._tag, "Failure");

      const publicRepoRejected = yield* Effect.result(
        bitbucket.saveCredentials({
          authType: "access-token",
          accessToken: "public-repo-token",
          repository: "acme/public-repo",
        }),
      );
      assert.strictEqual(publicRepoRejected._tag, "Failure");

      const stillValidAfterRejects = yield* bitbucket.probeAuth;
      assert.strictEqual(stillValidAfterRejects.status, "authenticated");
      assert.deepStrictEqual(stillValidAfterRejects.account, Option.some("bb-dev"));

      // Workspace access token verifies via /workspaces?pagelen=1.
      const savedWorkspaceToken = yield* bitbucket.saveCredentials({
        authType: "access-token",
        accessToken: "workspace-token",
      });
      assert.strictEqual(savedWorkspaceToken.status, "authenticated");
      assert.strictEqual(savedWorkspaceToken.accounts?.[0]?.authType, "access-token");

      // Repository-scoped access token verifies via the specified repository.
      const savedRepoToken = yield* bitbucket.saveCredentials({
        authType: "access-token",
        accessToken: "repo-token",
        repository: "acme/private-repo",
      });
      assert.strictEqual(savedRepoToken.status, "authenticated");

      // Clear removes saved credentials immediately.
      const cleared = yield* bitbucket.clearCredentials;
      assert.strictEqual(cleared.status, "unauthenticated");
      assert.strictEqual(secrets.has(BitbucketApi.BITBUCKET_CREDENTIALS_SECRET_KEY), false);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("refuses saving or clearing credentials when Bitbucket env vars are set", () => {
  const secrets = new Map<string, Uint8Array>();
  const { layer } = makeLayer({
    secretStore: secrets,
    response: () => Response.json({ username: "env-user" }),
  });

  return Effect.gen(function* () {
    const bitbucket = yield* BitbucketApi.BitbucketApi;
    const saveResult = yield* Effect.result(
      bitbucket.saveCredentials({
        authType: "api-token",
        email: "dev@example.com",
        apiToken: "token",
      }),
    );
    const clearResult = yield* Effect.result(bitbucket.clearCredentials);
    assert.strictEqual(saveResult._tag, "Failure");
    assert.strictEqual(clearResult._tag, "Failure");
    assert.strictEqual(secrets.size, 0);
  }).pipe(Effect.provide(layer));
});

it.effect("disables automatic redirects on Bitbucket fetch requests", () => {
  const seenInits: Array<globalThis.RequestInit | undefined> = [];
  const fetchLayer = FetchHttpClient.layer.pipe(
    Layer.provide(
      Layer.succeed(FetchHttpClient.Fetch, (async (_input, init) => {
        seenInits.push(init);
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.example/2.0/user" },
        });
      }) as typeof globalThis.fetch),
    ),
  );
  const baseLayer = Layer.mergeAll(
    NodeServices.layer,
    fetchLayer,
    Layer.succeed(GitVcsDriver.GitVcsDriver, {
      listRemotes: () => Effect.succeed({ remotes: [] }),
    } as unknown as GitVcsDriver.GitVcsDriverShape),
    Layer.succeed(VcsDriverRegistry.VcsDriverRegistry, {
      resolve: () => Effect.die("unused"),
    } as unknown as VcsDriverRegistry.VcsDriverRegistryShape),
    Layer.succeed(ServerSecretStore, {
      get: () => Effect.succeed(null),
      set: () => Effect.void,
      getOrCreateRandom: () => Effect.succeed(new Uint8Array(32)),
      remove: () => Effect.void,
      list: () => Effect.succeed([]),
    }),
  );
  const layer = BitbucketApi.layer.pipe(
    Layer.provide(baseLayer),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: { THREADLINES_BITBUCKET_API_BASE_URL: "https://api.test.local/2.0" },
        }),
      ),
    ),
  );

  return Effect.gen(function* () {
    const bitbucket = yield* BitbucketApi.BitbucketApi;
    const result = yield* Effect.result(
      bitbucket.saveCredentials({
        authType: "api-token",
        email: "dev@example.com",
        apiToken: "secret-token",
      }),
    );
    assert.strictEqual(result._tag, "Failure");
    assert.strictEqual(seenInits[0]?.redirect, "manual");
  }).pipe(Effect.provide(layer));
});

it.effect(
  "lists Bitbucket repositories across workspaces, falls back to repo-scoped token, and samples merged PRs",
  () => {
    const makeTestLayer = (
      handler: (url: string) => Response,
      secretPayload: string | null = JSON.stringify({
        version: 1,
        authType: "api-token",
        email: "dev@example.com",
        apiToken: "tok",
      }),
    ) => {
      const fetchLayer = FetchHttpClient.layer.pipe(
        Layer.provide(
          Layer.succeed(FetchHttpClient.Fetch, (async (input) => {
            const url =
              typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            return handler(url);
          }) as typeof globalThis.fetch),
        ),
      );
      return BitbucketApi.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            fetchLayer,
            Layer.succeed(GitVcsDriver.GitVcsDriver, {
              listRemotes: () => Effect.succeed({ remotes: [] }),
            } as unknown as GitVcsDriver.GitVcsDriverShape),
            Layer.succeed(VcsDriverRegistry.VcsDriverRegistry, {
              resolve: () => Effect.die("unused"),
            } as unknown as VcsDriverRegistry.VcsDriverRegistryShape),
            Layer.succeed(ServerSecretStore, {
              get: () =>
                Effect.succeed(
                  secretPayload === null ? null : new TextEncoder().encode(secretPayload),
                ),
              set: () => Effect.void,
              getOrCreateRandom: () => Effect.succeed(new Uint8Array(32)),
              remove: () => Effect.void,
              list: () => Effect.succeed([]),
            }),
          ),
        ),
      );
    };

    return Effect.gen(function* () {
      const listed = yield* Effect.gen(function* () {
        const bitbucket = yield* BitbucketApi.BitbucketApi;
        return yield* bitbucket.listRepositories({ cwd: "/repo", limit: 10 });
      }).pipe(
        Effect.provide(
          makeTestLayer((url) => {
            if (url.includes("/workspaces")) {
              return new Response(JSON.stringify({ values: [{ slug: "acme" }] }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return new Response(
              JSON.stringify({
                values: [
                  {
                    full_name: "acme/older",
                    updated_on: "2026-01-01T00:00:00Z",
                    links: {
                      html: { href: "https://bitbucket.org/acme/older" },
                      clone: [
                        { name: "https", href: "https://bitbucket.org/acme/older.git" },
                        { name: "ssh", href: "git@bitbucket.org:acme/older.git" },
                      ],
                    },
                  },
                  {
                    full_name: "acme/newer",
                    updated_on: "2026-06-01T00:00:00Z",
                    links: {
                      html: { href: "https://bitbucket.org/acme/newer" },
                      clone: [
                        { name: "https", href: "https://bitbucket.org/acme/newer.git" },
                        { name: "ssh", href: "git@bitbucket.org:acme/newer.git" },
                      ],
                    },
                  },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }),
        ),
      );
      assert.deepStrictEqual(
        listed.map((repo) => repo.nameWithOwner),
        ["acme/newer", "acme/older"],
      );

      // Repo-scoped access token: /workspaces -> 403 falls back to saved repository slug.
      const scopedList = yield* Effect.gen(function* () {
        const bitbucket = yield* BitbucketApi.BitbucketApi;
        return yield* bitbucket.listRepositories({ cwd: "/repo", limit: 10 });
      }).pipe(
        Effect.provide(
          makeTestLayer(
            (url) => {
              if (url.includes("/workspaces")) {
                return new Response("forbidden", { status: 403 });
              }
              return new Response(
                JSON.stringify({
                  full_name: "acme/scoped",
                  links: {
                    html: { href: "https://bitbucket.org/acme/scoped" },
                    clone: [
                      { name: "https", href: "https://bitbucket.org/acme/scoped.git" },
                      { name: "ssh", href: "git@bitbucket.org:acme/scoped.git" },
                    ],
                  },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            },
            JSON.stringify({
              version: 1,
              authType: "access-token",
              accessToken: "repo-token",
              repository: "acme/scoped",
            }),
          ),
        ),
      );
      assert.deepStrictEqual(
        scopedList.map((repo) => repo.nameWithOwner),
        ["acme/scoped"],
      );

      // Samples merged PRs using context remote and filters non-user authors.
      const samples = yield* Effect.gen(function* () {
        const bitbucket = yield* BitbucketApi.BitbucketApi;
        return yield* bitbucket.listRecentMergedPullRequests({
          cwd: "/repo",
          context: {
            provider: {
              kind: "bitbucket",
              name: "Bitbucket",
              baseUrl: "https://bitbucket.org",
            },
            remoteName: "origin",
            remoteUrl: "git@bitbucket.org:acme/newer.git",
          },
          limit: 2,
        });
      }).pipe(
        Effect.provide(
          makeTestLayer(
            () =>
              new Response(
                JSON.stringify({
                  values: [
                    { title: "Bot bump", description: "auto", author: { type: "app" } },
                    {
                      title: "feat: bitbucket sample",
                      description: "Body",
                      author: { type: "user" },
                    },
                  ],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
          ),
        ),
      );
      assert.deepStrictEqual(samples, [{ title: "feat: bitbucket sample", body: "Body" }]);

      // Propagates an error when every workspace repository read fails instead of returning [].
      const failedList = yield* Effect.gen(function* () {
        const bitbucket = yield* BitbucketApi.BitbucketApi;
        return yield* bitbucket.listRepositories({ cwd: "/repo", limit: 10 });
      }).pipe(
        Effect.provide(
          makeTestLayer((url) => {
            if (url.includes("/workspaces")) {
              return new Response(JSON.stringify({ values: [{ slug: "acme" }] }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return new Response("Service Unavailable", { status: 503 });
          }),
        ),
        Effect.result,
      );
      assert.equal(failedList._tag, "Failure");
    });
  },
);

it.effect(
  "follows same-origin GET redirects, blocks cross-origin redirects, and returns Location on HTTP 202",
  () => {
    const requestedUrls: string[] = [];
    const { layer } = makeLayer({
      response: (request) => {
        requestedUrls.push(request.url);
        if (request.url.endsWith("/pullrequests/7/diffstat")) {
          return new Response("", {
            status: 302,
            headers: { location: "/2.0/repositories/pingdotgg/t3code/diffstat/abc..def" },
          });
        }
        if (request.url.endsWith("/diffstat/abc..def")) {
          return Response.json({ values: [{ lines_added: 3, lines_removed: 1 }] });
        }
        if (request.url.endsWith("/pullrequests/7/cross-origin")) {
          return new Response("", {
            status: 302,
            headers: { location: "https://evil.example/steal-auth" },
          });
        }
        if (request.url.endsWith("/pullrequests/7/merge")) {
          return new Response(JSON.stringify({ task_status: "PENDING" }), {
            status: 202,
            headers: {
              "content-type": "application/json",
              location:
                "https://api.test.local/2.0/repositories/pingdotgg/t3code/pullrequests/7/merge/task-status/t1",
            },
          });
        }
        return Response.json({});
      },
    });

    return Effect.gen(function* () {
      const bitbucket = yield* BitbucketApi.BitbucketApi;
      const redirected = yield* bitbucket.request({
        method: "GET",
        path: "/repositories/pingdotgg/t3code/pullrequests/7/diffstat",
      });
      assert.equal(redirected.status, 200);
      assert.include(redirected.body, '"lines_added":3');
      assert.deepStrictEqual(requestedUrls.slice(0, 2), [
        "https://api.test.local/2.0/repositories/pingdotgg/t3code/pullrequests/7/diffstat",
        "https://api.test.local/2.0/repositories/pingdotgg/t3code/diffstat/abc..def",
      ]);

      const blocked = yield* bitbucket
        .request({
          method: "GET",
          path: "/repositories/pingdotgg/t3code/pullrequests/7/cross-origin",
        })
        .pipe(Effect.flip);
      assert.include(blocked.detail, "different host");
      assert.equal(
        requestedUrls.some((url) => url.includes("evil.example")),
        false,
      );

      const accepted = yield* bitbucket.request({
        method: "POST",
        path: "/repositories/pingdotgg/t3code/pullrequests/7/merge",
        body: JSON.stringify({ merge_strategy: "squash" }),
      });
      assert.equal(accepted.status, 202);
      assert.equal(
        accepted.location,
        "https://api.test.local/2.0/repositories/pingdotgg/t3code/pullrequests/7/merge/task-status/t1",
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect("reads the end of a log from storage without taking the credentials there", () => {
  const { execute, layer } = makeLayer({
    response: (request) => {
      if (request.url.endsWith("/log")) {
        return new Response("", {
          status: 307,
          headers: { location: "https://storage.example/logs/1?signature=abc" },
        });
      }
      if (request.url.endsWith("/plain")) {
        return new Response("", { status: 302, headers: { location: "http://storage.example/" } });
      }
      if (request.url.endsWith("/expired")) {
        return new Response("", {
          status: 302,
          headers: { location: "https://storage.example/x" },
        });
      }
      if (request.url === "https://storage.example/x") {
        return new Response("<Error>AKIA-key</Error>", { status: 403 });
      }
      if (request.url.endsWith("/whole")) return new Response("0123456789");
      return new Response("the end", {
        status: 206,
        headers: { "content-range": "bytes 93-99/100" },
      });
    },
  });
  return Effect.gen(function* () {
    const bitbucket = yield* BitbucketApi.BitbucketApi;
    const read = (path: string) => bitbucket.readText({ path, maxBytes: 7 });

    assert.deepStrictEqual(yield* read("/log"), { text: "the end", truncated: true });
    const [first, second] = execute.mock.calls.map(([request]) => request.headers);
    assert.isDefined(first?.["authorization"]);
    assert.isUndefined(second?.["authorization"]);
    assert.strictEqual(second?.["range"], "bytes=-7");

    // A server that ignores the range sends everything, and only the end is kept.
    assert.deepStrictEqual(yield* read("/whole"), { text: "3456789", truncated: true });

    assert.include((yield* read("/plain").pipe(Effect.flip)).detail, "redirect");
    const expired = yield* read("/expired").pipe(Effect.flip);
    assert.isUndefined(expired.status);
    assert.notInclude(expired.detail, "AKIA");
  }).pipe(Effect.provide(layer));
});
