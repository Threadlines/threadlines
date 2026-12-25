import { assert, it, vi } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { ServerSecretStore } from "../auth/Services/ServerSecretStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type * as VcsDriver from "../vcs/VcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as GiteaApi from "./GiteaApi.ts";

const textEncoder = new TextEncoder();

function makeLayer(input: {
  readonly response: (request: HttpClientRequest.HttpClientRequest) => Response | Promise<Response>;
  readonly git?: Partial<GitVcsDriver.GitVcsDriverShape>;
  readonly remotes?: ReadonlyArray<{ readonly name: string; readonly url: string }>;
  readonly env?: Record<string, string>;
  readonly secretStore?: Map<string, Uint8Array>;
}) {
  const execute = vi.fn((request: HttpClientRequest.HttpClientRequest) =>
    Effect.promise(async () => HttpClientResponse.fromWeb(request, await input.response(request))),
  );

  const gitMock = {
    readConfigValue: vi.fn<GitVcsDriver.GitVcsDriverShape["readConfigValue"]>(() =>
      Effect.succeed<string | null>(input.remotes?.[0]?.url ?? "git@codeberg.org:alice/widget.git"),
    ),
    resolvePrimaryRemoteName: vi.fn<GitVcsDriver.GitVcsDriverShape["resolvePrimaryRemoteName"]>(
      () => Effect.succeed(input.remotes?.[0]?.name ?? "origin"),
    ),
    fetchPullRequestBranch: vi.fn<GitVcsDriver.GitVcsDriverShape["fetchPullRequestBranch"]>(
      () => Effect.void,
    ),
    switchRef: vi.fn<GitVcsDriver.GitVcsDriverShape["switchRef"]>((request) =>
      Effect.succeed({ refName: request.refName }),
    ),
    execute: vi.fn<GitVcsDriver.GitVcsDriverShape["execute"]>(() =>
      Effect.succeed({
        exitCode: 0 as never,
        stdout: "",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
      }),
    ),
    ensureRemote: vi.fn<GitVcsDriver.GitVcsDriverShape["ensureRemote"]>((request) =>
      Effect.succeed(request.preferredName),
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
          input.remotes ?? [{ name: "origin", url: "git@codeberg.org:alice/widget.git" }]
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

  const secrets = input.secretStore ?? new Map<string, Uint8Array>();
  const secretStoreLayer = Layer.succeed(ServerSecretStore, {
    get: (name) => Effect.sync(() => secrets.get(name) ?? null),
    set: (name, value) =>
      Effect.sync(() => {
        secrets.set(name, Uint8Array.from(value));
      }),
    getOrCreateRandom: (name, bytes) =>
      Effect.sync(() => {
        const existing = secrets.get(name);
        if (existing) return existing;
        const created = new Uint8Array(bytes);
        secrets.set(name, created);
        return created;
      }),
    remove: (name) =>
      Effect.sync(() => {
        secrets.delete(name);
      }),
    list: (prefix) => Effect.succeed([...secrets.keys()].filter((name) => name.startsWith(prefix))),
  });

  const layer = GiteaApi.layer.pipe(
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
          env: input.env ?? {},
        }),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

  return { execute, git: gitMock, secrets, layer };
}

function seedSecretHosts(
  hosts: ReadonlyArray<{
    readonly host: string;
    readonly token: string;
    readonly login?: string;
    readonly flavor?: "gitea" | "forgejo";
  }>,
): Map<string, Uint8Array> {
  return new Map([
    [
      GiteaApi.GITEA_CREDENTIALS_SECRET_KEY,
      textEncoder.encode(JSON.stringify({ version: 1, hosts })),
    ],
  ]);
}

it.effect("serializes concurrent multi-host token sign-ins and preserves exact authorities", () => {
  const secrets = new Map<string, Uint8Array>();
  const { layer } = makeLayer({
    secretStore: secrets,
    response: async (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/api/v1/user") {
        // Slightly stagger the first host so both sign-ins overlap if unserialized.
        if (url.host === "codeberg.org") {
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        return Response.json({
          login: url.host === "codeberg.org" ? "alice" : "corp-user",
        });
      }
      if (url.pathname === "/api/v1/version") {
        return Response.json({
          version: url.host === "codeberg.org" ? "10.0.1-forgejo" : "1.22.3",
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  return Effect.gen(function* () {
    const api = yield* GiteaApi.GiteaApi;

    // Sign in concurrently to two hosts, including a non-443 port and a *.visualstudio.com
    // authority (verifying exact authority storage with no Azure DevOps folding).
    const [first, second] = yield* Effect.all(
      [
        api.signInWithToken({ host: "codeberg.org", token: "tok-codeberg" }),
        api.signInWithToken({ host: "git.visualstudio.com:8443", token: "tok-vs" }),
      ],
      { concurrency: "unbounded" },
    );

    assert.strictEqual(first.host, "codeberg.org");
    assert.strictEqual(first.account, "alice");
    assert.strictEqual(second.host, "git.visualstudio.com:8443");
    assert.strictEqual(second.account, "corp-user");

    const auth = yield* api.probeAuth;
    assert.strictEqual(auth.status, "authenticated");
    assert.deepStrictEqual(
      auth.accounts?.map((entry) => ({
        host: entry.host,
        account: Option.getOrNull(entry.account),
        status: entry.status,
      })),
      [
        { host: "codeberg.org", account: "alice", status: "authenticated" },
        { host: "git.visualstudio.com:8443", account: "corp-user", status: "authenticated" },
      ],
    );

    yield* api.signOut({ host: "codeberg.org" });
    const afterSignOut = yield* api.probeAuth;
    assert.deepStrictEqual(
      afterSignOut.accounts?.map((entry) => entry.host),
      ["git.visualstudio.com:8443"],
    );
  }).pipe(Effect.provide(layer));
});

it.effect("keeps env-configured host read-only while coexisting with saved hosts", () => {
  const secrets = seedSecretHosts([
    { host: "codeberg.org", token: "tok-saved", login: "saved-user", flavor: "forgejo" },
  ]);
  const { layer } = makeLayer({
    secretStore: secrets,
    env: {
      THREADLINES_GITEA_HOST: "env.forge.internal",
      THREADLINES_GITEA_TOKEN: "tok-env",
    },
    response: (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/api/v1/user") {
        return Response.json({
          login: url.host === "env.forge.internal" ? "env-user" : "saved-user",
        });
      }
      if (url.pathname === "/api/v1/version") {
        return Response.json({ version: "1.22.0" });
      }
      return new Response("not found", { status: 404 });
    },
  });

  return Effect.gen(function* () {
    const api = yield* GiteaApi.GiteaApi;

    const auth = yield* api.probeAuth;
    assert.deepStrictEqual(
      auth.accounts?.map((entry) => ({ host: entry.host, source: entry.source })),
      [
        { host: "codeberg.org", source: "saved" },
        { host: "env.forge.internal", source: "env" },
      ],
    );

    const signOutEnv = yield* Effect.result(api.signOut({ host: "env.forge.internal" }));
    assert.strictEqual(signOutEnv._tag, "Failure");

    const overwriteEnv = yield* Effect.result(
      api.signInWithToken({ host: "env.forge.internal", token: "new-token" }),
    );
    assert.strictEqual(overwriteEnv._tag, "Failure");
  }).pipe(Effect.provide(layer));
});

it.effect("rejects redirects and cross-origin pagination Link headers", () => {
  const secrets = seedSecretHosts([{ host: "codeberg.org", token: "tok-secret" }]);
  let mode: "redirect" | "cross-origin-link" = "redirect";

  const { execute, layer } = makeLayer({
    secretStore: secrets,
    response: (request) => {
      const url = new URL(request.url);
      if (mode === "redirect") {
        return new Response("", {
          status: 302,
          headers: { location: "https://evil.example/steal" },
        });
      }
      if (url.pathname === "/api/v1/user/repos") {
        return Response.json(
          Array.from({ length: 50 }, (_, index) => ({
            full_name: `alice/repo-${index}`,
            html_url: `https://codeberg.org/alice/repo-${index}`,
            clone_url: `https://codeberg.org/alice/repo-${index}.git`,
            ssh_url: `git@codeberg.org:alice/repo-${index}.git`,
          })),
          {
            headers: {
              link: '<https://evil.example/api/v1/user/repos?page=2>; rel="next"',
            },
          },
        );
      }
      return new Response("not found", { status: 404 });
    },
  });

  return Effect.gen(function* () {
    const api = yield* GiteaApi.GiteaApi;

    const redirectResult = yield* Effect.result(
      api.getRepositoryCloneUrls({
        cwd: "/repo",
        host: "codeberg.org",
        repository: "alice/widget",
      }),
    );
    assert.strictEqual(redirectResult._tag, "Failure");
    assert.strictEqual(execute.mock.calls.length, 1);

    mode = "cross-origin-link";
    const crossOriginResult = yield* Effect.result(
      api.listRepositories({
        cwd: "/repo",
        host: "codeberg.org",
        limit: 100,
      }),
    );
    assert.strictEqual(crossOriginResult._tag, "Failure");
    // Must fail closed before sending any request to the cross-origin Link target.
    assert.strictEqual(execute.mock.calls.length, 2);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "paginates pull requests before applying limit so page-2 branch matches are found",
  () => {
    const secrets = seedSecretHosts([{ host: "codeberg.org", token: "tok-secret" }]);
    const { layer } = makeLayer({
      secretStore: secrets,
      remotes: [{ name: "origin", url: "https://codeberg.org/alice/widget.git" }],
      response: (request) => {
        const url = new URL(request.url);
        const page = url.searchParams.get("page") ?? "1";
        if (url.pathname === "/api/v1/repos/alice/widget/pulls" && page === "1") {
          const pageOne = Array.from({ length: 50 }, (_, index) => ({
            number: index + 100,
            title: `Unrelated #${index}`,
            state: "open",
            html_url: `https://codeberg.org/alice/widget/pulls/${index + 100}`,
            head: {
              ref: `other-branch-${index}`,
              repo: { full_name: "alice/widget", owner: { login: "alice" } },
            },
            base: {
              ref: "main",
              repo: { full_name: "alice/widget", owner: { login: "alice" } },
            },
          }));
          return Response.json(pageOne, {
            headers: {
              link: '<https://codeberg.org/api/v1/repos/alice/widget/pulls?state=open&limit=50&page=2>; rel="next"',
            },
          });
        }
        if (url.pathname === "/api/v1/repos/alice/widget/pulls" && page === "2") {
          return Response.json([
            {
              number: 42,
              title: "Target branch PR",
              state: "open",
              draft: false,
              html_url: "https://codeberg.org/alice/widget/pulls/42",
              head: {
                ref: "feat/target",
                repo: { full_name: "contributor/widget", owner: { login: "contributor" } },
              },
              base: {
                ref: "main",
                repo: { full_name: "alice/widget", owner: { login: "alice" } },
              },
            },
          ]);
        }
        return new Response("not found", { status: 404 });
      },
    });

    return Effect.gen(function* () {
      const api = yield* GiteaApi.GiteaApi;
      const matches = yield* api.listPullRequests({
        cwd: "/repo",
        headSelector: "contributor:feat/target",
        source: { owner: "contributor", refName: "feat/target" },
        state: "open",
        limit: 1,
      });
      assert.strictEqual(matches.length, 1);
      assert.strictEqual(matches[0]?.number, 42);
      assert.strictEqual(matches[0]?.isCrossRepository, true);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("closes the PR and fails when draft creation is not honored by the server", () => {
  const secrets = seedSecretHosts([{ host: "codeberg.org", token: "tok-secret" }]);
  const methods: Array<{
    readonly method: string;
    readonly pathname: string;
    readonly body: unknown;
  }> = [];

  const { layer } = makeLayer({
    secretStore: secrets,
    remotes: [{ name: "origin", url: "https://codeberg.org/alice/widget.git" }],
    response: async (request) => {
      const url = new URL(request.url);
      const rawBody =
        request.body._tag === "Uint8Array"
          ? new TextDecoder().decode(request.body.body)
          : undefined;
      const parsedBody = rawBody ? JSON.parse(rawBody) : null;
      methods.push({ method: request.method, pathname: url.pathname, body: parsedBody });

      if (request.method === "POST" && url.pathname === "/api/v1/repos/alice/widget/pulls") {
        return Response.json({
          number: 77,
          title: (parsedBody as { title?: string } | null)?.title ?? "",
          state: "open",
          draft: false,
          html_url: "https://codeberg.org/alice/widget/pulls/77",
          head: { ref: "feat/draft-test" },
          base: { ref: "main" },
        });
      }
      if (request.method === "PATCH" && url.pathname === "/api/v1/repos/alice/widget/pulls/77") {
        return Response.json({ number: 77, state: "closed" });
      }
      return new Response("not found", { status: 404 });
    },
  });

  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const bodyFile = yield* fs.makeTempFileScoped({ prefix: "gitea-pr-body-" });
    yield* fs.writeFileString(bodyFile, "Draft PR body");

    const api = yield* GiteaApi.GiteaApi;
    const outcome = yield* Effect.result(
      api.createPullRequest({
        cwd: "/repo",
        baseBranch: "main",
        headSelector: "feat/draft-test",
        title: "Add feature",
        bodyFile,
        draft: true,
      }),
    );

    assert.strictEqual(outcome._tag, "Failure");
    assert.deepStrictEqual(
      methods.map((entry) => [entry.method, entry.pathname]),
      [
        ["POST", "/api/v1/repos/alice/widget/pulls"],
        ["PATCH", "/api/v1/repos/alice/widget/pulls/77"],
      ],
    );
    assert.strictEqual((methods[0]?.body as { title?: string })?.title, "WIP: Add feature");
    assert.deepStrictEqual(methods[1]?.body, { state: "closed" });
  }).pipe(Effect.provide(layer));
});

it.effect(
  "routes createRepository to user vs org endpoints and rejects internal visibility",
  () => {
    const secrets = seedSecretHosts([
      { host: "codeberg.org", token: "tok-secret", login: "alice" },
    ]);
    const postPaths: Array<string> = [];

    const { layer } = makeLayer({
      secretStore: secrets,
      response: (request) => {
        const url = new URL(request.url);
        if (request.method === "POST") {
          postPaths.push(url.pathname);
          const owner = url.pathname.startsWith("/api/v1/orgs/") ? "my-org" : "alice";
          return Response.json({
            full_name: `${owner}/new-repo`,
            html_url: `https://codeberg.org/${owner}/new-repo`,
            clone_url: `https://codeberg.org/${owner}/new-repo.git`,
            ssh_url: `git@codeberg.org:${owner}/new-repo.git`,
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    return Effect.gen(function* () {
      const api = yield* GiteaApi.GiteaApi;

      const personal = yield* api.createRepository({
        cwd: "/repo",
        host: "codeberg.org",
        repository: "alice/new-repo",
        visibility: "private",
      });
      assert.strictEqual(personal.nameWithOwner, "alice/new-repo");

      const org = yield* api.createRepository({
        cwd: "/repo",
        host: "codeberg.org",
        repository: "my-org/new-repo",
        visibility: "public",
      });
      assert.strictEqual(org.nameWithOwner, "my-org/new-repo");

      const internalResult = yield* Effect.result(
        api.createRepository({
          cwd: "/repo",
          host: "codeberg.org",
          repository: "alice/internal-repo",
          visibility: "internal",
        }),
      );
      assert.strictEqual(internalResult._tag, "Failure");
      assert.deepStrictEqual(postPaths, ["/api/v1/user/repos", "/api/v1/orgs/my-org/repos"]);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("matches SSH custom-port remotes uniquely and rejects ambiguous multi-port hosts", () => {
  const singlePort: ReadonlyArray<GiteaApi.GiteaConfiguredHost> = [
    { host: "forge.corp.internal:8443", token: "t1", flavor: "forgejo", source: "saved" },
  ];
  assert.strictEqual(
    GiteaApi.matchConfiguredGiteaHost("ssh://git@forge.corp.internal:2222/team/app.git", singlePort)
      ?.host,
    "forge.corp.internal:8443",
  );
  assert.strictEqual(
    GiteaApi.matchConfiguredGiteaHost("https://forge.corp.internal:8443/team/app.git", singlePort)
      ?.host,
    "forge.corp.internal:8443",
  );
  assert.strictEqual(
    GiteaApi.matchConfiguredGiteaHost("https://forge.corp.internal/team/app.git", singlePort),
    null,
  );

  const ambiguousPorts: ReadonlyArray<GiteaApi.GiteaConfiguredHost> = [
    { host: "forge.corp.internal:8443", token: "t1", source: "saved" },
    { host: "forge.corp.internal:9443", token: "t2", source: "saved" },
  ];
  assert.strictEqual(
    GiteaApi.matchConfiguredGiteaHost(
      "ssh://git@forge.corp.internal:2222/team/app.git",
      ambiguousPorts,
    ),
    null,
  );

  return Effect.void;
});

it.effect(
  "checks out fork pull requests from the base repository remote via refs/pull/<n>/head",
  () => {
    const secrets = seedSecretHosts([{ host: "codeberg.org", token: "tok-secret" }]);
    const { git, layer } = makeLayer({
      secretStore: secrets,
      remotes: [
        { name: "origin", url: "git@codeberg.org:contributor/widget.git" },
        { name: "upstream", url: "git@codeberg.org:upstream/widget.git" },
      ],
      response: (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/v1/repos/upstream/widget/pulls/19") {
          return Response.json({
            number: 19,
            title: "Fork contribution",
            state: "open",
            html_url: "https://codeberg.org/upstream/widget/pulls/19",
            head: {
              ref: "fix/header",
              repo: { full_name: "other-fork/widget", owner: { login: "other-fork" } },
            },
            base: {
              ref: "main",
              repo: { full_name: "upstream/widget", owner: { login: "upstream" } },
            },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    return Effect.gen(function* () {
      const api = yield* GiteaApi.GiteaApi;
      yield* api.checkoutPullRequest({
        cwd: "/repo",
        reference: "https://codeberg.org/upstream/widget/pulls/19",
      });

      assert.strictEqual(git.fetchPullRequestBranch.mock.calls.length, 1);
      assert.deepStrictEqual(git.fetchPullRequestBranch.mock.calls[0]?.[0], {
        cwd: "/repo",
        prNumber: 19,
        branch: "pr-19-fix-header",
        remoteName: "upstream",
      });
      assert.strictEqual(git.switchRef.mock.calls.length, 1);
      assert.deepStrictEqual(git.switchRef.mock.calls[0]?.[0], {
        cwd: "/repo",
        refName: "pr-19-fix-header",
      });
    }).pipe(Effect.provide(layer));
  },
);

it.effect("does not overwrite existing saved PATs when secret storage cannot be decoded", () => {
  const corruptSecrets = new Map<string, Uint8Array>([
    [GiteaApi.GITEA_CREDENTIALS_SECRET_KEY, textEncoder.encode("{corrupt")],
  ]);
  const { layer } = makeLayer({
    secretStore: corruptSecrets,
    response: (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/api/v1/user") return Response.json({ login: "alice" });
      if (url.pathname === "/api/v1/version") return Response.json({ version: "1.22.0" });
      return new Response("not found", { status: 404 });
    },
  });

  return Effect.gen(function* () {
    const api = yield* GiteaApi.GiteaApi;
    const signInRes = yield* Effect.result(
      api.signInWithToken({ host: "codeberg.org", token: "tok-new" }),
    );
    assert.strictEqual(signInRes._tag, "Failure");
    const signOutRes = yield* Effect.result(api.signOut({ host: "codeberg.org" }));
    assert.strictEqual(signOutRes._tag, "Failure");
    // Corrupt record must remain untouched rather than overwritten or deleted.
    assert.strictEqual(
      new TextDecoder().decode(corruptSecrets.get(GiteaApi.GITEA_CREDENTIALS_SECRET_KEY)),
      "{corrupt",
    );
  }).pipe(Effect.provide(layer));
});

it.effect("avoids clobbering an unrelated local branch during fork checkout", () => {
  const secrets = seedSecretHosts([{ host: "codeberg.org", token: "tok-secret" }]);
  const { git, layer } = makeLayer({
    secretStore: secrets,
    remotes: [{ name: "upstream", url: "git@codeberg.org:upstream/widget.git" }],
    git: {
      listLocalBranchNames: () => Effect.succeed(["pr-19-fix-header"]),
      readConfigValue: () => Effect.succeed(null),
    },
    response: () =>
      Response.json({
        number: 19,
        title: "Fork contribution",
        state: "open",
        html_url: "https://codeberg.org/upstream/widget/pulls/19",
        head: {
          ref: "fix/header",
          repo: { full_name: "other-fork/widget", owner: { login: "other-fork" } },
        },
        base: {
          ref: "main",
          repo: { full_name: "upstream/widget", owner: { login: "upstream" } },
        },
      }),
  });

  return Effect.gen(function* () {
    const api = yield* GiteaApi.GiteaApi;
    yield* api.checkoutPullRequest({
      cwd: "/repo",
      reference: "https://codeberg.org/upstream/widget/pulls/19",
      force: true,
    });
    assert.strictEqual(git.fetchPullRequestBranch.mock.calls[0]?.[0]?.branch, "pr-19-fix-header-2");
    assert.strictEqual(git.switchRef.mock.calls[0]?.[0]?.refName, "pr-19-fix-header-2");
  }).pipe(Effect.provide(layer));
});

it.effect(
  "follows short-page root-relative Link headers and enforces strict fork owner filtering",
  () => {
    const secrets = seedSecretHosts([{ host: "codeberg.org", token: "tok-secret" }]);
    const seenPaths: Array<string> = [];
    const { layer } = makeLayer({
      secretStore: secrets,
      remotes: [{ name: "origin", url: "https://codeberg.org/alice/widget.git" }],
      response: (request) => {
        const url = new URL(request.url);
        seenPaths.push(`${url.pathname}${url.search}`);
        const page = url.searchParams.get("page") ?? "1";
        if (page === "1") {
          // Server caps page size at 2 items (< 50), includes a deleted fork with unknown owner,
          // and returns a root-relative /api/v1 next Link header.
          return Response.json(
            [
              {
                number: 10,
                title: "Deleted fork with unknown owner",
                state: "open",
                html_url: "https://codeberg.org/alice/widget/pulls/10",
                head: { ref: "feat/target", label: "feat/target", repo: null },
                base: { ref: "main" },
              },
            ],
            {
              headers: {
                link: '</api/v1/repos/alice/widget/pulls?state=open&limit=50&page=2>; rel="next"',
              },
            },
          );
        }
        return Response.json([
          {
            number: 11,
            title: "Real contributor PR",
            state: "open",
            html_url: "https://codeberg.org/alice/widget/pulls/11",
            head: {
              ref: "feat/target",
              label: "contributor:feat/target",
              repo: { full_name: "contributor/widget", owner: { login: "contributor" } },
            },
            base: { ref: "main" },
          },
        ]);
      },
    });

    return Effect.gen(function* () {
      const api = yield* GiteaApi.GiteaApi;
      const matches = yield* api.listPullRequests({
        cwd: "/repo",
        headSelector: "contributor:feat/target",
        source: { owner: "contributor", refName: "feat/target" },
        state: "open",
        limit: 1,
      });
      assert.strictEqual(matches.length, 1);
      assert.strictEqual(matches[0]?.number, 11);
      assert.strictEqual(
        seenPaths[1],
        "/api/v1/repos/alice/widget/pulls?state=open&limit=50&page=2",
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect("reports accurately when closing an unrecognized draft PR fails", () => {
  const secrets = seedSecretHosts([{ host: "codeberg.org", token: "tok-secret" }]);
  const { layer } = makeLayer({
    secretStore: secrets,
    remotes: [{ name: "origin", url: "https://codeberg.org/alice/widget.git" }],
    response: (request) => {
      if (request.method === "POST") {
        return Response.json({
          number: 88,
          title: "WIP: Draft",
          state: "open",
          draft: false,
          html_url: "https://codeberg.org/alice/widget/pulls/88",
          head: { ref: "feat/draft" },
          base: { ref: "main" },
        });
      }
      return Response.json({ message: "Forbidden" }, { status: 403 });
    },
  });

  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const bodyFile = yield* fs.makeTempFileScoped({ prefix: "gitea-draft-fail-" });
    yield* fs.writeFileString(bodyFile, "Body");

    const api = yield* GiteaApi.GiteaApi;
    const outcome = yield* Effect.result(
      api.createPullRequest({
        cwd: "/repo",
        baseBranch: "main",
        headSelector: "feat/draft",
        title: "Draft",
        bodyFile,
        draft: true,
      }),
    );
    assert.strictEqual(outcome._tag, "Failure");
    if (outcome._tag === "Failure") {
      assert.match(outcome.failure.detail, /closing PR #88 automatically failed/i);
    }
  }).pipe(Effect.provide(layer));
});

it.effect("reads the end of a log, also from a host that won't cut it", () => {
  const { execute, layer } = makeLayer({
    secretStore: seedSecretHosts([{ host: "codeberg.org", token: "tok-secret" }]),
    response: (request) => {
      if (request.url.endsWith("/whole")) return new Response("0123456789");
      if (request.url.endsWith("/refuses")) {
        return request.headers["range"] === undefined
          ? new Response("0123456789")
          : new Response("invalid syntax", { status: 416 });
      }
      return new Response("the end", {
        status: 206,
        headers: { "content-range": "bytes 93-99/100" },
      });
    },
  });
  return Effect.gen(function* () {
    const api = yield* GiteaApi.GiteaApi;
    const read = (path: string) =>
      api
        .request({ host: "codeberg.org", method: "GET", path, lastBytes: 7 })
        .pipe(Effect.map(({ body, truncated }) => ({ body, truncated })));

    assert.deepStrictEqual(yield* read("/log"), { body: "the end", truncated: true });
    assert.strictEqual(execute.mock.calls[0]?.[0].headers["range"], "bytes=-7");
    assert.deepStrictEqual(yield* read("/whole"), { body: "3456789", truncated: true });
    assert.deepStrictEqual(yield* read("/refuses"), { body: "3456789", truncated: true });
  }).pipe(Effect.provide(layer));
});
