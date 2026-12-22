import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ChildProcessSpawner } from "effect/process";
import { VcsProcessExitError, VcsProcessTimeoutError } from "@threadlines/contracts";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitHubCli from "./GitHubCli.ts";
import * as GitHubSourceControlProvider from "./GitHubSourceControlProvider.ts";
import * as GitLabSourceControlProvider from "./GitLabSourceControlProvider.ts";
import { probeSourceControlProvider } from "./SourceControlProviderDiscovery.ts";

import { parseGitHubAuthStatus } from "./gitHubAuthStatus.ts";

const processResult = (
  stdout: string,
  options?: {
    readonly stderr?: string;
    readonly exitCode?: ChildProcessSpawner.ExitCode;
  },
): VcsProcess.VcsProcessOutput => ({
  exitCode: options?.exitCode ?? ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: options?.stderr ?? "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

function makeProvider(github: Partial<GitHubCli.GitHubCliShape>) {
  return GitHubSourceControlProvider.make().pipe(
    Effect.provide(Layer.mock(GitHubCli.GitHubCli)(github)),
  );
}

it.effect("maps GitHub PR summaries into provider-neutral change requests", () =>
  Effect.gen(function* () {
    const provider = yield* makeProvider({
      getPullRequest: () =>
        Effect.succeed({
          number: 42,
          title: "Add GitHub provider",
          url: "https://github.com/Threadlines/threadlines/pull/42",
          baseRefName: "main",
          headRefName: "feature/source-control",
          state: "open",
          isCrossRepository: true,
          headRepositoryNameWithOwner: "fork/t3code",
          headRepositoryOwnerLogin: "fork",
        }),
    });

    const changeRequest = yield* provider.getChangeRequest({
      cwd: "/repo",
      reference: "42",
    });

    assert.deepStrictEqual(changeRequest, {
      provider: "github",
      number: 42,
      title: "Add GitHub provider",
      url: "https://github.com/Threadlines/threadlines/pull/42",
      baseRefName: "main",
      headRefName: "feature/source-control",
      state: "open",
      updatedAt: Option.none(),
      isCrossRepository: true,
      headRepositoryNameWithOwner: "fork/t3code",
      headRepositoryOwnerLogin: "fork",
    });
  }),
);

it.effect("maps GitHub repository listings into provider-neutral repositories", () =>
  Effect.gen(function* () {
    let listInput: Parameters<GitHubCli.GitHubCliShape["listRepositories"]>[0] | null = null;
    const provider = yield* makeProvider({
      listRepositories: (input) => {
        listInput = input;
        return Effect.succeed([
          {
            nameWithOwner: "octocat/t3code",
            url: "https://github.com/octocat/t3code",
            sshUrl: "git@github.com:octocat/t3code.git",
          },
        ]);
      },
    });

    const repositories = yield* provider.listRepositories({ cwd: "/repo", limit: 25 });

    assert.deepStrictEqual(listInput, { cwd: "/repo", limit: 25 });
    assert.deepStrictEqual(repositories, [
      {
        provider: "github",
        nameWithOwner: "octocat/t3code",
        url: "https://github.com/octocat/t3code",
        sshUrl: "git@github.com:octocat/t3code.git",
      },
    ]);
  }),
);

it.effect("uses gh json listing for non-open change request state queries", () =>
  Effect.gen(function* () {
    let executeArgs: ReadonlyArray<string> = [];
    const provider = yield* makeProvider({
      execute: (input) => {
        executeArgs = input.args;
        return Effect.succeed(
          processResult(
            JSON.stringify([
              {
                number: 7,
                title: "Merged work",
                url: "https://github.com/Threadlines/threadlines/pull/7",
                baseRefName: "main",
                headRefName: "feature/merged",
                state: "merged",
                updatedAt: "2026-01-02T00:00:00.000Z",
              },
            ]),
          ),
        );
      },
    });

    const changeRequests = yield* provider.listChangeRequests({
      cwd: "/repo",
      headSelector: "feature/merged",
      state: "all",
      limit: 10,
    });

    assert.deepStrictEqual(executeArgs, [
      "pr",
      "list",
      "--head",
      "feature/merged",
      "--state",
      "all",
      "--limit",
      "10",
      "--json",
      "id,number,title,url,baseRefName,headRefName,state,mergedAt,updatedAt,autoMergeRequest,isCrossRepository,headRepository,headRepositoryOwner",
    ]);
    assert.strictEqual(changeRequests[0]?.provider, "github");
    assert.strictEqual(changeRequests[0]?.state, "merged");
    assert.deepStrictEqual(
      changeRequests[0]?.updatedAt,
      Option.some(DateTime.makeUnsafe("2026-01-02T00:00:00.000Z")),
    );
  }),
);

const enterpriseContext = {
  provider: {
    kind: "github" as const,
    name: "GitHub Self-Hosted",
    baseUrl: "https://git.corp.internal",
  },
  remoteName: "upstream",
  remoteUrl: "ssh://git@git.corp.internal:2222/Acme/App.git",
};

it.effect(
  "reads branch and queue together, matching fork owners and restricting default branch reads",
  () =>
    Effect.gen(function* () {
      let calls = 0;
      const provider = yield* makeProvider({
        execute: (input) => {
          calls++;
          assert.deepStrictEqual(input.args, [
            "api",
            "graphql",
            "--hostname",
            "git.corp.internal",
            "--input",
            "-",
          ]);
          const { query, variables } = JSON.parse(input.stdin ?? "{}");
          assert.include(query, "isInMergeQueue");
          assert.include(query, "mergeQueueEntry");
          assert.include(query, "headRefName: $head");
          assert.deepStrictEqual(variables, {
            owner: "Acme",
            name: "App",
            head: "main",
            first: calls === 1 ? 100 : 20,
            states: calls === 1 ? ["OPEN", "MERGED", "CLOSED"] : ["OPEN"],
          });
          const nodes = ["Other", "Fork"].map((owner, index) => ({
            number: index + 1,
            title: "Queued",
            url: "https://git.corp.internal/Acme/App/pull/" + (index + 1),
            baseRefName: "release",
            headRefName: "main",
            state: "OPEN",
            updatedAt: "2026-01-02T00:00:00.000Z",
            isCrossRepository: true,
            headRepository: { nameWithOwner: owner + "/App" },
            headRepositoryOwner: { login: owner },
            isInMergeQueue: index === 1,
            mergeQueueEntry: index === 1 ? { position: 1 } : null,
            autoMergeRequest: null,
          }));
          return Effect.succeed(
            processResult(
              JSON.stringify({
                data: { repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes } } },
              }),
            ),
          );
        },
      });
      const input = { cwd: "/repo", context: enterpriseContext, limit: 20 };
      const rows = yield* provider.listChangeRequests({
        ...input,
        headSelector: "fork:main",
        state: "all",
      });
      assert.equal(calls, 1);
      assert.deepStrictEqual(
        rows.map((row) => [row.number, row.autoMergeEnabled, row.headRepositoryNameWithOwner]),
        [[2, true, "Fork/App"]],
      );
      const open = yield* provider.listChangeRequests({
        ...input,
        headSelector: "main",
        state: "open",
      });
      assert.equal(calls, 2);
      assert.deepStrictEqual(
        open.map((row) => row.autoMergeEnabled),
        [false, true],
      );
    }),
);

it.effect("falls back to the CLI on an old queue schema and remembers the host", () =>
  Effect.gen(function* () {
    const commands: string[] = [];
    const provider = yield* makeProvider({
      execute: (input) => {
        commands.push(input.args[0]!);
        return input.args[0] === "api"
          ? Effect.fail(
              new GitHubCli.GitHubCliError({
                operation: "execute",
                detail: "Field 'isInMergeQueue' doesn't exist on type 'PullRequest'",
              }),
            )
          : Effect.succeed(processResult("[]"));
      },
    });
    for (const headSelector of ["one", "two"]) {
      yield* provider.listChangeRequests({
        cwd: "/repo",
        context: enterpriseContext,
        headSelector,
        state: "all",
      });
    }
    assert.deepStrictEqual(commands, ["api", "pr", "pr"]);
  }),
);

it.effect("skips CLI fallback for missing gh, auth, rate limits and connection failures", () =>
  Effect.gen(function* () {
    for (const detail of [
      "GitHub CLI (`gh`) is required but not available on PATH.",
      "GitHub CLI is not authenticated. Run `gh auth login` and retry.",
      "gh: API rate limit exceeded (HTTP 403)",
      "gh: Too Many Requests (HTTP 429)",
      "error connecting to api.github.com",
      "VcsProcessTimeoutError: command timed out",
    ]) {
      const commands: string[] = [];
      const provider = yield* makeProvider({
        execute: (input) => {
          commands.push(input.args[0]!);
          return Effect.fail(new GitHubCli.GitHubCliError({ operation: "execute", detail }));
        },
      });
      const error = yield* provider
        .listChangeRequests({
          cwd: "/repo",
          context: enterpriseContext,
          headSelector: "feature",
          state: "all",
        })
        .pipe(Effect.flip);
      assert.equal(error.operation, "listChangeRequests");
      assert.equal(error.detail, detail);
      assert.deepStrictEqual(commands, ["api"], detail);
    }
  }),
);

it.effect(
  "falls back for a queue field permission error without disabling GraphQL for the host",
  () =>
    Effect.gen(function* () {
      const commands: string[] = [];
      const cli = GitHubCli.layer.pipe(
        Layer.provide(
          Layer.mock(VcsProcess.VcsProcess)({
            run: (input) => {
              commands.push(input.args[0]!);
              if (input.args[0] === "pr") return Effect.succeed(processResult("[]"));
              return Effect.fail(
                new VcsProcessExitError({
                  operation: "GitHubCli.execute",
                  command: "gh api graphql",
                  cwd: "/repo",
                  exitCode: 1,
                  detail:
                    "GraphQL: Resource not accessible by integration (repository.pullRequests.nodes.0.mergeQueueEntry)",
                }),
              );
            },
          }),
        ),
      );
      const provider = yield* GitHubSourceControlProvider.make().pipe(Effect.provide(cli));
      for (const headSelector of ["one", "two"]) {
        yield* provider.listChangeRequests({
          cwd: "/repo",
          context: enterpriseContext,
          headSelector,
          state: "all",
        });
      }
      assert.deepStrictEqual(commands, ["api", "pr", "api", "pr"]);
    }),
);

it.effect("includes queue membership for open PRs in an all-state branch listing", () =>
  Effect.gen(function* () {
    const provider = yield* makeProvider({
      execute: (input) =>
        Effect.succeed(
          processResult(
            JSON.stringify(
              input.args[0] === "api"
                ? {
                    data: { nodes: [{ id: "PR_7", isInMergeQueue: true, autoMergeRequest: null }] },
                  }
                : [
                    {
                      id: "PR_7",
                      number: 7,
                      title: "Queued work",
                      url: "https://github.com/Threadlines/threadlines/pull/7",
                      baseRefName: "main",
                      headRefName: "feature/queue",
                      state: "OPEN",
                      autoMergeRequest: null,
                    },
                  ],
            ),
          ),
        ),
    });
    const rows = yield* provider.listChangeRequests({
      cwd: "/repo",
      headSelector: "feature/queue",
      state: "all",
    });
    assert.equal(rows[0]?.autoMergeEnabled, true);
  }),
);

it.effect("treats empty non-open change request listing output as no results", () =>
  Effect.gen(function* () {
    const provider = yield* makeProvider({
      execute: () => Effect.succeed(processResult("")),
    });

    const changeRequests = yield* provider.listChangeRequests({
      cwd: "/repo",
      headSelector: "feature/empty",
      state: "all",
      limit: 10,
    });

    assert.deepStrictEqual(changeRequests, []);
  }),
);

it.effect("creates GitHub PRs through provider-neutral input names", () =>
  Effect.gen(function* () {
    let createInput: Parameters<GitHubCli.GitHubCliShape["createPullRequest"]>[0] | null = null;
    const provider = yield* makeProvider({
      createPullRequest: (input) => {
        createInput = input;
        return Effect.void;
      },
    });

    yield* provider.createChangeRequest({
      cwd: "/repo",
      baseRefName: "main",
      headSelector: "owner:feature/provider",
      title: "Provider PR",
      bodyFile: "/tmp/body.md",
    });

    assert.deepStrictEqual(createInput, {
      cwd: "/repo",
      baseBranch: "main",
      headSelector: "owner:feature/provider",
      title: "Provider PR",
      bodyFile: "/tmp/body.md",
    });
  }),
);

it.effect("scopes GitHub PR creation to the detected repository context", () =>
  Effect.gen(function* () {
    let createInput: Parameters<GitHubCli.GitHubCliShape["createPullRequest"]>[0] | null = null;
    const provider = yield* makeProvider({
      createPullRequest: (input) => {
        createInput = input;
        return Effect.void;
      },
    });

    yield* provider.createChangeRequest({
      cwd: "/repo",
      context: {
        provider: {
          kind: "github",
          name: "GitHub",
          baseUrl: "https://github.com",
        },
        remoteName: "origin",
        remoteUrl: "https://github.com/Threadlines/threadlines.git",
      },
      baseRefName: "main",
      headSelector: "source-control-panel",
      title: "Provider PR",
      bodyFile: "/tmp/body.md",
    });

    assert.deepStrictEqual(createInput, {
      cwd: "/repo",
      host: "github.com",
      repository: "Threadlines/threadlines",
      baseBranch: "main",
      headSelector: "source-control-panel",
      title: "Provider PR",
      bodyFile: "/tmp/body.md",
    });
  }),
);

it.effect("passes host-qualified --repo and bare API repository for GHES contexts", () =>
  Effect.gen(function* () {
    let createInput: Parameters<GitHubCli.GitHubCliShape["createPullRequest"]>[0] | null = null;
    let defaultBranchInput: Parameters<GitHubCli.GitHubCliShape["getDefaultBranch"]>[0] | null =
      null;
    let cloneUrlsInput: Parameters<GitHubCli.GitHubCliShape["getRepositoryCloneUrls"]>[0] | null =
      null;
    const provider = yield* makeProvider({
      createPullRequest: (input) => {
        createInput = input;
        return Effect.void;
      },
      getDefaultBranch: (input) => {
        defaultBranchInput = input;
        return Effect.succeed("main");
      },
      getRepositoryCloneUrls: (input) => {
        cloneUrlsInput = input;
        return Effect.succeed({
          nameWithOwner: "fork-owner/App",
          url: "https://git.corp.internal/fork-owner/App.git",
          sshUrl: "git@git.corp.internal:fork-owner/App.git",
        });
      },
    });

    const context = {
      provider: {
        kind: "github" as const,
        name: "GitHub Self-Hosted",
        baseUrl: "https://git.corp.internal",
      },
      remoteName: "origin",
      remoteUrl: "ssh://git@git.corp.internal:2222/Acme/App.git",
    };

    yield* provider.createChangeRequest({
      cwd: "/repo",
      context,
      baseRefName: "main",
      headSelector: "feature/ghes",
      title: "Enterprise PR",
      bodyFile: "/tmp/body.md",
    });
    yield* provider.getDefaultBranch({
      cwd: "/repo",
      context,
    });
    yield* provider.getRepositoryCloneUrls({
      cwd: "/repo",
      context,
      repository: "fork-owner/App",
    });

    assert.deepStrictEqual(createInput, {
      cwd: "/repo",
      host: "git.corp.internal",
      repository: "git.corp.internal/Acme/App",
      baseBranch: "main",
      headSelector: "feature/ghes",
      title: "Enterprise PR",
      bodyFile: "/tmp/body.md",
    });
    assert.deepStrictEqual(defaultBranchInput, {
      cwd: "/repo",
      host: "git.corp.internal",
      repository: "Acme/App",
    });
    assert.deepStrictEqual(cloneUrlsInput, {
      cwd: "/repo",
      host: "git.corp.internal",
      repository: "git.corp.internal/fork-owner/App",
    });
  }),
);

it("accepts active authenticated GitHub accounts when another account fails", () => {
  const auth = GitHubSourceControlProvider.discovery.parseAuth(
    processResult(
      JSON.stringify({
        hosts: {
          "github.com": [
            {
              state: "failure",
              active: false,
              host: "github.com",
              login: "broken-user",
              error: "token expired",
            },
            {
              state: "success",
              active: true,
              host: "github.com",
              login: "active-user",
              gitProtocol: "https",
            },
          ],
        },
      }),
    ),
  );

  assert.deepStrictEqual(
    {
      status: auth.status,
      account: auth.account,
      host: auth.host,
      preferredProtocol: auth.preferredProtocol,
    },
    {
      status: "authenticated",
      account: Option.some("active-user"),
      host: Option.some("github.com"),
      preferredProtocol: "https",
    },
  );
});

it("parses GitHub auth JSON from stdout when stderr has warnings", () => {
  const auth = GitHubSourceControlProvider.discovery.parseAuth(
    processResult(
      JSON.stringify({
        hosts: {
          "github.com": [
            {
              state: "success",
              active: true,
              host: "github.com",
              login: "active-user",
              tokenSource: "keyring",
              gitProtocol: "ssh",
            },
          ],
        },
      }),
      { stderr: "warning: ignored diagnostic from gh\n" },
    ),
  );

  assert.deepStrictEqual(
    {
      status: auth.status,
      account: auth.account,
      host: auth.host,
    },
    {
      status: "authenticated",
      account: Option.some("active-user"),
      host: Option.some("github.com"),
    },
  );
});

it("parses GitHub auth status accounts by host and active state", () => {
  assert.deepStrictEqual(
    parseGitHubAuthStatus(
      JSON.stringify({
        hosts: {
          "github.com": [
            {
              state: "failure",
              active: false,
              host: "github.com",
              login: "expired-user",
              error: "token expired",
            },
            {
              state: "success",
              active: true,
              host: "github.com",
              login: "active-user",
              gitProtocol: "https",
            },
          ],
        },
      }),
    ),
    {
      parsed: true,
      accounts: [
        {
          host: "github.com",
          account: "expired-user",
          authenticated: false,
          active: false,
          error: "token expired",
          preferredProtocol: null,
        },
        {
          host: "github.com",
          account: "active-user",
          authenticated: true,
          active: true,
          error: null,
          preferredProtocol: "https",
        },
      ],
    },
  );
});

// The error lines are what gh 2.108 prints for each case.
it.each([
  {
    name: "a failed lookup",
    account: {
      state: "error",
      login: "octocat",
      error: `Get "https://api.github.com/": dial tcp: lookup api.github.com: no such host`,
    },
    status: "unknown",
    detail: "Couldn't reach github.com (no such host).",
    accounts: ["unknown"],
  },
  {
    name: "a timeout",
    account: { state: "timeout", login: "octocat" },
    status: "unknown",
    detail: "github.com took too long to answer.",
    accounts: ["unknown"],
  },
  {
    name: "GitHub being down",
    account: {
      state: "error",
      login: "octocat",
      error: "HTTP 503: Service Unavailable (https://api.github.com/)",
    },
    status: "unknown",
    detail: "github.com returned an error (HTTP 503).",
    accounts: ["unknown"],
  },
  {
    name: "an environment token whose login gh couldn't look up",
    account: {
      state: "error",
      login: "",
      tokenSource: "GH_TOKEN",
      error: `Post "https://api.github.com/graphql": dial tcp 127.0.0.1:1: connect: connection refused`,
    },
    status: "unknown",
    detail: "Couldn't reach github.com (connection refused).",
    accounts: [],
  },
  {
    name: "a refused token",
    account: {
      state: "error",
      login: "octocat",
      error: "HTTP 401: Bad credentials (https://api.github.com/)",
    },
    status: "unauthenticated",
    detail: "HTTP 401: Bad credentials (https://api.github.com/)",
    accounts: ["unauthenticated"],
  },
])("only calls a saved GitHub sign-in signed out when GitHub refused it: $name", (testCase) => {
  const auth = GitHubSourceControlProvider.discovery.parseAuth(
    processResult(
      JSON.stringify({
        hosts: { "github.com": [{ active: true, host: "github.com", ...testCase.account }] },
      }),
    ),
  );

  assert.strictEqual(auth.status, testCase.status);
  assert.strictEqual(Option.getOrNull(auth.host), "github.com");
  assert.strictEqual(Option.getOrNull(auth.detail), testCase.detail);
  assert.deepStrictEqual(
    auth.accounts?.map((account) => account.status),
    testCase.accounts,
  );
});

it.each([
  {
    name: "github.com refused the sign-in",
    gitHub: { state: "error", error: "HTTP 401: Bad credentials (https://api.github.com/)" },
    status: "unauthenticated",
    detail: "HTTP 401: Bad credentials (https://api.github.com/)",
    accounts: ["unauthenticated", "unknown"],
  },
  {
    name: "github.com is signed in",
    gitHub: { state: "success" },
    status: "authenticated",
    detail: null,
    accounts: ["authenticated", "unknown"],
  },
])("keeps github.com's own answer when an Enterprise host is offline: $name", (testCase) => {
  const auth = GitHubSourceControlProvider.discovery.parseAuth(
    processResult(
      JSON.stringify({
        hosts: {
          "ghe.corp.internal": [
            {
              state: "error",
              active: true,
              host: "ghe.corp.internal",
              login: "octo-corp",
              error: `Get "https://ghe.corp.internal/api/v3/": dial tcp: lookup ghe.corp.internal: no such host`,
            },
          ],
          "github.com": [
            { active: true, host: "github.com", login: "octocat", ...testCase.gitHub },
          ],
        },
      }),
    ),
  );

  assert.strictEqual(auth.status, testCase.status);
  assert.strictEqual(Option.getOrNull(auth.host), "github.com");
  assert.strictEqual(Option.getOrNull(auth.detail), testCase.detail);
  assert.deepStrictEqual(
    auth.accounts?.map((account) => account.status),
    testCase.accounts,
  );
});

it("names github.com first when several hosts are offline", () => {
  const offline = (host: string) => [
    { state: "error", active: true, host, login: "", error: `Get "https://${host}/": EOF` },
  ];
  const auth = GitHubSourceControlProvider.discovery.parseAuth(
    processResult(
      JSON.stringify({
        hosts: {
          "ghe.corp.internal": offline("ghe.corp.internal"),
          "github.com": offline("github.com"),
        },
      }),
    ),
  );

  assert.strictEqual(auth.status, "unknown");
  assert.strictEqual(Option.getOrNull(auth.host), "github.com");
  assert.strictEqual(Option.getOrNull(auth.detail), "Couldn't reach github.com (EOF).");
});

it.effect.each([
  { spec: GitHubSourceControlProvider.discovery, detail: "GitHub took too long to answer." },
  { spec: GitLabSourceControlProvider.discovery, detail: "GitLab took too long to answer." },
])("says $spec.label took too long when the sign-in check runs out of time", ({ spec, detail }) =>
  Effect.gen(function* () {
    const item = yield* probeSourceControlProvider({
      spec,
      cwd: "/repo",
      commandAvailable: () => true,
      process: {
        run: (input) =>
          input.args[0] === "auth"
            ? Effect.fail(
                new VcsProcessTimeoutError({
                  operation: input.operation,
                  command: input.command,
                  cwd: input.cwd,
                  timeoutMs: 5_000,
                }),
              )
            : Effect.succeed(processResult(`${spec.executable} version 2.108.0 (2026-12-01)\n`)),
      },
    });

    assert.strictEqual(item.status, "available");
    assert.strictEqual(item.auth.status, "unknown");
    assert.strictEqual(Option.getOrNull(item.auth.detail), detail);
  }),
);

it.effect("samples merged pull requests written by people, newest first", () =>
  Effect.gen(function* () {
    const calls: string[][] = [];
    const provider = yield* makeProvider({
      execute: (input) => {
        calls.push([...input.args]);
        return Effect.succeed(
          processResult(
            JSON.stringify([
              {
                title: "chore(deps): bump vitest",
                body: "Bumps vitest from 4 to 5.",
                author: { login: "app/dependabot", is_bot: true },
              },
              {
                title: "fix(web): command palette stays open ",
                body: "  The palette closed under StrictMode.\n\nNow it stays open.  ",
                author: { login: "badcuban", is_bot: false },
              },
              { title: "   ", body: null, author: null },
              { title: "feat(server): retry pushes", body: null },
              { title: "docs: fourth sample", body: "Over the limit.", author: null },
            ]),
          ),
        );
      },
    });

    const samples = yield* provider.listRecentMergedChangeRequests({ cwd: "/repo", limit: 2 });

    assert.deepStrictEqual(samples, [
      {
        title: "fix(web): command palette stays open",
        body: "The palette closed under StrictMode.\n\nNow it stays open.",
      },
      { title: "feat(server): retry pushes", body: "" },
    ]);
    assert.deepStrictEqual(calls, [
      ["pr", "list", "--state", "merged", "--limit", "8", "--json", "title,body,author"],
    ]);
  }),
);

it("populates multi-host GitHub accounts and env token source in discovery auth", () => {
  const auth = GitHubSourceControlProvider.discovery.parseAuth({
    exitCode: ChildProcessSpawner.ExitCode(0),
    stdout: JSON.stringify({
      hosts: {
        "github.acme.internal": [
          {
            state: "success",
            active: true,
            host: "github.acme.internal",
            login: "corp-user",
            gitProtocol: "ssh",
            tokenSource: "keyring",
          },
        ],
        "github.com": [
          {
            state: "success",
            active: true,
            host: "github.com",
            login: "cloud-user",
            gitProtocol: "https",
            tokenSource: "GH_TOKEN",
          },
        ],
      },
    }),
    stderr: "",
  });

  assert.strictEqual(auth.status, "authenticated");
  assert.deepStrictEqual(auth.accounts, [
    {
      host: "github.com",
      account: Option.some("cloud-user"),
      status: "authenticated",
      active: true,
      preferredProtocol: "https",
      source: "env",
      detail: Option.none(),
    },
    {
      host: "github.acme.internal",
      account: Option.some("corp-user"),
      status: "authenticated",
      active: true,
      preferredProtocol: "ssh",
      source: "cli",
      detail: Option.none(),
    },
  ]);
});

it("reports unknown with a fixed diagnostic when GitHub auth status output is truncated", () => {
  const auth = GitHubSourceControlProvider.discovery.parseAuth({
    exitCode: ChildProcessSpawner.ExitCode(0),
    stdout: `{"hosts":{"github.com":[{"login":"partial`,
    stderr: "",
    stdoutTruncated: true,
  });

  assert.strictEqual(auth.status, "unknown");
  assert.strictEqual(
    Option.getOrNull(auth.detail),
    "GitHub CLI auth status output was too large to parse completely.",
  );
  assert.strictEqual(auth.accounts, undefined);
});
