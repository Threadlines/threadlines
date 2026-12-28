// @effect-diagnostics preferSchemaOverJson:off
import { readFileSync } from "node:fs";
import { assert, afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import { TestClock } from "effect/testing";
import { ChildProcessSpawner } from "effect/process";
import {
  ProjectId,
  type OrchestrationProjectShell,
  type OrchestrationShellSnapshot,
} from "@threadlines/contracts";

import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as AzureDevOpsCli from "../sourceControl/AzureDevOpsCli.ts";
import * as BitbucketApi from "../sourceControl/BitbucketApi.ts";
import * as GiteaApi from "../sourceControl/GiteaApi.ts";
import * as GitHubCli from "../sourceControl/GitHubCli.ts";
import * as GitLabCli from "../sourceControl/GitLabCli.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { GITHUB_PULL_REQUEST_CAPABILITIES } from "./GitHubPullRequestProvider.ts";
import {
  fromProviders,
  PullRequestProviderError,
  PullRequestProviderRegistry,
  type PullRequestProviderApi,
} from "./PullRequestProvider.ts";
import * as PullRequestProviderRegistryLayer from "./PullRequestProviderRegistry.ts";
import * as PullRequestService from "./PullRequestService.ts";
import { PullRequestReleaseReadError, PullRequestReleaseTracker } from "./pullRequestReleases.ts";
import * as PullRequestObservations from "./PullRequestObservations.ts";
import * as PullRequestViewedFilesStore from "./PullRequestViewedFilesStore.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { ServerSettingsService } from "../serverSettings.ts";

const processOutput = (stdout: string): VcsProcess.VcsProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

const authStatusOutput = (login: string) =>
  processOutput(
    JSON.stringify({
      hosts: { "github.com": [{ state: "success", active: true, host: "github.com", login }] },
    }),
  );

const project = (input: {
  readonly id: string;
  readonly title: string;
  readonly provider: string;
  readonly repository: string;
}): OrchestrationProjectShell => {
  // The identity resolver records the whole path below the host as
  // `displayName`, its first segment as `owner` and its last as `name`.
  const segments = input.repository.split("/").filter((segment) => segment.length > 0);
  const owner = segments[0] ?? "";
  const name = segments.at(-1) ?? "";
  return {
    id: ProjectId.make(input.id),
    kind: "workspace",
    title: input.title,
    workspaceRoot: `/workspaces/${name}`,
    repositoryIdentity: {
      canonicalKey: `${input.provider}:${input.repository}`,
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: `https://example.com/${input.repository}.git`,
      },
      displayName: input.repository,
      provider: input.provider,
      owner,
      name,
    },
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
  };
};

const pullRequestRow = (input: {
  readonly number: number;
  readonly author: string;
  readonly reviewRequests?: ReadonlyArray<Record<string, unknown>>;
  readonly mergeable?: string;
}) => ({
  number: input.number,
  title: `Pull request ${input.number}`,
  url: `https://github.com/octocat/example-app/pull/${input.number}`,
  author: { login: input.author, is_bot: false },
  headRefName: `feature/${input.number}`,
  baseRefName: "main",
  state: "OPEN",
  mergedAt: null,
  isDraft: false,
  additions: 1,
  deletions: 0,
  createdAt: "2026-08-30T10:00:00Z",
  updatedAt: "2026-08-31T10:00:00Z",
  mergeable: input.mergeable ?? "UNKNOWN",
  reviewDecision: "",
  reviewRequests: input.reviewRequests ?? [],
  labels: [],
});

const mockExecute = vi.fn<GitHubCli.GitHubCliShape["execute"]>();
const mockGitLabExecute = vi.fn<GitLabCli.GitLabCliShape["execute"]>();
const mockGetShellSnapshot = vi.fn<() => Effect.Effect<OrchestrationShellSnapshot, never, never>>();

const projectionsLayer = Layer.mock(ProjectionSnapshotQuery)({
  listProjectShells: () => mockGetShellSnapshot().pipe(Effect.map((snapshot) => snapshot.projects)),
  getProjectShellById: (projectId) =>
    mockGetShellSnapshot().pipe(
      Effect.map((snapshot) =>
        Option.fromNullishOr(snapshot.projects.find((project) => project.id === projectId)),
      ),
    ),
});

/** Every host the registry builds, so the service can pick between them. */
const hostClientsLayer = Layer.mergeAll(
  Layer.mock(GitHubCli.GitHubCli)({ execute: mockExecute }),
  Layer.mock(GitLabCli.GitLabCli)({ execute: mockGitLabExecute }),
  Layer.mock(BitbucketApi.BitbucketApi)({}),
  Layer.mock(AzureDevOpsCli.AzureDevOpsCli)({}),
  Layer.mock(GiteaApi.GiteaApi)({}),
);

const layer = PullRequestService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      PullRequestProviderRegistryLayer.layer,
      projectionsLayer,
      PullRequestObservations.layer,
    ),
  ),
  Layer.provide(hostClientsLayer),
  Layer.provide(NodeServices.layer),
);

/**
 * A host that answers nothing. Every method fails the test if the service ever
 * reaches it, so a capability refusal is proved by the call never happening.
 */
const unreachable = (operation: string) => () =>
  Effect.sync(() => assert.fail(`the service reached ${operation} on a host that cannot do it`));

const stubProvider = (
  capabilities: PullRequestProviderApi["capabilities"],
): PullRequestProviderApi => ({
  kind: "github",
  capabilities,
  getViewer: () => Effect.succeed("octocat"),
  listChangeRequests: () => Effect.succeed([]),
  listMergedChangeRequests: unreachable("listMergedChangeRequests"),
  getChangeRequest: unreachable("getChangeRequest"),
  getChangeRequestActivity: unreachable("getChangeRequestActivity"),
  getDiff: unreachable("getDiff"),
  runAction: unreachable("runAction"),
  comment: unreachable("comment"),
  submitReview: unreachable("submitReview"),
  replyToThread: unreachable("replyToThread"),
  setThreadResolution: unreachable("setThreadResolution"),
  setReaction: unreachable("setReaction"),
  updateChangeRequest: unreachable("updateChangeRequest"),
  updateComment: unreachable("updateComment"),
  listReviewerCandidates: unreachable("listReviewerCandidates"),
  setReviewerRequest: unreachable("setReviewerRequest"),
  getRepositoryAccess: unreachable("getRepositoryAccess"),
});

/** The service over a host with the capabilities a test wants to take away. */
const layerWithCapabilities = (capabilities: PullRequestProviderApi["capabilities"]) =>
  PullRequestService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(PullRequestProviderRegistry, fromProviders([stubProvider(capabilities)])),
        projectionsLayer,
        PullRequestObservations.layer,
      ),
    ),
  );

const withProjects = (projects: ReadonlyArray<OrchestrationProjectShell>) => {
  mockGetShellSnapshot.mockReturnValue(
    Effect.succeed({
      snapshotSequence: 0,
      projects,
      threads: [],
      updatedAt: "2026-08-01T00:00:00.000Z",
    }),
  );
};

const repositoryArg = (args: ReadonlyArray<string>) => {
  const index = args.indexOf("--repo");
  return index < 0 ? null : (args[index + 1] ?? null);
};

const prCalls = (subcommand: string) =>
  mockExecute.mock.calls
    .filter(([input]) => input.args[0] === "pr" && input.args[1] === subcommand)
    .map(([input]) => input);

const prListCalls = () =>
  mockExecute.mock.calls
    .filter(
      ([input]) =>
        (input.args[0] === "pr" && input.args[1] === "list") ||
        (input.args[0] === "api" &&
          input.args[1] === "graphql" &&
          String(input.stdin ?? "").includes("pullRequests(first:")),
    )
    .map(([input]) => input);

const listCallRepository = (input: {
  readonly args: ReadonlyArray<string>;
  readonly stdin?: string | undefined;
}): string | null => {
  const fromArgs = repositoryArg(input.args);
  if (fromArgs !== null) return fromArgs;
  if (input.args[0] === "api" && input.args[1] === "graphql" && input.stdin !== undefined) {
    return repositoryArg(syntheticListArgsFromGraphql(input.stdin));
  }
  return null;
};

/**
 * Converts a legacy `gh pr list --json` row array (from test helpers) into the
 * unified repository GraphQL listing response shape so existing list tests
 * exercise the consolidated single-call GraphQL pipeline directly.
 */
const toGraphqlRepositoryListOutput = (
  cliOutput: VcsProcess.VcsProcessOutput,
): VcsProcess.VcsProcessOutput => {
  const raw = cliOutput.stdout.trim();
  const rows = (raw.length === 0 ? [] : JSON.parse(raw)) as Array<Record<string, unknown>>;
  const nodes = rows.map((row) => {
    const rawAuthor = row.author as Record<string, unknown> | null | undefined;
    const rawReviewRequests =
      (row.reviewRequests as Array<Record<string, unknown>> | undefined) ?? [];
    const rawLabels = (row.labels as Array<Record<string, unknown>> | undefined) ?? [];
    const rawChecks = (row.statusCheckRollup as Array<Record<string, unknown>> | undefined) ?? null;
    const {
      reviewRequests: _rr,
      labels: _labels,
      statusCheckRollup: _checks,
      author: _author,
      ...rest
    } = row;
    return {
      ...rest,
      author:
        rawAuthor == null
          ? null
          : {
              __typename: rawAuthor.is_bot === true || rawAuthor.isBot === true ? "Bot" : "User",
              login: rawAuthor.login ?? null,
              id: rawAuthor.id ?? null,
              avatarUrl: rawAuthor.avatarUrl ?? null,
            },
      labels: { nodes: rawLabels },
      reviewRequests: {
        nodes: rawReviewRequests.map((req) => ({
          requestedReviewer: {
            __typename: req.__typename ?? (req.slug ? "Team" : "User"),
            login: req.login ?? null,
            slug: req.slug ?? null,
            name: req.name ?? null,
          },
        })),
      },
      ...(rawChecks !== null
        ? {
            commits: {
              nodes: [
                {
                  commit: {
                    statusCheckRollup: {
                      state: null,
                      contexts: {
                        pageInfo: { hasNextPage: false },
                        nodes: rawChecks,
                      },
                    },
                  },
                },
              ],
            },
          }
        : {}),
    };
  });
  return {
    ...cliOutput,
    stdout: JSON.stringify({ data: { repository: { pullRequests: { nodes } } } }),
  };
};

const syntheticListArgsFromGraphql = (stdin: string | undefined): ReadonlyArray<string> => {
  const parsed = JSON.parse(stdin ?? "{}") as {
    readonly query?: string;
    readonly variables?: {
      readonly owner?: string;
      readonly name?: string;
      readonly first?: number;
    };
  };
  const owner = parsed.variables?.owner ?? "";
  const name = parsed.variables?.name ?? "";
  const query = parsed.query ?? "";
  const state = query.includes("states: [MERGED]")
    ? "merged"
    : query.includes("states: [CLOSED]")
      ? "closed"
      : "open";
  return [
    "pr",
    "list",
    "--repo",
    `${owner}/${name}`,
    "--state",
    state,
    "--limit",
    String(parsed.variables?.first ?? 50),
  ];
};

const jsonFieldsArg = (args: ReadonlyArray<string>) => {
  const index = args.indexOf("--json");
  return index < 0 ? "" : (args[index + 1] ?? "");
};

const bodyFileContents = (args: ReadonlyArray<string>) => {
  const index = args.indexOf("--body-file");
  const path = index < 0 ? undefined : args[index + 1];
  return path === undefined ? null : readFileSync(path, "utf8");
};

/** The one project every per-pull-request read runs against. */
const onlyGitHubProject = () =>
  withProjects([
    project({
      id: "project-app",
      title: "Example App",
      provider: "github",
      repository: "octocat/example-app",
    }),
  ]);

const repositoryJson = (input?: {
  readonly push?: boolean;
  readonly merge?: boolean;
  readonly squash?: boolean;
  readonly rebase?: boolean;
  readonly autoMerge?: boolean;
}) =>
  JSON.stringify({
    name: "example-app",
    permissions: { admin: false, push: input?.push ?? true, pull: true },
    allow_merge_commit: input?.merge ?? true,
    allow_squash_merge: input?.squash ?? true,
    allow_rebase_merge: input?.rebase ?? true,
    allow_auto_merge: input?.autoMerge ?? true,
  });

const detailJson = (input?: {
  readonly author?: string;
  readonly isDraft?: boolean;
  readonly headRefOid?: string;
}) =>
  JSON.stringify({
    ...pullRequestRow({ number: 12, author: input?.author ?? "hubot" }),
    ...(input?.headRefOid === undefined ? {} : { headRefOid: input.headRefOid }),
    isDraft: input?.isDraft ?? false,
    body: "Reads one pull request.",
    changedFiles: 3,
    mergeable: "MERGEABLE",
    closedAt: null,
    reviews: [],
    statusCheckRollup: [],
  });

/** One node of the account-wide search, in the shape its document asks for. */
const authoredSearchNode = (input: {
  readonly number: number;
  readonly repository: string;
  readonly author?: string;
}) => ({
  ...pullRequestRow({ number: input.number, author: input.author ?? "octocat" }),
  author: { login: input.author ?? "octocat" },
  repository: { nameWithOwner: input.repository },
  labels: { nodes: [] },
  reviewRequests: { nodes: [] },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
});

const authoredSearchJson = (nodes: ReadonlyArray<Record<string, unknown>> = []) =>
  JSON.stringify({ data: { search: { nodes } } });

/**
 * The GraphQL reads the listing, detail and activity paths make, answered by
 * what the document asks for. Everything travels on stdin, so the document is
 * there.
 */
const graphqlJson = (stdin: string | undefined) => {
  const document = stdin ?? "";
  if (document.includes("pullRequests(first:")) {
    return toGraphqlRepositoryListOutput(
      processOutput(JSON.stringify([pullRequestRow({ number: 12, author: "hubot" })])),
    ).stdout;
  }
  if (document.includes("search(query:")) {
    return authoredSearchJson();
  }
  if (document.includes("behindBy")) {
    return JSON.stringify({
      data: { repository: { pullRequest: { baseRef: { compare: { behindBy: 0 } } } } },
    });
  }
  if (document.includes("reviewThreads")) {
    return JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reactionGroups: [],
            reviewThreads: { nodes: [] },
            comments: { nodes: [] },
            reviews: { nodes: [] },
          },
        },
      },
    });
  }
  return JSON.stringify({ data: { repository: null } });
};

/** Answers every read the detail path makes; `onWrite` sees everything else. */
const hostAnswers = (handlers?: {
  readonly repository?: string;
  readonly detail?: () => string;
  readonly onWrite?: (args: ReadonlyArray<string>) => string;
}) => {
  mockExecute.mockImplementation((input) => {
    if (input.args[0] === "auth") {
      return Effect.succeed(authStatusOutput("octocat"));
    }
    if (input.args[0] === "api" && input.args[1] === "graphql") {
      return Effect.succeed(processOutput(graphqlJson(input.stdin)));
    }
    if (input.args[0] === "api") {
      return Effect.succeed(processOutput(handlers?.repository ?? repositoryJson()));
    }
    if (input.args[1] === "list") {
      return Effect.succeed(
        processOutput(JSON.stringify([pullRequestRow({ number: 12, author: "hubot" })])),
      );
    }
    if (input.args[1] === "view") {
      return Effect.succeed(
        processOutput(
          jsonFieldsArg(input.args).startsWith("comments")
            ? JSON.stringify({ comments: [], reviews: [], commits: [] })
            : (handlers?.detail ?? detailJson)(),
        ),
      );
    }
    return Effect.succeed(processOutput(handlers?.onWrite?.(input.args) ?? ""));
  });
};

/**
 * The two reads every listing makes on its own: who is signed in, and the
 * account-wide search for the viewer's own pull requests. A test that cares
 * about either answers it itself.
 */
const listAnswers = (handlers: {
  readonly list: (
    args: ReadonlyArray<string>,
  ) => Effect.Effect<VcsProcess.VcsProcessOutput, GitHubCli.GitHubCliError>;
  readonly authored?: () => Effect.Effect<VcsProcess.VcsProcessOutput, GitHubCli.GitHubCliError>;
  /** The repository read the listing makes for the viewer's own rights. */
  readonly repository?: () => Effect.Effect<VcsProcess.VcsProcessOutput, GitHubCli.GitHubCliError>;
}) => {
  mockExecute.mockImplementation((input) => {
    if (input.args[0] === "auth") {
      return Effect.succeed(authStatusOutput("octocat"));
    }
    if (input.args[0] === "api" && input.args[1] === "graphql") {
      if (String(input.stdin ?? "").includes("pullRequests(first:")) {
        return handlers
          .list(syntheticListArgsFromGraphql(input.stdin))
          .pipe(Effect.map(toGraphqlRepositoryListOutput));
      }
      return handlers.authored === undefined
        ? Effect.succeed(processOutput(authoredSearchJson()))
        : handlers.authored();
    }
    if (input.args[0] === "api" && handlers.repository !== undefined) {
      return handlers.repository();
    }
    return handlers.list(input.args);
  });
};

/** The `gh api repos/...` reads a listing made, in the order it made them. */
const repositoryReadCalls = () =>
  mockExecute.mock.calls
    .map(([input]) => input.args)
    .filter((args) => args[0] === "api" && args[1] !== "graphql");

/** The one row a listing test that is not about the rows themselves answers with. */
const oneOpenRow = () =>
  Effect.succeed(processOutput(JSON.stringify([pullRequestRow({ number: 1, author: "hubot" })])));

const pullRequestReference = {
  projectId: ProjectId.make("project-app"),
  repository: "octocat/example-app",
  number: 12,
};

afterEach(() => {
  mockExecute.mockReset();
  mockGitLabExecute.mockReset();
  mockGetShellSnapshot.mockReset();
});

describe("PullRequestService.list", () => {
  it.effect("starts both GraphQL reads without auth and traces only operation metadata", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      const spans: Tracer.NativeSpan[] = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      mockExecute.mockImplementation((input) => {
        assert.equal(input.args[1], "graphql");
        const body = JSON.parse(input.stdin ?? "{}");
        assert.include(body.query, "viewer { login }");
        const authored = body.query.includes("search(query:");
        if (authored)
          assert.equal(body.variables.q, "is:pr author:@me is:open -repo:octocat/example-app");
        const data = authored
          ? {
              viewer: { login: "signed-in" },
              search: {
                nodes: [
                  authoredSearchNode({ number: 1, repository: "Octocat/Example-App" }),
                  authoredSearchNode({ number: 2, repository: "other/repo", author: "signed-in" }),
                ],
              },
            }
          : {
              viewer: { login: "signed-in" },
              repository: { viewerPermission: "READ", pullRequests: { nodes: [] } },
            };
        return Effect.succeed(processOutput(JSON.stringify({ data }))).pipe(
          Effect.delay("1 second"),
        );
      });
      const service = yield* PullRequestService.PullRequestService;
      const pending = yield* service
        .list({ state: "open" })
        .pipe(Effect.withSpan("listRpc"), Effect.withTracer(tracer), Effect.forkChild);
      yield* TestClock.adjust("10 millis");
      const joined = yield* service
        .list({ state: "open" })
        .pipe(Effect.withSpan("listRpc"), Effect.withTracer(tracer), Effect.forkChild);
      assert.lengthOf(mockExecute.mock.calls, 2);
      yield* TestClock.adjust("1 second");
      const result = yield* Fiber.join(pending);
      yield* Fiber.join(joined);
      yield* service
        .list({ state: "open" })
        .pipe(Effect.withSpan("listRpc"), Effect.withTracer(tracer));
      assert.deepStrictEqual(
        spans
          .filter((span) => span.name === "listRpc")
          .map((span) => Object.fromEntries(span.attributes)),
        [
          { state: "open", force: false, cacheHit: false, cacheJoin: false },
          { state: "open", force: false, cacheHit: false, cacheJoin: true },
          { state: "open", force: false, cacheHit: true, cacheJoin: false },
        ],
      );
      assert.equal(result.viewer, "signed-in");
      assert.deepStrictEqual(
        result.entries.map((entry) => [entry.number, entry.viewerIsAuthor]),
        [[2, true]],
      );
      assert.lengthOf(mockExecute.mock.calls, 2);
      for (const name of [
        "GitHubPullRequestProvider.repositoryList",
        "GitHubPullRequestProvider.authoredSearch",
      ]) {
        const span = spans.find((candidate) => candidate.name === name);
        assert.equal(span?.attributes.get("state"), "open");
        assert.isAbove(Number(span?.attributes.get("responseBytes")), 0);
        assert.isNumber(span?.attributes.get("count"));
        assert.notMatch(
          JSON.stringify([...span!.attributes]),
          /signed-in|octocat|example-app|other\/repo/,
        );
      }
      assert.equal(
        spans.find((span) => span.name === "PullRequestService.viewer")?.attributes.get("cacheHit"),
        true,
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("shares the first finished repository with late viewers while a slower one loads", () =>
    Effect.gen(function* () {
      withProjects(
        ["slow", "fast"].map((name) =>
          project({
            id: name,
            title: name,
            provider: "github",
            repository: "octocat/" + name,
          }),
        ),
      );
      listAnswers({
        list: (args) =>
          oneOpenRow().pipe(
            Effect.delay(repositoryArg(args) === "octocat/slow" ? "2 seconds" : "100 millis"),
          ),
        repository: () =>
          Effect.succeed(processOutput(repositoryJson({ push: false }))).pipe(
            Effect.delay("200 millis"),
          ),
      });
      const service = yield* PullRequestService.PullRequestService;
      const events: string[] = [];
      const first = yield* service
        .list({ state: "open" }, (event) => {
          events.push(event.entries[0]!.repository + "/" + event.entries[0]!.viewerWriteAccess);
        })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("150 millis");
      assert.deepStrictEqual(events, []);
      yield* TestClock.adjust("150 millis");
      assert.deepStrictEqual(events, ["octocat/fast/denied"]);
      const second = yield* service
        .list({ state: "open" }, (event) => events.push("second/" + event.index))
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(events, ["octocat/fast/denied", "second/1"]);
      yield* TestClock.adjust("1 second");
      const listing = yield* Fiber.join(first);
      assert.deepStrictEqual(
        listing.entries.map((entry) => entry.repository),
        ["octocat/slow", "octocat/fast"],
      );
      assert.deepStrictEqual(yield* Fiber.join(second), listing);
      assert.deepStrictEqual(events, [
        "octocat/fast/denied",
        "second/1",
        "octocat/slow/denied",
        "second/0",
      ]);
      assert.deepStrictEqual(
        yield* service.list({ state: "open" }, () => assert.fail("cache hit replayed a project")),
        listing,
      );
      assert.equal(prListCalls().length, 2);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps progress with its own load when a pending cache entry is evicted", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      listAnswers({
        list: oneOpenRow,
        repository: () => Effect.succeed(processOutput(repositoryJson())),
        authored: () =>
          Effect.succeed(processOutput(authoredSearchJson())).pipe(Effect.delay("1 second")),
      });
      const service = yield* PullRequestService.PullRequestService;
      const first = vi.fn();
      const second = vi.fn();
      const pending = yield* service.list({ state: "open" }, first).pipe(Effect.forkChild);
      yield* TestClock.adjust("100 millis");
      expect(first).toHaveBeenCalledTimes(1);
      // Fill the cache with other keys while the account search is still running.
      for (let i = 0; i < 32; i++) {
        yield* service.list({ state: "open", projectId: ProjectId.make("other-" + i) });
      }
      const next = yield* service.list({ state: "open" }, second).pipe(Effect.forkChild);
      yield* TestClock.adjust("2 seconds");
      yield* Fiber.join(pending);
      yield* Fiber.join(next);
      expect(first).toHaveBeenCalledTimes(1);
      expect(second).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("stops a previous account's list from publishing after sign-out", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      listAnswers({
        list: () => oneOpenRow().pipe(Effect.delay("1 second")),
        repository: () => Effect.succeed(processOutput(repositoryJson())),
        authored: () =>
          Effect.succeed(
            processOutput(
              JSON.stringify({ data: { viewer: { login: "old-account" }, search: { nodes: [] } } }),
            ),
          ).pipe(Effect.delay("500 millis")),
      });
      const service = yield* PullRequestService.PullRequestService;
      const onProject = vi.fn();
      const first = yield* service
        .list({ state: "open" }, onProject)
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("100 millis");
      yield* service.invalidateAuthCaches!;
      yield* TestClock.adjust("1 second");
      assert.match((yield* Fiber.join(first)).detail, /account changed/);
      expect(onProject).not.toHaveBeenCalled();
      // The old search finished after sign-out. Its login must not survive in the host cache.
      listAnswers({
        list: oneOpenRow,
        repository: () => Effect.succeed(processOutput(repositoryJson())),
      });
      const next = yield* service.list({ state: "open", includeAuthored: false });
      assert.equal(next.viewer, "octocat");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("lists the projects a host answers for and silently skips the others", () =>
    Effect.gen(function* () {
      withProjects([
        project({
          id: "project-app",
          title: "Example App",
          provider: "github",
          repository: "octocat/example-app",
        }),
        project({
          id: "project-tools",
          title: "Tools",
          provider: "unknown",
          repository: "octocat/tools",
        }),
      ]);
      listAnswers({ list: oneOpenRow });

      const service = yield* PullRequestService.PullRequestService;
      const result = yield* service.list({ state: "open" });

      assert.deepStrictEqual(
        result.entries.map((entry) => [entry.projectId, entry.repository, entry.number]),
        [["project-app", "octocat/example-app", 1]],
      );
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(
        prListCalls().map((input) => listCallRepository(input)),
        ["octocat/example-app"],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("reads a GitLab project through the GitLab provider", () =>
    Effect.gen(function* () {
      withProjects([
        project({
          id: "project-tools",
          title: "Tools",
          provider: "gitlab",
          repository: "acme/platform/tools",
        }),
      ]);
      mockGitLabExecute.mockImplementation((input) =>
        Effect.succeed(
          processOutput(
            input.args[1] === "user"
              ? JSON.stringify({ username: "octocat" })
              : input.args[1]?.startsWith("projects/acme%2Fplatform%2Ftools?")
                ? JSON.stringify({
                    default_branch: "main",
                    permissions: { project_access: { access_level: 30 } },
                  })
                : JSON.stringify([
                    {
                      iid: 7,
                      title: "Tidy the toolbox",
                      web_url: "https://gitlab.com/acme/platform/tools/-/merge_requests/7",
                      author: { id: 3, username: "octocat" },
                      source_branch: "feature/tidy",
                      target_branch: "main",
                      state: "opened",
                      created_at: "2026-08-30T10:00:00Z",
                      updated_at: "2026-08-31T10:00:00Z",
                      reviewers: [{ id: 9, username: "hubot" }],
                    },
                  ]),
          ),
        ),
      );

      const service = yield* PullRequestService.PullRequestService;
      const result = yield* service.list({ state: "open" });

      assert.deepStrictEqual(
        result.entries.map((entry) => [
          entry.provider,
          entry.repository,
          entry.number,
          entry.viewerIsAuthor,
          entry.viewerCanWrite,
        ]),
        [["gitlab", "acme/platform/tools", 7, true, true]],
      );
      assert.deepStrictEqual(result.errors, []);
      // The nested group path travels whole, encoded as one path segment.
      assert.deepStrictEqual(
        mockGitLabExecute.mock.calls
          .map(([input]) => input.args)
          .filter((args) => args[1] !== "user"),
        [
          [
            "api",
            "projects/acme%2Fplatform%2Ftools/merge_requests?state=opened&order_by=updated_at&sort=desc&per_page=50",
          ],
          ["api", "projects/acme%2Fplatform%2Ftools?license=false"],
        ],
      );
      // `gh` is never reached for a project on another host.
      assert.deepStrictEqual(mockExecute.mock.calls, []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("reads a repository once when several projects point at it", () =>
    Effect.gen(function* () {
      withProjects([
        project({
          id: "project-checkout",
          title: "Example App",
          provider: "github",
          repository: "octocat/example-app",
        }),
        project({
          id: "project-worktree",
          title: "Example App worktree",
          provider: "github",
          repository: "Octocat/Example-App",
        }),
      ]);
      listAnswers({
        list: () =>
          Effect.succeed(
            processOutput(JSON.stringify([pullRequestRow({ number: 7, author: "hubot" })])),
          ),
      });

      const service = yield* PullRequestService.PullRequestService;
      const result = yield* service.list({ state: "open" });

      assert.deepStrictEqual(
        result.entries.map((entry) => [entry.projectId, entry.number]),
        [["project-checkout", 7]],
      );
      assert.deepStrictEqual(
        prListCalls().map((input) => listCallRepository(input)),
        ["octocat/example-app"],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("uses GitHub list permissions without a separate repository command", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      let hasNextPage = false;
      mockExecute.mockImplementation((input) => {
        if (input.args[0] === "auth") return Effect.succeed(authStatusOutput("octocat"));
        const node = {
          ...pullRequestRow({ number: 1, author: "hubot" }),
          author: null,
          headRefOid: "abc",
          isCrossRepository: false,
          labels: { nodes: [] },
          reviewRequests: { nodes: [] },
        };
        return Effect.succeed(
          processOutput(
            JSON.stringify({
              data: {
                repository: {
                  viewerPermission: "READ",
                  pullRequests: { nodes: [node], pageInfo: { hasNextPage } },
                },
              },
            }),
          ),
        );
      });
      const service = yield* PullRequestService.PullRequestService;
      const result = yield* service.list({ state: "open", includeAuthored: false });
      assert.equal(result.entries[0]?.viewerWriteAccess, "denied");
      assert.include(prListCalls()[0]?.stdin ?? "", "viewerPermission");
      assert.equal(mockExecute.mock.calls.length, 2);
      const observations = yield* PullRequestObservations.PullRequestObservations;
      const matchingHead = observations.listedPullRequest({
        repositoryKey: "github.com/octocat/example-app",
        branch: "feature/1",
        headSha: "abc",
        sinceMs: -1,
      });
      assert.equal((yield* matchingHead)?.number, 1);
      hasNextPage = true;
      yield* service.list({ state: "open", includeAuthored: false, force: true });
      assert.isNull(yield* matchingHead);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("says whether the viewer may push to the repository a row is on", () =>
    Effect.gen(function* () {
      withProjects([
        project({
          id: "project-checkout",
          title: "Example App",
          provider: "github",
          repository: "octocat/example-app",
        }),
        project({
          id: "project-worktree",
          title: "Example App worktree",
          provider: "github",
          repository: "Octocat/Example-App",
        }),
      ]);
      listAnswers({
        list: oneOpenRow,
        repository: () => Effect.succeed(processOutput(repositoryJson({ push: false }))),
      });

      const service = yield* PullRequestService.PullRequestService;
      const result = yield* service.list({ state: "open" });

      assert.deepStrictEqual(
        result.entries.map((entry) => [entry.number, entry.viewerCanWrite]),
        [[1, false]],
      );
      // One read per repository, however many checkouts point at it.
      assert.deepStrictEqual(repositoryReadCalls(), [["api", "repos/octocat/example-app"]]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "retries incomplete settled permissions without repeating the raw repository list",
    () =>
      Effect.gen(function* () {
        onlyGitHubProject();
        let reads = 0;
        listAnswers({
          list: oneOpenRow,
          repository: () =>
            ++reads === 1
              ? Effect.fail(
                  new GitHubCli.GitHubCliError({
                    operation: "execute",
                    detail: "Not Found (HTTP 404)",
                  }),
                )
              : Effect.succeed(processOutput(repositoryJson())),
        });
        const service = yield* PullRequestService.PullRequestService;
        const read = service.list({ state: "closed" });
        assert.isUndefined((yield* read).entries[0]?.viewerCanWrite);
        yield* TestClock.adjust("31 seconds");
        assert.isTrue((yield* read).entries[0]?.viewerCanWrite);
        expect(prListCalls()).toHaveLength(1);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("leaves the viewer's rights unsaid when the repository read fails", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      listAnswers({
        list: oneOpenRow,
        repository: () =>
          Effect.fail(
            new GitHubCli.GitHubCliError({ operation: "execute", detail: "Not Found (HTTP 404)" }),
          ),
      });

      const service = yield* PullRequestService.PullRequestService;
      const result = yield* service.list({ state: "open" });

      assert.equal(result.entries.length, 1);
      assert.equal(result.entries[0]?.viewerCanWrite, undefined);
      // The rows still stand: a repository we could not read is not a project
      // the user has to do anything about.
      assert.deepStrictEqual(result.errors, []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("marks the viewer's own pull requests and pending review requests", () =>
    Effect.gen(function* () {
      withProjects([
        project({
          id: "project-app",
          title: "Example App",
          provider: "github",
          repository: "octocat/example-app",
        }),
      ]);
      listAnswers({
        list: () =>
          Effect.succeed(
            processOutput(
              JSON.stringify([
                pullRequestRow({ number: 1, author: "OctoCat" }),
                pullRequestRow({
                  number: 2,
                  author: "hubot",
                  reviewRequests: [{ __typename: "User", login: "octocat" }],
                }),
                pullRequestRow({
                  number: 3,
                  author: "hubot",
                  reviewRequests: [{ __typename: "Team", name: "core", slug: "core" }],
                }),
              ]),
            ),
          ),
      });

      const service = yield* PullRequestService.PullRequestService;
      const result = yield* service.list({ state: "open" });

      assert.equal(result.viewer, "octocat");
      assert.deepStrictEqual(
        result.entries.map((entry) => [
          entry.number,
          entry.viewerIsAuthor,
          entry.viewerReviewRequested,
        ]),
        [
          [1, true, false],
          [2, false, true],
          [3, false, false],
        ],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("carries the author's picture and a conflict onto the row", () =>
    Effect.gen(function* () {
      withProjects([
        project({
          id: "project-app",
          title: "Example App",
          provider: "github",
          repository: "octocat/example-app",
        }),
      ]);
      listAnswers({
        list: () =>
          Effect.succeed(
            processOutput(
              JSON.stringify([
                pullRequestRow({ number: 1, author: "hubot", mergeable: "CONFLICTING" }),
                // The host has not finished checking, which is not an answer.
                pullRequestRow({ number: 2, author: "hubot" }),
              ]),
            ),
          ),
      });

      const service = yield* PullRequestService.PullRequestService;
      const result = yield* service.list({ state: "open" });

      assert.deepStrictEqual(
        result.entries.map((entry) => [entry.number, entry.mergeability]),
        [
          [1, "conflicting"],
          [2, undefined],
        ],
      );
      assert.equal(result.entries[0]?.author?.avatarUrl, "https://github.com/hubot.png?size=80");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("reports one failing project and still returns the others", () =>
    Effect.gen(function* () {
      withProjects([
        project({
          id: "project-app",
          title: "Example App",
          provider: "github",
          repository: "octocat/example-app",
        }),
        project({
          id: "project-site",
          title: "Marketing Site",
          provider: "github",
          repository: "octocat/site",
        }),
      ]);
      listAnswers({
        list: (args) =>
          repositoryArg(args) === "octocat/site"
            ? Effect.fail(
                new GitHubCli.GitHubCliError({
                  operation: "execute",
                  detail: "You are not logged into any GitHub hosts. Run gh auth login.",
                }),
              )
            : oneOpenRow(),
      });

      const service = yield* PullRequestService.PullRequestService;
      const result = yield* service.list({ state: "open" });

      assert.deepStrictEqual(
        result.entries.map((entry) => entry.number),
        [1],
      );
      assert.equal(result.errors.length, 1);
      assert.equal(result.errors[0]?.projectId, "project-site");
      assert.equal(result.errors[0]?.repository, "octocat/site");
      assert.equal(result.errors[0]?.reason, "unauthenticated");
    }).pipe(Effect.provide(layer)),
  );

  for (const state of ["open", "merged", "closed"] as const) {
    it.effect(
      "shares " + state + " searches and rows across callers until expiry, refresh or sign-out",
      () =>
        Effect.gen(function* () {
          onlyGitHubProject();
          const authored = vi.fn(() =>
            Effect.succeed(processOutput(authoredSearchJson())).pipe(Effect.delay("1 second")),
          );
          listAnswers({
            list: () => Effect.succeed(processOutput("[]")),
            repository: () => Effect.succeed(processOutput(repositoryJson())),
            authored,
          });
          const service = yield* PullRequestService.PullRequestService;
          const scoped = { state, projectId: pullRequestReference.projectId };
          const read = (force = false) =>
            Effect.gen(function* () {
              const pending = yield* Effect.all(
                [service.list({ state, force }), service.list(scoped)],
                { concurrency: 2 },
              ).pipe(Effect.forkChild);
              yield* TestClock.adjust("1 second");
              yield* Fiber.join(pending);
            });
          yield* read();
          yield* TestClock.adjust(state === "open" ? "25 seconds" : "4 minutes");
          yield* read();
          expect(authored).toHaveBeenCalledTimes(1);
          expect(prListCalls()).toHaveLength(1);
          yield* TestClock.adjust(state === "open" ? "5 seconds" : "1 minute");
          yield* read();
          expect(authored).toHaveBeenCalledTimes(2);
          expect(prListCalls()).toHaveLength(2);
          yield* read(true);
          expect(authored).toHaveBeenCalledTimes(3);
          expect(prListCalls()).toHaveLength(3);
          yield* service.invalidateAuthCaches!;
          yield* read();
          expect(authored).toHaveBeenCalledTimes(4);
          expect(prListCalls()).toHaveLength(4);
        }).pipe(Effect.provide(layer)),
    );
  }

  it.effect(
    "keeps authored search exclusions separate and retries partial history after 30 seconds",
    () =>
      Effect.gen(function* () {
        withProjects(
          ["first", "second"].map((id) =>
            project({ id, title: id, provider: "github", repository: "octocat/" + id }),
          ),
        );
        let attempts = 0;
        const authored = vi.fn(() =>
          ++attempts === 1
            ? Effect.fail(
                new GitHubCli.GitHubCliError({
                  operation: "execute",
                  detail: "API rate limit exceeded for user.",
                }),
              )
            : Effect.succeed(processOutput(authoredSearchJson())),
        );
        listAnswers({
          list: () => Effect.succeed(processOutput("[]")),
          repository: () => Effect.succeed(processOutput(repositoryJson())),
          authored,
        });
        const service = yield* PullRequestService.PullRequestService;
        const first = yield* service.list({ state: "closed" });
        assert.lengthOf(first.errors, 1);
        yield* service.list({ state: "closed", projectId: ProjectId.make("first") });
        yield* TestClock.adjust("31 seconds");
        const retry = yield* service.list({ state: "closed" });
        assert.lengthOf(retry.errors, 0);
        expect(authored).toHaveBeenCalledTimes(3);
        expect(prListCalls()).toHaveLength(2);
        yield* service.list({ state: "closed", projectId: ProjectId.make("second") });
        expect(authored).toHaveBeenCalledTimes(4);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("serves a repeated listing from the cache until force asks for a fresh read", () =>
    Effect.gen(function* () {
      withProjects([
        project({
          id: "project-app",
          title: "Example App",
          provider: "github",
          repository: "octocat/example-app",
        }),
      ]);
      listAnswers({ list: oneOpenRow });

      const service = yield* PullRequestService.PullRequestService;
      yield* service.list({ state: "open" });
      yield* service.list({ state: "open" });
      expect(prListCalls()).toHaveLength(1);

      yield* service.list({ state: "open", force: true });
      expect(prListCalls()).toHaveLength(2);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("adds the viewer's own pull requests from repositories the workspace has not", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      listAnswers({
        list: oneOpenRow,
        authored: () =>
          Effect.succeed(
            processOutput(
              authoredSearchJson([
                // The workspace already read this repository, so its own listing
                // answers for it and the search must not repeat the row.
                authoredSearchNode({ number: 1, repository: "Octocat/Example-App" }),
                authoredSearchNode({ number: 4, repository: "openai/codex" }),
              ]),
            ),
          ),
      });

      const service = yield* PullRequestService.PullRequestService;
      const result = yield* service.list({ state: "open" });

      assert.deepStrictEqual(
        result.entries.map((entry) => [
          entry.origin,
          entry.repository,
          entry.number,
          entry.projectId,
          entry.projectTitle,
        ]),
        [
          ["workspace", "octocat/example-app", 1, "project-app", "Example App"],
          // The anchor project is only where the host's tool runs, so the row
          // names the repository it is really on.
          ["authored", "openai/codex", 4, "project-app", "openai/codex"],
        ],
      );
      assert.deepStrictEqual(result.errors, []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps the workspace queue result when the account search sees the same PR", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      const row = pullRequestRow({ number: 1, author: "octocat" });
      listAnswers({
        list: () =>
          Effect.succeed(
            processOutput(
              JSON.stringify([
                {
                  ...row,
                  id: "PR_1",
                  mergeStateStatus: "BEHIND",
                  isMergeQueueEnabled: true,
                  isInMergeQueue: false,
                  autoMergeRequest: null,
                  timelineItems: { nodes: [{ reason: "failed_checks" }] },
                },
              ]),
            ),
          ),
        authored: () =>
          Effect.succeed(
            processOutput(
              JSON.stringify({
                data: {
                  nodes: [
                    {
                      id: "PR_1",
                      isMergeQueueEnabled: true,
                      isInMergeQueue: false,
                      autoMergeRequest: null,
                      timelineItems: { nodes: [{ reason: "failed_checks" }] },
                    },
                  ],
                  search: {
                    nodes: [
                      {
                        ...authoredSearchNode({ number: 1, repository: "Octocat/Example-App" }),
                        isMergeQueueEnabled: true,
                      },
                    ],
                  },
                },
              }),
            ),
          ),
      });
      const service = yield* PullRequestService.PullRequestService;
      const observations = yield* PullRequestObservations.PullRequestObservations;
      const result = yield* service.list({ state: "open" });
      assert.strictEqual(result.entries[0]?.mergeQueueStatus, "failed");
      assert.strictEqual(result.entries[0]?.needsBranchUpdate, undefined);
      const known = yield* observations.known({
        repositoryKey: "github.com/octocat/example-app",
        branch: row.headRefName,
        urls: [row.url],
      });
      assert.strictEqual(known[0]?.mergeQueueStatus, "failed");
      assert.strictEqual(known[0]?.needsBranchUpdate, false);
    }).pipe(Effect.provide(Layer.mergeAll(layer, PullRequestObservations.layer))),
  );

  it.effect("reuses the authored login when a slower workspace list omits its viewer", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      listAnswers({
        list: () => oneOpenRow().pipe(Effect.delay("1 second")),
        authored: () =>
          Effect.succeed(
            processOutput(
              JSON.stringify({ data: { viewer: { login: "hubot" }, search: { nodes: [] } } }),
            ),
          ),
        repository: () => Effect.succeed(processOutput(repositoryJson())),
      });
      const service = yield* PullRequestService.PullRequestService;
      const pending = yield* service.list({ state: "open" }).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      const result = yield* Fiber.join(pending);
      assert.equal(result.entries[0]?.viewerIsAuthor, true);
      assert.isFalse(mockExecute.mock.calls.some(([input]) => input.args[0] === "auth"));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("uses the search login when the workspace repository no longer exists", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      listAnswers({
        list: () =>
          Effect.fail(
            new GitHubCli.GitHubCliError({ operation: "execute", detail: "Repository not found" }),
          ),
        authored: () =>
          Effect.succeed(
            processOutput(
              JSON.stringify({
                data: { viewer: { login: "viewer-from-search" }, search: { nodes: [] } },
              }),
            ),
          ),
      });
      const service = yield* PullRequestService.PullRequestService;
      const result = yield* service.list({ state: "open" });
      assert.equal(result.viewer, "viewer-from-search");
      assert.lengthOf(result.errors, 1);
      assert.isFalse(mockExecute.mock.calls.some(([input]) => input.args[0] === "auth"));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps the workspace sign-in failure as the only notice on a signed-out host", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      mockExecute.mockImplementation(() =>
        Effect.fail(
          new GitHubCli.GitHubCliError({
            operation: "execute",
            detail: "Run gh auth login",
          }),
        ),
      );
      const service = yield* PullRequestService.PullRequestService;
      const result = yield* service.list({ state: "open" });
      assert.equal(result.viewer, null);
      assert.deepStrictEqual(
        result.errors.map((error) => [error.repository, error.reason]),
        [["octocat/example-app", "unauthenticated"]],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps the listing when the account-wide search fails", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      listAnswers({
        list: oneOpenRow,
        authored: () =>
          Effect.fail(
            new GitHubCli.GitHubCliError({
              operation: "execute",
              detail: "API rate limit exceeded for user.",
            }),
          ),
      });

      const service = yield* PullRequestService.PullRequestService;
      const result = yield* service.list({ state: "open" });

      assert.deepStrictEqual(
        result.entries.map((entry) => entry.number),
        [1],
      );
      assert.equal(result.errors.length, 1);
      assert.equal(result.errors[0]?.projectId, "project-app");
      assert.equal(result.errors[0]?.repository, null);
      assert.equal(result.errors[0]?.reason, "rate-limited");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("leaves the search alone for a caller that only wants the workspace", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      listAnswers({
        list: oneOpenRow,
        authored: () => Effect.sync(() => assert.fail("the search ran for a workspace-only list")),
      });

      const service = yield* PullRequestService.PullRequestService;
      const result = yield* service.list({ state: "open", includeAuthored: false });

      assert.deepStrictEqual(
        result.entries.map((entry) => entry.origin),
        ["workspace"],
      );
    }).pipe(Effect.provide(layer)),
  );
});

describe("PullRequestService pull request reads", () => {
  const reference = pullRequestReference;

  it.effect("refuses a pull request whose project is not one this workspace reads", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      hostAnswers();

      const service = yield* PullRequestService.PullRequestService;
      const error = yield* service
        .detail({ ...reference, projectId: ProjectId.make("project-gone") })
        .pipe(Effect.flip);

      assert.equal(error.detail, "Pull request is not in this workspace.");
      assert.deepStrictEqual(mockExecute.mock.calls, []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("reads a repository the project's own remote does not point at", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      hostAnswers();

      const service = yield* PullRequestService.PullRequestService;
      const detail = yield* service.detail({ ...reference, repository: "openai/codex" });

      assert.equal(detail.repository, "openai/codex");
      // The project is only the checkout the tool runs in; the repository is
      // whichever one the reference names.
      assert.deepStrictEqual(prCalls("view")[0]?.args.slice(0, 5), [
        "pr",
        "view",
        "12",
        "--repo",
        "openai/codex",
      ]);
      assert.deepStrictEqual(
        mockExecute.mock.calls
          .map(([input]) => input.args)
          .filter((args) => args[0] === "api" && args[1] !== "graphql"),
        [["api", "repos/openai/codex"]],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("compares the branch with its base again on a forced read, not on a poll", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      hostAnswers({ detail: () => detailJson({ headRefOid: "9e0b7a1" }) });
      const service = yield* PullRequestService.PullRequestService;
      const comparisons = () =>
        mockExecute.mock.calls.filter(
          ([input]) => input.args[1] === "graphql" && (input.stdin ?? "").includes("compare("),
        ).length;

      yield* service.detail(reference);
      // Past the detail's own cache: the next poll goes to the host.
      yield* TestClock.adjust("16 seconds");
      yield* service.detail(reference);
      assert.equal(comparisons(), 1);
      yield* service.detail({ ...reference, force: true });
      assert.equal(comparisons(), 2);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("reports what the viewer may do and how the repository allows a merge", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      let author = "hubot";
      hostAnswers({
        repository: repositoryJson({ push: false, merge: false, autoMerge: false }),
        detail: () => detailJson({ author }),
      });

      const service = yield* PullRequestService.PullRequestService;
      const theirs = yield* service.detail(reference);

      assert.deepStrictEqual(theirs.viewer, {
        canWrite: false,
        writeAccess: "denied",
        canReview: true,
        canManage: false,
      });
      assert.deepStrictEqual(theirs.mergeMethods, ["squash", "rebase"]);
      // A repository with auto-merge switched off is never offered the switch;
      // everything else the host can do stays.
      assert.equal(theirs.capabilities.actions.includes("enable-auto-merge"), false);
      assert.equal(theirs.capabilities.actions.includes("merge"), true);

      author = "OctoCat";
      const mine = yield* service.detail({ ...reference, force: true });

      // The author may close and rewrite their own pull request without any
      // rights over the repository it is aimed at.
      assert.deepStrictEqual(mine.viewer, {
        canWrite: false,
        writeAccess: "denied",
        canReview: false,
        canManage: true,
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "carries explicit unknown write access without setting canWrite or viewerCanWrite to true",
    () =>
      Effect.gen(function* () {
        onlyGitHubProject();
        const provider: PullRequestProviderApi = {
          ...stubProvider(GITHUB_PULL_REQUEST_CAPABILITIES),
          listChangeRequests: () =>
            Effect.succeed([
              {
                number: 1,
                title: "Unknown write access PR",
                url: "https://github.com/octocat/example-app/pull/1",
                author: { login: "hubot", isBot: false, avatarUrl: null },
                headBranch: "feature/unknown-access",
                baseBranch: "main",
                state: "open",
                isDraft: false,
                additions: 1,
                deletions: 0,
                createdAt: "2026-08-30T10:00:00.000Z",
                updatedAt: "2026-08-31T10:00:00.000Z",
                reviewRequestedLogins: [],
                labels: [],
              },
            ]),
          getChangeRequest: () =>
            Effect.succeed({
              number: 1,
              title: "Unknown write access PR",
              body: "Body",
              url: "https://github.com/octocat/example-app/pull/1",
              author: { login: "hubot", isBot: false, avatarUrl: null },
              headBranch: "feature/unknown-access",
              baseBranch: "main",
              state: "open",
              isDraft: false,
              mergeability: "mergeable",
              additions: 1,
              deletions: 0,
              changedFiles: 1,
              createdAt: "2026-08-30T10:00:00.000Z",
              updatedAt: "2026-08-31T10:00:00.000Z",
              mergedAt: null,
              closedAt: null,
              reviewRequestedLogins: [],
              reviewers: [],
              labels: [],
              checks: [],
              baseComparison: "unknown",
              behindBy: null,
            }),
          getRepositoryAccess: () =>
            Effect.succeed({
              writeAccess: "unknown",
              mergeMethods: ["merge", "squash"],
              defaultBranch: "main",
            }),
        };
        const unknownAccessLayer = PullRequestService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(PullRequestProviderRegistry, fromProviders([provider])),
              projectionsLayer,
              PullRequestObservations.layer,
            ),
          ),
        );

        const [listed, detail] = yield* Effect.gen(function* () {
          const service = yield* PullRequestService.PullRequestService;
          return [
            yield* service.list({ state: "open" }),
            yield* service.detail(reference),
          ] as const;
        }).pipe(Effect.provide(unknownAccessLayer));

        assert.equal(listed.entries[0]?.viewerCanWrite, undefined);
        assert.equal(listed.entries[0]?.viewerWriteAccess, "unknown");
        assert.deepStrictEqual(detail.viewer, {
          canWrite: false,
          writeAccess: "unknown",
          canReview: true,
          canManage: false,
        });
      }),
  );

  it.effect("reads again past a cached read of another commit than the one pushed", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      let head = "9e0b7a1";
      hostAnswers({ detail: () => detailJson({ headRefOid: head }) });

      const service = yield* PullRequestService.PullRequestService;
      assert.equal((yield* service.detail(reference)).headSha, "9e0b7a1");

      // The branch is pushed while the read of the commit before sits cached.
      head = "c3d4e5f";
      const pushed = yield* service.detail({ ...reference, expectedHeadSha: "c3d4e5f" });
      assert.equal(pushed.headSha, "c3d4e5f");
      // A read of the commit the caller expects is served from the cache, and
      // the repository's settings were never dropped along the way.
      yield* service.detail({ ...reference, expectedHeadSha: "c3d4e5f" });
      expect(prCalls("view")).toHaveLength(2);
      expect(
        mockExecute.mock.calls.filter(
          ([input]) => input.args[0] === "api" && input.args[1] !== "graphql",
        ),
      ).toHaveLength(1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("posts a comment from a body file and drops that pull request's cached reads", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      let commentBody: string | null = null;
      hostAnswers({
        onWrite: (args) => {
          commentBody = bodyFileContents(args);
          return "https://github.com/octocat/example-app/pull/12#issuecomment-1\n";
        },
      });

      const service = yield* PullRequestService.PullRequestService;
      yield* service.detail(reference);
      yield* service.activity(reference);
      yield* service.detail(reference);
      expect(prCalls("view")).toHaveLength(2);

      const searches = () =>
        mockExecute.mock.calls.filter(([input]) => input.stdin?.includes("search(query:"));
      yield* service.list({ state: "closed" });
      expect(searches()).toHaveLength(1);
      const result = yield* service.comment({ ...reference, body: "Looks good to me" });
      yield* service.list({ state: "closed" });
      expect(searches()).toHaveLength(2);
      expect(prListCalls()).toHaveLength(2);

      assert.equal(result.url, "https://github.com/octocat/example-app/pull/12#issuecomment-1");
      assert.equal(commentBody, "Looks good to me");
      const commentArgs = prCalls("comment")[0]?.args ?? [];
      assert.deepStrictEqual(commentArgs.slice(0, 5), [
        "pr",
        "comment",
        "12",
        "--repo",
        "octocat/example-app",
      ]);
      assert.equal(commentArgs.includes("Looks good to me"), false);

      yield* service.detail(reference);
      yield* service.activity(reference);
      expect(prCalls("view")).toHaveLength(4);
    }).pipe(Effect.provide(layer)),
  );
});

describe("PullRequestService pull request actions", () => {
  const reference = pullRequestReference;

  it.effect("refuses a merge method the repository does not allow before running gh", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      hostAnswers({ repository: repositoryJson({ squash: false }) });

      const service = yield* PullRequestService.PullRequestService;
      const error = yield* service
        .runAction({ ...reference, action: "merge", mergeMethod: "squash" })
        .pipe(Effect.flip);

      assert.equal(error.detail, "This repository does not allow a squash merge.");
      assert.deepStrictEqual(prCalls("merge"), []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("merges with the repository's first allowed method when the caller names none", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      hostAnswers({ repository: repositoryJson({ merge: false }) });

      const service = yield* PullRequestService.PullRequestService;
      yield* service.runAction({ ...reference, action: "merge" });

      assert.deepStrictEqual(prCalls("merge")[0]?.args, [
        "pr",
        "merge",
        "12",
        "--repo",
        "octocat/example-app",
        "--squash",
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("turns a pull request back into a draft and answers with the host's fresh state", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      let isDraft = false;
      hostAnswers({
        detail: () => detailJson({ isDraft }),
        onWrite: () => {
          isDraft = true;
          return "";
        },
      });

      const service = yield* PullRequestService.PullRequestService;
      const before = yield* service.detail(reference);
      assert.equal(before.isDraft, false);
      yield* service.list({ state: "open" });

      const result = yield* service.runAction({ ...reference, action: "draft" });

      assert.deepStrictEqual(result, { state: "open", isDraft: true });
      assert.deepStrictEqual(prCalls("ready")[0]?.args, [
        "pr",
        "ready",
        "12",
        "--repo",
        "octocat/example-app",
        "--undo",
      ]);

      yield* service.list({ state: "open" });
      expect(prListCalls()).toHaveLength(2);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses a request for changes with no comment before running gh", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      hostAnswers();

      const service = yield* PullRequestService.PullRequestService;
      const error = yield* service
        .submitReview({ ...reference, verdict: "request-changes", body: "   ", comments: [] })
        .pipe(Effect.flip);

      assert.equal(error.detail, "Requesting changes needs a comment.");
      assert.deepStrictEqual(prCalls("review"), []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("approves without a body file and drops that pull request's cached reads", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      hostAnswers({
        onWrite: () => "https://github.com/octocat/example-app/pull/12#pullrequestreview-1\n",
      });

      const service = yield* PullRequestService.PullRequestService;
      yield* service.detail(reference);

      const result = yield* service.submitReview({
        ...reference,
        verdict: "approve",
        body: "",
        comments: [],
      });

      assert.equal(
        result.url,
        "https://github.com/octocat/example-app/pull/12#pullrequestreview-1",
      );
      assert.deepStrictEqual(prCalls("review")[0]?.args, [
        "pr",
        "review",
        "12",
        "--repo",
        "octocat/example-app",
        "--approve",
      ]);

      yield* service.detail(reference);
      expect(prCalls("view")).toHaveLength(2);
    }).pipe(Effect.provide(layer)),
  );
});

/** One pull request as GitHub's lookup document reads it. */
const lookupNode = (input: {
  readonly number: number;
  readonly headRefName: string;
  readonly state: "OPEN" | "MERGED" | "CLOSED";
  readonly isCrossRepository?: boolean;
}) => ({
  ...pullRequestRow({ number: input.number, author: "octocat" }),
  headRefName: input.headRefName,
  state: input.state,
  mergedAt: input.state === "MERGED" ? "2026-10-21T16:46:35Z" : null,
  closedAt: input.state === "OPEN" ? null : "2026-10-21T16:46:35Z",
  isCrossRepository: input.isCrossRepository ?? false,
  isInMergeQueue: false,
  autoMergeRequest: null,
});

/**
 * A repository's pull requests as GitHub's GraphQL answers a lookup: each
 * aliased number and branch from the document's variables. A number it has
 * no pull request for fails the whole request, as GitHub does.
 */
const lookupHost = (pullRequests: ReadonlyArray<ReturnType<typeof lookupNode>>) => {
  mockExecute.mockImplementation((input) => {
    const { variables } = JSON.parse(input.stdin ?? "{}") as {
      readonly variables: Record<string, string | number>;
    };
    const repository: Record<string, unknown> = { defaultBranchRef: { name: "main" } };
    for (const [name, value] of Object.entries(variables)) {
      if (/^n\d+$/.test(name)) {
        const found = pullRequests.find((pullRequest) => pullRequest.number === value);
        if (found === undefined) {
          return Effect.fail(
            new GitHubCli.GitHubCliError({
              operation: "execute",
              detail: "Pull request not found. Check the PR number or URL and try again.",
            }),
          );
        }
        repository[name] = found;
      }
      if (/^b\d+$/.test(name)) {
        const onBranch = pullRequests.filter((pullRequest) => pullRequest.headRefName === value);
        const page = (states: ReadonlyArray<string>) => ({
          pageInfo: { hasNextPage: false },
          nodes: onBranch.filter((pullRequest) => states.includes(pullRequest.state)),
        });
        repository[`bo${name.slice(1)}`] = page(["OPEN"]);
        repository[`bs${name.slice(1)}`] = page(["MERGED", "CLOSED"]);
      }
    }
    return Effect.succeed(processOutput(JSON.stringify({ data: { repository } })));
  });
};

/** What each lookup request asked GitHub about, in the order they went. */
const lookupRequests = () =>
  mockExecute.mock.calls.map(([input]) =>
    Object.entries(
      (JSON.parse(input.stdin ?? "{}") as { readonly variables: Record<string, unknown> })
        .variables,
    )
      .filter(([name]) => name !== "owner" && name !== "name")
      .map(([, value]) => value),
  );

const lookupTarget = {
  projectId: ProjectId.make("project-app"),
  repository: "octocat/example-app",
};

describe("PullRequestService.lookup", () => {
  const merged545 = lookupNode({ number: 545, headRefName: "fix/agent-env", state: "MERGED" });

  it.effect("shares GitHub branch reads across validated sibling projects", () =>
    Effect.gen(function* () {
      withProjects(
        ["project-app", "sibling"].map((id) =>
          project({ id, title: id, provider: "github", repository: lookupTarget.repository }),
        ),
      );
      lookupHost([merged545]);
      const service = yield* PullRequestService.PullRequestService;
      const read = (id: string) =>
        service.lookup({
          ...lookupTarget,
          projectId: ProjectId.make(id),
          items: [{ branch: "fix/agent-env" }],
        });
      const results = yield* Effect.all([read("project-app"), read("sibling")], { concurrency: 2 });
      assert.deepStrictEqual(
        results.map((result) => result.answers[0]?.pullRequest?.number),
        [545, 545],
      );
      assert.equal(mockExecute.mock.calls.length, 1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("answers what the listings no longer carry, and keeps only a merge for good", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      lookupHost([
        merged545,
        lookupNode({ number: 544, headRefName: "fix/issue-542", state: "MERGED" }),
        // A fork's pull request from a branch of the same name is not the thread's.
        lookupNode({
          number: 600,
          headRefName: "fix/issue-542",
          state: "OPEN",
          isCrossRepository: true,
        }),
      ]);
      const service = yield* PullRequestService.PullRequestService;
      const items = [{ number: 545 }, { branch: "fix/issue-542" }, { branch: "never-pushed" }];

      const first = yield* service.lookup({ ...lookupTarget, items });
      assert.isTrue(first.supported);
      assert.deepStrictEqual(
        first.answers.map((answer) => [answer.item, answer.pullRequest?.number ?? null]),
        [
          [{ number: 545 }, 545],
          [{ branch: "fix/issue-542" }, 544],
          [{ branch: "never-pushed" }, null],
        ],
      );
      assert.equal(first.answers[0]?.pullRequest?.state, "merged");

      // Callers asking at about the same time share one read.
      yield* service.lookup({ ...lookupTarget, items });
      assert.equal(mockExecute.mock.calls.length, 1);

      // Later, a branch may have taken a new pull request; a merged number cannot change.
      yield* TestClock.adjust("14 minutes");
      yield* service.lookup({ ...lookupTarget, items });
      assert.equal(lookupRequests().length, 1);
      yield* TestClock.adjust("1 minute");
      yield* service.lookup({ ...lookupTarget, items });
      assert.deepStrictEqual(lookupRequests()[1], ["never-pushed"]);
      yield* TestClock.adjust("15 minutes");
      yield* service.lookup({ ...lookupTarget, items });
      assert.deepStrictEqual(lookupRequests()[2], ["fix/issue-542", "never-pushed"]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps an older branch read from caching a miss after a new open list", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      lookupHost([]);
      const answer = mockExecute.getMockImplementation()!;
      const gate = yield* Deferred.make<void>();
      mockExecute.mockImplementationOnce((input) =>
        Deferred.await(gate).pipe(Effect.andThen(answer(input))),
      );
      const service = yield* PullRequestService.PullRequestService;
      const input = { ...lookupTarget, items: [{ branch: "new" }] };
      const first = yield* service.lookup(input).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("1 second");
      const row = lookupNode({ number: 42, headRefName: "new", state: "OPEN" });
      listAnswers({
        list: () => Effect.succeed(processOutput(JSON.stringify([row]))),
        repository: () => Effect.succeed(processOutput(repositoryJson())),
      });
      yield* service.list({ state: "open", includeAuthored: false });
      yield* Deferred.succeed(gate, undefined);
      assert.isNull((yield* Fiber.join(first)).answers[0]?.pullRequest);
      lookupHost([row]);
      assert.equal((yield* service.lookup(input)).answers[0]?.pullRequest?.number, 42);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("forces a fresh branch answer after PR creation", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      lookupHost([]);
      const service = yield* PullRequestService.PullRequestService;
      const input = { ...lookupTarget, items: [{ branch: "new" }] };
      assert.isNull((yield* service.lookup(input)).answers[0]?.pullRequest);
      lookupHost([lookupNode({ number: 1, headRefName: "new", state: "OPEN" })]);
      assert.equal(
        (yield* service.lookup({ ...input, force: true })).answers[0]?.pullRequest?.number,
        1,
      );
      assert.equal((yield* service.lookup(input)).answers[0]?.pullRequest?.number, 1);
      assert.equal(lookupRequests().length, 2);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("expires open branches before closed branches and numbers", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      lookupHost([
        lookupNode({ number: 1, headRefName: "active", state: "OPEN" }),
        lookupNode({ number: 2, headRefName: "done", state: "CLOSED" }),
      ]);
      const service = yield* PullRequestService.PullRequestService;
      const read = () =>
        service.lookup({
          ...lookupTarget,
          items: [{ branch: "active" }, { branch: "done" }, { number: 2 }],
        });
      yield* read();
      yield* TestClock.adjust("30 seconds");
      yield* read();
      assert.deepStrictEqual(lookupRequests()[1], ["active"]);
      yield* TestClock.adjust("29 minutes");
      yield* read();
      assert.deepStrictEqual(lookupRequests()[2], ["active"]);
      yield* TestClock.adjust("30 seconds");
      yield* read();
      assert.sameMembers(lookupRequests()[3]!, ["active", "done", 2]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("rechecks missing and reused branches when an open list sees a new PR", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      lookupHost([merged545]);
      const service = yield* PullRequestService.PullRequestService;
      const read = () =>
        service.lookup({
          ...lookupTarget,
          items: [{ branch: "new" }, { branch: "fix/agent-env" }],
        });
      yield* read();
      yield* TestClock.adjust("1 second");
      const rows = ["new", "fix/agent-env"].map((headRefName, i) =>
        lookupNode({ headRefName, number: 550 + i, state: "OPEN" }),
      );
      listAnswers({
        list: () => Effect.succeed(processOutput(JSON.stringify(rows))),
        repository: () => Effect.succeed(processOutput(repositoryJson())),
      });
      yield* service.list({ state: "open", includeAuthored: false });
      lookupHost(rows);
      const result = yield* read();
      assert.deepStrictEqual(
        result.answers.map((answer) => answer.pullRequest?.number),
        [550, 551],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "reuses a listed number only until its original expiry and still looks up branches",
    () =>
      Effect.gen(function* () {
        onlyGitHubProject();
        const row = {
          ...pullRequestRow({ number: 1, author: "hubot" }),
          id: "PR_1",
          autoMergeRequest: null,
          isInMergeQueue: true,
        };
        listAnswers({
          list: () => Effect.succeed(processOutput(JSON.stringify([row]))),
          repository: () => Effect.succeed(processOutput(repositoryJson())),
        });
        const service = yield* PullRequestService.PullRequestService;
        const list = yield* service.list({ state: "open", includeAuthored: false });
        assert.equal(list.entries[0]?.autoMergeEnabled, true);
        mockExecute.mockClear();
        lookupHost([lookupNode({ number: 1, headRefName: "feature/1", state: "OPEN" })]);
        yield* TestClock.adjust("10 seconds");
        const result = yield* service.lookup({
          ...lookupTarget,
          items: [{ number: 1 }, { branch: "feature/1" }],
        });
        assert.equal(result.answers[0]?.pullRequest?.autoMergeEnabled, true);
        assert.equal(result.answers[0]?.cacheAgeMs, 10_000);
        assert.equal(result.answers[0]?.observedAt, list.entries[0]?.observedAt);
        assert.deepStrictEqual(lookupRequests(), [["feature/1"]]);
        yield* TestClock.adjust("20 seconds");
        yield* service.lookup({ ...lookupTarget, items: [{ number: 1 }] });
        assert.deepStrictEqual(lookupRequests(), [["feature/1"], [1]]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "refreshes staggered open numbers in the next GitHub batch without polling early on their own",
    () =>
      Effect.gen(function* () {
        onlyGitHubProject();
        const open = lookupNode({ number: 544, headRefName: "topic", state: "OPEN" });
        lookupHost([
          open,
          merged545,
          lookupNode({ number: 546, headRefName: "new", state: "OPEN" }),
        ]);
        const service = yield* PullRequestService.PullRequestService;
        const read = (...numbers: number[]) =>
          service.lookup({ ...lookupTarget, items: numbers.map((number) => ({ number })) });
        yield* read(544, 545);
        yield* TestClock.adjust("20 seconds");
        const cached = yield* read(544);
        assert.equal(cached.answers[0]?.cacheAgeMs, 20_000);
        const refreshed = yield* read(544, 545, 546);
        assert.equal(refreshed.answers[0]?.cacheAgeMs ?? 0, 0);
        assert.deepStrictEqual(lookupRequests(), [
          [544, 545],
          [546, 544],
        ]);
        yield* TestClock.adjust("20 seconds");
        yield* read(544, 546);
        assert.equal(lookupRequests().length, 2);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("splits a request around a number GitHub has no pull request for", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      lookupHost([merged545]);
      const service = yield* PullRequestService.PullRequestService;

      const result = yield* service.lookup({
        ...lookupTarget,
        items: [{ number: 545 }, { number: 9999 }],
      });

      assert.deepStrictEqual(
        result.answers.map((answer) => [answer.item, answer.pullRequest?.state ?? null]),
        [
          [{ number: 545 }, "merged"],
          [{ number: 9999 }, null],
        ],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("asks the host only for what an earlier caller left unanswered", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      lookupHost([
        merged545,
        lookupNode({ number: 547, headRefName: "feat/links", state: "MERGED" }),
      ]);
      const answer = mockExecute.getMockImplementation()!;
      const gate = yield* Deferred.make<void>();
      // The first read is still with the host when the second caller asks.
      mockExecute.mockImplementationOnce((input) =>
        Deferred.await(gate).pipe(Effect.andThen(answer(input))),
      );
      const service = yield* PullRequestService.PullRequestService;

      const spans: Tracer.NativeSpan[] = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          if (span.name === "PullRequestService.lookup") spans.push(span);
          return span;
        },
      });
      const first = yield* service
        .lookup({ ...lookupTarget, items: [{ number: 545 }] })
        .pipe(Effect.withTracer(tracer), Effect.forkChild);
      yield* Effect.yieldNow;
      const second = yield* service
        .lookup({ ...lookupTarget, items: [{ number: 545 }, { number: 547 }] })
        .pipe(Effect.withTracer(tracer), Effect.forkChild);
      yield* Effect.yieldNow;
      // What nobody else is reading goes out at once, without queueing behind
      // the first read; what the first is reading is waited for, not read twice.
      assert.deepStrictEqual(lookupRequests(), [[545], [547]]);
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(first);
      const result = yield* Fiber.join(second);

      yield* service
        .lookup({ ...lookupTarget, items: [{ number: 545 }] })
        .pipe(Effect.withTracer(tracer));
      assert.deepStrictEqual(
        spans.map((span) => Object.fromEntries(span.attributes)),
        [
          { input_count: 1, cache_hits: 0, in_flight_joins: 0, provider_count: 1, force: false },
          { input_count: 2, cache_hits: 0, in_flight_joins: 1, provider_count: 1, force: false },
          { input_count: 1, cache_hits: 1, in_flight_joins: 0, provider_count: 0, force: false },
        ],
      );
      assert.equal(mockExecute.mock.calls.length, 2);
      assert.deepStrictEqual(
        result.answers.map((entry) => entry.pullRequest?.number),
        [545, 547],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("lets a later caller read an item whose first read was cut short", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      lookupHost([merged545]);
      const answer = mockExecute.getMockImplementation()!;
      // The first read never comes back from the host.
      mockExecute.mockImplementationOnce((input) =>
        Effect.never.pipe(Effect.andThen(answer(input))),
      );
      const service = yield* PullRequestService.PullRequestService;

      const cutShort = yield* service
        .lookup({ ...lookupTarget, items: [{ number: 545 }] })
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(cutShort);
      const result = yield* service.lookup({ ...lookupTarget, items: [{ number: 545 }] });

      assert.equal(result.answers[0]?.pullRequest?.number, 545);
      assert.equal(mockExecute.mock.calls.length, 2);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("tells the caller a host that cannot be asked this way is not supported", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      const service = yield* PullRequestService.PullRequestService;
      const result = yield* service.lookup({ ...lookupTarget, items: [{ number: 545 }] });
      assert.deepStrictEqual(result, { supported: false, answers: [] });
    }).pipe(Effect.provide(layerWithCapabilities(GITHUB_PULL_REQUEST_CAPABILITIES))),
  );
});

describe("PullRequestService capabilities", () => {
  const reference = pullRequestReference;

  it.effect("refuses what the host cannot do before it reaches the host", () =>
    Effect.gen(function* () {
      onlyGitHubProject();

      const service = yield* PullRequestService.PullRequestService;
      const error = yield* service
        .setThreadResolution({ ...reference, threadId: "PRRT_1", resolved: true })
        .pipe(Effect.flip);

      assert.equal(error.detail, "This host cannot resolve a review conversation.");
    }).pipe(
      Effect.provide(
        layerWithCapabilities({
          ...GITHUB_PULL_REQUEST_CAPABILITIES,
          review: { ...GITHUB_PULL_REQUEST_CAPABILITIES.review, resolve: false },
        }),
      ),
    ),
  );

  it.effect("refuses an action the host does not list", () =>
    Effect.gen(function* () {
      onlyGitHubProject();

      const service = yield* PullRequestService.PullRequestService;
      const error = yield* service
        .runAction({ ...reference, action: "update-branch" })
        .pipe(Effect.flip);

      assert.equal(error.detail, "This host cannot update branch a pull request.");
    }).pipe(
      Effect.provide(
        layerWithCapabilities({
          ...GITHUB_PULL_REQUEST_CAPABILITIES,
          actions: ["merge", "close"],
        }),
      ),
    ),
  );
});

describe("PullRequestService viewed files", () => {
  const samplePatchV1 = [
    "diff --git a/src/app.ts b/src/app.ts",
    "index 1111111..2222222 100644",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -1 +1,2 @@",
    " const a = 1;",
    "+const b = 2;",
    "",
  ].join("\n");

  const samplePatchV2 = [
    "diff --git a/src/app.ts b/src/app.ts",
    "index 1111111..3333333 100644",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -1 +1,2 @@",
    " const a = 1;",
    "+const b = 3;",
    "",
  ].join("\n");

  it.effect(
    "overlays GitHub viewed state and updates it in place without re-fetching the diff",
    () =>
      Effect.gen(function* () {
        onlyGitHubProject();
        let diffCalls = 0;
        let viewedReads = 0;
        mockExecute.mockImplementation((input) => {
          if (input.args[0] === "pr" && input.args[1] === "diff") {
            diffCalls += 1;
            return Effect.succeed(processOutput(samplePatchV1));
          }
          const body = JSON.parse(input.stdin ?? "{}") as { query?: string };
          if (body.query?.includes("viewerViewedState")) {
            viewedReads += 1;
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  data: {
                    repository: {
                      pullRequest: {
                        id: "PR_node_1",
                        files: {
                          nodes: [{ path: "src/app.ts", viewerViewedState: "UNVIEWED" }],
                          pageInfo: { hasNextPage: false, endCursor: null },
                        },
                      },
                    },
                  },
                }),
              ),
            );
          }
          if (body.query?.includes("markFileAsViewed")) {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  data: { markFileAsViewed: { pullRequest: { id: "PR_node_1" } } },
                }),
              ),
            );
          }
          return Effect.succeed(processOutput("{}"));
        });

        const service = yield* PullRequestService.PullRequestService;
        const firstDiff = yield* service.diff(pullRequestReference);
        assert.equal(firstDiff.viewedStateSource, "host");
        assert.equal(firstDiff.viewedFiles?.[0]?.path, "src/app.ts");
        assert.equal(firstDiff.viewedFiles?.[0]?.state, "unviewed");

        const updated = yield* service.setFileViewed({
          ...pullRequestReference,
          path: "src/app.ts",
          viewed: true,
        });
        assert.deepStrictEqual(updated, {
          path: "src/app.ts",
          state: "viewed",
          source: "host",
        });

        const secondDiff = yield* service.diff(pullRequestReference);
        assert.equal(secondDiff.viewedFiles?.[0]?.state, "viewed");
        assert.equal(diffCalls, 1);
        assert.equal(viewedReads, 1);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "persists non-GitHub viewed files in SQLite, transitions changed files to dismissed, and isolates repos sharing a PR number",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        let currentPatch = samplePatchV1;
        const gitlabProvider: PullRequestProviderApi = {
          ...stubProvider(GITHUB_PULL_REQUEST_CAPABILITIES),
          kind: "gitlab",
          getDiff: () => Effect.succeed({ patch: currentPatch, truncated: false }),
        };
        const projectOne = project({
          id: "gl-1",
          title: "Repo One",
          provider: "gitlab",
          repository: "group/repo-one",
        });
        const projectTwo = project({
          id: "gl-2",
          title: "Repo Two",
          provider: "gitlab",
          repository: "group/repo-two",
        });
        mockGetShellSnapshot.mockImplementation(() =>
          Effect.succeed({
            snapshotSequence: 1,
            projects: [projectOne, projectTwo],
            threads: [],
            updatedAt: "2026-08-31T10:00:00.000Z",
          }),
        );

        const sqliteLayer = PullRequestService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(PullRequestProviderRegistry, fromProviders([gitlabProvider])),
              projectionsLayer,
              PullRequestObservations.layer,
              PullRequestViewedFilesStore.layer,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* PullRequestService.PullRequestService;
          const refOne = { projectId: projectOne.id, repository: "group/repo-one", number: 42 };
          const refTwo = { projectId: projectTwo.id, repository: "group/repo-two", number: 42 };

          const initial = yield* service.diff(refOne);
          assert.equal(initial.viewedStateSource, "local");
          assert.equal(initial.viewedFiles?.[0]?.state, "unviewed");
          const digestV1 = initial.viewedFiles?.[0]?.digest;
          if (!digestV1) {
            return assert.fail("expected non-null diff digest");
          }

          yield* service.setFileViewed({
            ...refOne,
            path: "src/app.ts",
            viewed: true,
            fileDigest: digestV1,
          });

          const viewed = yield* service.diff(refOne);
          assert.equal(viewed.viewedFiles?.[0]?.state, "viewed");

          // Same PR number on a different repository must remain unviewed.
          const otherRepo = yield* service.diff(refTwo);
          assert.equal(otherRepo.viewedFiles?.[0]?.state, "unviewed");

          // When the file changes in a later push, the stored digest no longer
          // matches and the file transitions to "dismissed".
          currentPatch = samplePatchV2;
          const afterPush = yield* service.diff({ ...refOne, force: true });
          assert.equal(afterPush.viewedFiles?.[0]?.state, "dismissed");
        }).pipe(Effect.provide(sqliteLayer));
      }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect(
    "isolates identical owner/repo#number across github.com and GHES for listing, authored search, write access, and host mismatch checks",
    () =>
      Effect.gen(function* () {
        const cloudProject: OrchestrationProjectShell = {
          id: ProjectId.make("gh-cloud"),
          kind: "workspace",
          title: "Cloud App",
          workspaceRoot: "/workspaces/cloud-app",
          repositoryIdentity: {
            canonicalKey: "github.com/acme/app",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://github.com/acme/app.git",
            },
            displayName: "acme/app",
            provider: "github",
            host: "github.com",
            owner: "acme",
            name: "app",
          },
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-08-01T00:00:00.000Z",
          updatedAt: "2026-08-01T00:00:00.000Z",
        };
        const enterpriseProject: OrchestrationProjectShell = {
          ...cloudProject,
          id: ProjectId.make("gh-enterprise"),
          title: "Enterprise App",
          workspaceRoot: "/workspaces/enterprise-app",
          repositoryIdentity: {
            canonicalKey: "github.acme.internal/acme/app",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://github.acme.internal/acme/app.git",
            },
            displayName: "acme/app",
            provider: "github",
            host: "github.acme.internal",
            owner: "acme",
            name: "app",
          },
        };

        let activeProjects: ReadonlyArray<OrchestrationProjectShell> = [
          cloudProject,
          enterpriseProject,
        ];
        mockGetShellSnapshot.mockImplementation(() =>
          Effect.succeed({
            snapshotSequence: 1,
            projects: activeProjects,
            threads: [],
            updatedAt: "2026-08-31T10:00:00.000Z",
          }),
        );

        const authoredHosts: string[] = [];
        const provider: PullRequestProviderApi = {
          ...stubProvider(GITHUB_PULL_REQUEST_CAPABILITIES),
          kind: "github",
          getViewer: (input) =>
            Effect.succeed(input.host === "github.acme.internal" ? "corp-user" : "oss-user"),
          getRepositoryAccess: (input) =>
            Effect.succeed({
              writeAccess: input.host === "github.acme.internal" ? "allowed" : "denied",
              mergeMethods: ["squash"],
              defaultBranch: "main",
            }),
          listChangeRequests: (input) =>
            Effect.succeed([
              {
                number: 42,
                title:
                  input.host === "github.acme.internal" ? "Enterprise feature" : "Cloud feature",
                url: `https://${input.host}/acme/app/pull/42`,
                author: {
                  login: input.host === "github.acme.internal" ? "corp-user" : "someone-else",
                  avatarUrl: null,
                  isBot: false,
                },
                headBranch: "feat/42",
                baseBranch: "main",
                state: "open",
                isDraft: false,
                additions: 1,
                deletions: 0,
                createdAt: "2026-08-30T10:00:00Z",
                updatedAt: "2026-08-31T10:00:00Z",
                reviewRequestedLogins: [],
                labels: [],
              },
            ]),
          listAuthoredChangeRequests: (input) => {
            authoredHosts.push(input.host ?? "github.com");
            assert.deepStrictEqual(input.excludeRepositories, ["acme/app"]);
            input.onViewer?.(input.host === "github.acme.internal" ? "corp-user" : "oss-user");
            return Effect.succeed([
              {
                repository: "other/repo",
                number: 9,
                title: `Authored on ${input.host}`,
                url: `https://${input.host}/other/repo/pull/9`,
                author: {
                  login: input.host === "github.acme.internal" ? "corp-user" : "oss-user",
                  avatarUrl: null,
                  isBot: false,
                },
                headBranch: "feat/authored",
                baseBranch: "main",
                state: "open",
                isDraft: false,
                additions: 2,
                deletions: 0,
                createdAt: "2026-08-30T10:00:00Z",
                updatedAt: "2026-08-31T10:00:00Z",
                reviewRequestedLogins: [],
                labels: [],
                viewerCanWrite: input.host === "github.acme.internal",
              },
            ]);
          },
          getChangeRequest: (input) =>
            Effect.succeed({
              number: input.number,
              title: `Detail on ${input.host}`,
              body: "",
              url: `https://${input.host}/${input.repository}/pull/${input.number}`,
              author: { login: "corp-user", avatarUrl: null, isBot: false },
              headBranch: "feat/42",
              baseBranch: "main",
              state: "open",
              isDraft: false,
              additions: 1,
              deletions: 0,
              changedFiles: 1,
              mergeability: "mergeable",
              createdAt: "2026-08-30T10:00:00Z",
              updatedAt: "2026-08-31T10:00:00Z",
              mergedAt: null,
              closedAt: null,
              reviewers: [],
              labels: [],
              checks: [],
              reviewRequestedLogins: [],
              baseComparison: "up-to-date",
              behindBy: 0,
            }),
        };

        const customLayer = PullRequestService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(PullRequestProviderRegistry, fromProviders([provider])),
              projectionsLayer,
              PullRequestObservations.layer,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* PullRequestService.PullRequestService;
          const listed = yield* service.list({ state: "open" });

          assert.deepStrictEqual(authoredHosts.toSorted(), ["github.acme.internal", "github.com"]);
          assert.equal(listed.entries.length, 4);
          assert.ok(
            listed.entries
              .filter((entry) => entry.origin === "authored")
              .every((entry) => entry.viewerIsAuthor),
          );

          const cloudEntry = listed.entries.find(
            (entry) => entry.host === "github.com" && entry.origin === "workspace",
          );
          const enterpriseEntry = listed.entries.find(
            (entry) => entry.host === "github.acme.internal" && entry.origin === "workspace",
          );
          assert.equal(cloudEntry?.viewerCanWrite, false);
          assert.equal(cloudEntry?.viewerIsAuthor, false);
          assert.equal(enterpriseEntry?.viewerCanWrite, true);
          assert.equal(enterpriseEntry?.viewerIsAuthor, true);

          // Both cloud searches exclude acme/app. Only the workspace covers GHES too.
          authoredHosts.length = 0;
          const scoped = yield* service.list({ state: "open", projectId: cloudProject.id });
          assert.deepStrictEqual(authoredHosts, ["github.com"]);
          assert.deepStrictEqual(
            scoped.entries
              .filter((entry) => entry.origin === "authored")
              .map((entry) => entry.host),
            ["github.com"],
          );

          const detail = yield* service.detail({
            projectId: enterpriseProject.id,
            host: "github.acme.internal",
            repository: "acme/app",
            number: 42,
          });
          assert.equal(detail.host, "github.acme.internal");
          assert.equal(detail.title, "Detail on github.acme.internal");

          // If the project's remote switches hosts, a stale ref carrying the old host is rejected.
          const movedError = yield* service
            .detail({
              projectId: enterpriseProject.id,
              host: "github.com",
              repository: "acme/app",
              number: 42,
            })
            .pipe(Effect.flip);
          assert.match(movedError.detail, /different host/i);

          // Changing activeProjects simulates the checkout remote changing host; caches must stay isolated.
          activeProjects = [
            {
              ...enterpriseProject,
              repositoryIdentity: {
                ...enterpriseProject.repositoryIdentity!,
                canonicalKey: "github.com/acme/app",
                host: "github.com",
              },
            },
          ];
          const movedDetail = yield* service.detail({
            projectId: enterpriseProject.id,
            host: "github.com",
            repository: "acme/app",
            number: 42,
          });
          assert.equal(movedDetail.host, "github.com");
          assert.equal(movedDetail.title, "Detail on github.com");
        }).pipe(Effect.provide(customLayer));
      }),
  );

  it.effect(
    "qualifies Azure DevOps repositories, normalizes legacy bare refs, and rejects stale org/project writes",
    () =>
      Effect.gen(function* () {
        const orgA: OrchestrationProjectShell = {
          id: ProjectId.make("ado-a"),
          kind: "workspace",
          title: "Tools A",
          workspaceRoot: "/workspaces/tools-a",
          repositoryIdentity: {
            canonicalKey: "dev.azure.com/orga/proj1/_git/tools",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://dev.azure.com/orgA/proj1/_git/tools",
            },
            displayName: "orgA/proj1/_git/tools",
            provider: "azure-devops",
            host: "dev.azure.com",
            owner: "orgA",
            name: "tools",
          },
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-08-01T00:00:00.000Z",
          updatedAt: "2026-08-01T00:00:00.000Z",
        };
        const orgB: OrchestrationProjectShell = {
          ...orgA,
          id: ProjectId.make("ado-b"),
          title: "Tools B",
          workspaceRoot: "/workspaces/tools-b",
          repositoryIdentity: {
            canonicalKey: "dev.azure.com/orgb/proj2/_git/tools",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://dev.azure.com/orgB/proj2/_git/tools",
            },
            displayName: "orgB/proj2/_git/tools",
            provider: "azure-devops",
            host: "dev.azure.com",
            owner: "orgB",
            name: "tools",
          },
        };
        mockGetShellSnapshot.mockImplementation(() =>
          Effect.succeed({
            snapshotSequence: 1,
            projects: [orgA, orgB],
            threads: [],
            updatedAt: "2026-08-31T10:00:00.000Z",
          }),
        );

        const seenDetailRepos: string[] = [];
        const adoProvider: PullRequestProviderApi = {
          ...stubProvider(GITHUB_PULL_REQUEST_CAPABILITIES),
          kind: "azure-devops",
          getRepositoryAccess: () =>
            Effect.succeed({
              writeAccess: "unknown",
              mergeMethods: ["merge", "squash"],
              defaultBranch: "main",
            }),
          listChangeRequests: (input) =>
            Effect.succeed([
              {
                number: 7,
                title: `PR in ${input.repository}`,
                url: `https://dev.azure.com/${input.repository.replace(/\/([^/]+)$/, "/_git/$1")}/pullrequest/7`,
                author: { login: "alice", avatarUrl: null, isBot: false },
                headBranch: "feat/7",
                baseBranch: "main",
                state: "open",
                isDraft: false,
                additions: 0,
                deletions: 0,
                createdAt: "2026-08-30T10:00:00Z",
                updatedAt: "2026-08-31T10:00:00Z",
                reviewRequestedLogins: [],
                labels: [],
              },
            ]),
          getChangeRequest: (input) => {
            seenDetailRepos.push(input.repository);
            return Effect.succeed({
              number: input.number,
              title: `Detail for ${input.repository}`,
              body: "",
              url: `https://dev.azure.com/${input.repository.replace(/\/([^/]+)$/, "/_git/$1")}/pullrequest/${input.number}`,
              author: { login: "alice", avatarUrl: null, isBot: false },
              headBranch: "feat/7",
              baseBranch: "main",
              state: "open",
              isDraft: false,
              additions: 0,
              deletions: 0,
              changedFiles: 0,
              mergeability: "mergeable",
              createdAt: "2026-08-30T10:00:00Z",
              updatedAt: "2026-08-31T10:00:00Z",
              mergedAt: null,
              closedAt: null,
              reviewers: [],
              labels: [],
              checks: [],
              reviewRequestedLogins: [],
              baseComparison: "unknown",
              behindBy: null,
            });
          },
        };

        const customLayer = PullRequestService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(PullRequestProviderRegistry, fromProviders([adoProvider])),
              projectionsLayer,
              PullRequestObservations.layer,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* PullRequestService.PullRequestService;
          const listed = yield* service.list({ state: "open" });
          assert.deepStrictEqual(listed.entries.map((entry) => entry.repository).toSorted(), [
            "orgA/proj1/tools",
            "orgB/proj2/tools",
          ]);

          // Legacy client sending bare `tools` is normalized to `orgA/proj1/tools`.
          const legacyDetail = yield* service.detail({
            projectId: orgA.id,
            repository: "tools",
            number: 7,
          });
          assert.equal(legacyDetail.repository, "orgA/proj1/tools");
          assert.deepStrictEqual(seenDetailRepos, ["orgA/proj1/tools"]);

          // Stale qualified ref from orgA cannot touch orgB's project.
          const mismatch = yield* service
            .detail({
              projectId: orgB.id,
              host: "dev.azure.com",
              repository: "orgA/proj1/tools",
              number: 7,
            })
            .pipe(Effect.flip);
          assert.match(mismatch.detail, /different Azure DevOps repository/i);
        }).pipe(Effect.provide(customLayer));
      }),
  );

  it.effect("keeps distinct HTTPS ports on the same hostname separate when listing projects", () =>
    Effect.gen(function* () {
      const defaultPort: OrchestrationProjectShell = {
        id: ProjectId.make("ghes-443"),
        kind: "workspace",
        title: "GHES 443",
        workspaceRoot: "/workspaces/ghes-443",
        repositoryIdentity: {
          canonicalKey: "git.corp.internal/acme/app",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://git.corp.internal/acme/app.git",
          },
          displayName: "acme/app",
          provider: "github",
          host: "git.corp.internal",
          owner: "acme",
          name: "app",
        },
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-08-01T00:00:00.000Z",
        updatedAt: "2026-08-01T00:00:00.000Z",
      };
      const customPort: OrchestrationProjectShell = {
        ...defaultPort,
        id: ProjectId.make("ghes-8443"),
        title: "GHES 8443",
        workspaceRoot: "/workspaces/ghes-8443",
        repositoryIdentity: {
          ...defaultPort.repositoryIdentity!,
          host: "git.corp.internal:8443",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://git.corp.internal:8443/acme/app.git",
          },
        },
      };
      mockGetShellSnapshot.mockImplementation(() =>
        Effect.succeed({
          snapshotSequence: 1,
          projects: [defaultPort, customPort],
          threads: [],
          updatedAt: "2026-08-31T10:00:00.000Z",
        }),
      );

      const provider: PullRequestProviderApi = {
        ...stubProvider(GITHUB_PULL_REQUEST_CAPABILITIES),
        kind: "github",
        getViewer: () => Effect.succeed("will"),
        getRepositoryAccess: () =>
          Effect.succeed({
            writeAccess: "allowed",
            mergeMethods: ["squash"],
            defaultBranch: "main",
          }),
        listChangeRequests: (input) =>
          Effect.succeed([
            {
              number: 1,
              title: `PR on ${input.host}`,
              url: `https://${input.host}/acme/app/pull/1`,
              author: { login: "will", avatarUrl: null, isBot: false },
              headBranch: "feat/port",
              baseBranch: "main",
              state: "open",
              isDraft: false,
              additions: 1,
              deletions: 0,
              createdAt: "2026-08-30T10:00:00Z",
              updatedAt: "2026-08-31T10:00:00Z",
              reviewRequestedLogins: [],
              labels: [],
            },
          ]),
      };

      const customLayer = PullRequestService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(PullRequestProviderRegistry, {
              get: (kind) => (kind === "github" ? provider : null),
            }),
            projectionsLayer,
            PullRequestObservations.layer,
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const service = yield* PullRequestService.PullRequestService;
        const listed = yield* service.list({ state: "open", includeAuthored: false });
        assert.deepStrictEqual(listed.entries.map((entry) => entry.host).toSorted(), [
          "git.corp.internal",
          "git.corp.internal:8443",
        ]);
      }).pipe(Effect.provide(customLayer));
    }),
  );

  it.effect(
    "discards in-flight lookup and host viewed-file writes started before invalidateAuthCaches",
    () =>
      Effect.gen(function* () {
        const oldLookupStarted = yield* Deferred.make<void>();
        const releaseOldLookup = yield* Deferred.make<void>();
        const oldViewedStarted = yield* Deferred.make<void>();
        const releaseOldViewed = yield* Deferred.make<void>();
        let account = "alice";
        let lookupCalls = 0;
        let viewedCalls = 0;
        const projectId = ProjectId.make("auth-switch-project");
        mockGetShellSnapshot.mockImplementation(() =>
          Effect.succeed({
            snapshotSequence: 1,
            projects: [
              project({
                id: projectId,
                title: "Private repo",
                provider: "github",
                repository: "acme/repo",
              }),
            ],
            threads: [],
            updatedAt: "2026-08-31T10:00:00.000Z",
          }),
        );

        const provider: PullRequestProviderApi = {
          ...stubProvider(GITHUB_PULL_REQUEST_CAPABILITIES),
          kind: "github",
          lookupChangeRequests: () =>
            Effect.gen(function* () {
              lookupCalls += 1;
              const callAccount = account;
              if (lookupCalls === 1) {
                yield* Deferred.succeed(oldLookupStarted, undefined);
                yield* Deferred.await(releaseOldLookup);
              }
              return {
                numbers: new Map([
                  [
                    42,
                    {
                      number: 42,
                      title: `PR seen by ${callAccount}`,
                      url: "https://github.com/acme/repo/pull/42",
                      author: { login: callAccount, avatarUrl: null, isBot: false },
                      headBranch: "feat/private",
                      baseBranch: "main",
                      state: "merged" as const,
                      isDraft: false,
                      additions: 1,
                      deletions: 0,
                      createdAt: "2026-08-30T10:00:00Z",
                      updatedAt: "2026-08-31T10:00:00Z",
                      settledAt: "2026-08-31T10:00:00Z",
                      reviewRequestedLogins: [],
                      labels: [],
                    },
                  ],
                ]),
                branches: new Map(),
              };
            }),
          getDiff: () =>
            Effect.succeed({
              patch: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
              truncated: false,
            }),
          getViewedFiles: () =>
            Effect.gen(function* () {
              viewedCalls += 1;
              const callAccount = account;
              if (viewedCalls === 1) {
                yield* Deferred.succeed(oldViewedStarted, undefined);
                yield* Deferred.await(releaseOldViewed);
              }
              return {
                files: new Map<string, "viewed" | "unviewed">([
                  ["a.ts", callAccount === "alice" ? "viewed" : "unviewed"],
                ]),
                complete: true,
              };
            }),
        };

        const observationsLayer = PullRequestObservations.layer;
        const customLayer = Layer.mergeAll(
          PullRequestService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(PullRequestProviderRegistry, {
                  get: (kind) => (kind === "github" ? provider : null),
                }),
                projectionsLayer,
                observationsLayer,
              ),
            ),
          ),
          observationsLayer,
        );

        yield* Effect.gen(function* () {
          const service = yield* PullRequestService.PullRequestService;
          const observations = yield* PullRequestObservations.PullRequestObservations;

          // Hold both an old-account lookup and viewed-files diff open across an account switch.
          const oldLookupFiber = yield* service
            .lookup({
              projectId,
              repository: "acme/repo",
              items: [{ number: 42 }],
            })
            .pipe(Effect.forkChild);
          const oldDiffFiber = yield* service
            .diff({
              projectId,
              repository: "acme/repo",
              number: 42,
            })
            .pipe(Effect.forkChild);

          yield* Deferred.await(oldLookupStarted);
          yield* Deferred.await(oldViewedStarted);

          // Account switches while both old reads are still in flight.
          account = "bob";
          yield* service.invalidateAuthCaches!;

          // Release the old-account reads; their late results must NOT repopulate caches or observations.
          yield* Deferred.succeed(releaseOldLookup, undefined);
          yield* Deferred.succeed(releaseOldViewed, undefined);
          yield* Fiber.join(oldLookupFiber);
          yield* Fiber.join(oldDiffFiber);

          const knownAfterOldSettled = yield* observations.known({
            repositoryKey: "github.com/acme/repo",
            branch: "feat/private",
            urls: ["https://github.com/acme/repo/pull/42"],
          });
          assert.deepStrictEqual(knownAfterOldSettled, []);

          // New-account reads hit the provider fresh and never receive alice's cached data.
          const freshLookup = yield* service.lookup({
            projectId,
            repository: "acme/repo",
            items: [{ number: 42 }],
          });
          const freshDiff = yield* service.diff({
            projectId,
            repository: "acme/repo",
            number: 42,
          });

          assert.strictEqual(lookupCalls, 2);
          assert.strictEqual(viewedCalls, 2);
          assert.strictEqual(freshLookup.answers[0]?.pullRequest?.title, "PR seen by bob");
          assert.strictEqual(freshDiff.viewedFiles?.[0]?.state, "unviewed");

          const knownAfterFresh = yield* observations.known({
            repositoryKey: "github.com/acme/repo",
            branch: "feat/private",
            urls: ["https://github.com/acme/repo/pull/42"],
          });
          assert.strictEqual(knownAfterFresh.length, 1);
          assert.strictEqual(knownAfterFresh[0]?.title, "PR seen by bob");
        }).pipe(Effect.provide(customLayer));
      }),
  );

  it.effect(
    "propagates viewerCanUpdateBranch, invalidates diffCache on update-branch, forwards review commitId, and falls back when post-action readDetail fails",
    () =>
      Effect.gen(function* () {
        const projectId = ProjectId.make("project-service-pass2");
        withProjects([
          project({
            id: projectId,
            title: "Acme Repo",
            provider: "github",
            repository: "acme/repo",
          }),
        ]);

        let diffReads = 0;
        let failNextRead = false;
        let capturedCommitId: string | undefined;

        const baseProviderDetail = {
          number: 1256,
          title: "Stuck behind main",
          url: "https://github.com/acme/repo/pull/1256",
          author: { login: "alice", isBot: false, avatarUrl: null },
          headBranch: "fix/stuck",
          baseBranch: "main",
          headSha: "1111111",
          state: "open" as const,
          isDraft: false,
          additions: 12,
          deletions: 3,
          changedFiles: 1,
          createdAt: "2026-08-30T10:00:00Z",
          updatedAt: "2026-08-31T10:00:00Z",
          settledAt: null,
          mergedAt: null,
          closedAt: null,
          body: "Details",
          mergeability: "mergeable" as const,
          mergeGate: "blocked" as const,
          reviewDecision: "approved" as const,
          reviewRequestedLogins: [],
          reviewers: [],
          labels: [],
          checks: [],
          baseComparison: "behind" as const,
          behindBy: 4,
          viewerCanUpdateBranch: true,
          requiresUpToDateBranch: true,
          requiresConversationResolution: true,
          unresolvedThreadCount: 2,
        };

        const detailAsked = yield* Deferred.make<void>();
        const provider: PullRequestProviderApi = {
          ...stubProvider(GITHUB_PULL_REQUEST_CAPABILITIES),
          getViewer: () => Effect.succeed("alice"),
          // Answers only once the pull request was asked for too: neither waits for the other.
          getRepositoryAccess: () =>
            Deferred.await(detailAsked).pipe(
              Effect.as({
                writeAccess: "denied" as const,
                mergeMethods: ["squash" as const],
                defaultBranch: "main",
                autoMergeAllowed: true,
              }),
            ),
          getChangeRequest: () =>
            Deferred.succeed(detailAsked, undefined).pipe(
              Effect.andThen(
                Effect.suspend(() =>
                  failNextRead
                    ? Effect.fail({
                        _tag: "PullRequestProviderError" as const,
                        provider: "github" as const,
                        operation: "detail",
                        reason: "failed" as const,
                        detail: "temporary read failure",
                      } as never)
                    : Effect.succeed(baseProviderDetail),
                ),
              ),
            ),
          getDiff: () =>
            Effect.sync(() => {
              diffReads += 1;
              return {
                patch: `diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new${diffReads}\n`,
                truncated: false,
              };
            }),
          runAction: () => Effect.void,
          submitReview: (input) =>
            Effect.sync(() => {
              capturedCommitId = input.commitId;
              return { url: null };
            }),
        };

        const observationsLayer = PullRequestObservations.layer;
        const customLayer = Layer.mergeAll(
          PullRequestService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(PullRequestProviderRegistry, fromProviders([provider])),
                projectionsLayer,
                observationsLayer,
              ),
            ),
          ),
          observationsLayer,
        );

        yield* Effect.gen(function* () {
          const service = yield* PullRequestService.PullRequestService;
          const observations = yield* PullRequestObservations.PullRequestObservations;

          const detail = yield* service.detail({
            projectId,
            repository: "acme/repo",
            number: 1256,
          });
          assert.strictEqual(detail.viewer.canWrite, false);
          assert.strictEqual(detail.viewer.canUpdateBranch, true);
          assert.strictEqual(detail.requiresUpToDateBranch, true);
          assert.strictEqual(detail.requiresConversationResolution, true);
          assert.strictEqual(detail.unresolvedThreadCount, 2);
          const known = yield* observations.known({
            repositoryKey: "github.com/acme/repo",
            branch: "fix/stuck",
            urls: [detail.url],
          });
          assert.strictEqual(known[0]?.needsBranchUpdate, true);

          // Load diff, then update-branch invalidates the cached diff.
          const firstDiff = yield* service.diff({
            projectId,
            repository: "acme/repo",
            number: 1256,
          });
          assert.strictEqual(firstDiff.headSha, "1111111");
          yield* service.diff({ projectId, repository: "acme/repo", number: 1256 });
          assert.strictEqual(diffReads, 1);

          yield* service.runAction({
            projectId,
            repository: "acme/repo",
            number: 1256,
            action: "update-branch",
          });
          yield* service.diff({ projectId, repository: "acme/repo", number: 1256 });
          assert.strictEqual(diffReads, 2);

          // submitReview forwards commitId to the provider.
          yield* service.submitReview({
            projectId,
            repository: "acme/repo",
            number: 1256,
            verdict: "comment",
            body: "Checked",
            commitId: "1111111",
            comments: [{ path: "a.ts", position: { kind: "added", newLine: 1 }, body: "Nit" }],
          });
          assert.strictEqual(capturedCommitId, "1111111");

          // If post-action readDetail fails after the write succeeded, return best-effort detail.
          failNextRead = true;
          const closedFallback = yield* service.runAction({
            projectId,
            repository: "acme/repo",
            number: 1256,
            action: "close",
          });
          assert.strictEqual(closedFallback.state, "closed");
        }).pipe(Effect.provide(customLayer));
      }),
  );

  it.effect("forwards per-project removeAgentCreditsOnMerge override into provider.runAction", () =>
    Effect.gen(function* () {
      const projectStrip = ProjectId.make("project-strip");
      const projectKeep = ProjectId.make("project-keep");
      withProjects([
        project({
          id: projectStrip,
          title: "Strip Credits",
          provider: "github",
          repository: "acme/strip",
        }),
        project({
          id: projectKeep,
          title: "Keep Credits",
          provider: "github",
          repository: "acme/keep",
        }),
      ]);

      const seenRemoveCredits: Array<boolean | undefined> = [];
      const provider: PullRequestProviderApi = {
        ...stubProvider(GITHUB_PULL_REQUEST_CAPABILITIES),
        getRepositoryAccess: () =>
          Effect.succeed({
            writeAccess: "allowed",
            mergeMethods: ["squash", "merge", "rebase"],
            defaultBranch: "main",
            autoMergeAllowed: true,
          }),
        getChangeRequest: (input) =>
          Effect.succeed({
            number: input.number,
            title: `PR #${input.number}`,
            body: "",
            url: `https://github.com/${input.repository}/pull/${input.number}`,
            author: { login: "octocat", isBot: false, avatarUrl: null },
            reviewRequestedLogins: [],
            headBranch: "feat/test",
            baseBranch: "main",
            state: "merged",
            isDraft: false,
            additions: 1,
            deletions: 0,
            changedFiles: 1,
            createdAt: "2026-08-30T10:00:00Z",
            updatedAt: "2026-08-31T10:00:00Z",
            mergedAt: "2026-08-31T10:01:00Z",
            closedAt: null,
            mergeability: "mergeable",
            reviewDecision: "approved",
            reviewers: [],
            checks: [],
            labels: [],
            baseComparison: "up-to-date",
            behindBy: 0,
          }),
        runAction: (input) =>
          Effect.sync(() => {
            seenRemoveCredits.push(input.removeAgentCreditsOnMerge);
            return {
              action: input.action,
              state: "merged",
              isDraft: false,
              autoMergeMethod: null,
            };
          }),
      };

      const customLayer = PullRequestService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(PullRequestProviderRegistry, fromProviders([provider])),
            projectionsLayer,
            PullRequestObservations.layer,
            ServerSettingsService.layerTest({
              removeAgentCreditsOnMerge: false,
              sourceControlProjectOverrides: {
                [projectStrip]: {
                  removeAgentCreditsOnMerge: true,
                },
              },
            }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const service = yield* PullRequestService.PullRequestService;
        yield* service.runAction({
          projectId: projectStrip,
          repository: "acme/strip",
          number: 1,
          action: "merge",
          mergeMethod: "squash",
        });
        yield* service.runAction({
          projectId: projectKeep,
          repository: "acme/keep",
          number: 2,
          action: "merge",
          mergeMethod: "squash",
        });
        assert.deepStrictEqual(seenRemoveCredits, [true, false]);
      }).pipe(Effect.provide(customLayer));
    }),
  );

  it.effect(
    "preserves provider-reported diff headSha over cached detail headSha and invalidates activity cache on failed submitReview",
    () =>
      Effect.gen(function* () {
        const projectId = ProjectId.make("project-ado-headsha");
        withProjects([
          project({
            id: projectId,
            title: "Azure Tools",
            provider: "azure-devops",
            repository: "acme/Platform/tools",
          }),
        ]);

        let activityReads = 0;
        const provider: PullRequestProviderApi = {
          ...stubProvider(GITHUB_PULL_REQUEST_CAPABILITIES),
          kind: "azure-devops",
          getViewer: () => Effect.succeed("alice@acme.test"),
          getRepositoryAccess: () =>
            Effect.succeed({
              writeAccess: "unknown",
              mergeMethods: ["merge", "squash"],
              defaultBranch: "main",
            }),
          getChangeRequest: () =>
            Effect.succeed({
              number: 7,
              title: "Diff SHA pin",
              url: "https://dev.azure.com/acme/Platform/_git/tools/pullrequest/7",
              author: { login: "bob@acme.test", isBot: false, avatarUrl: null },
              headBranch: "feature/pin",
              baseBranch: "main",
              state: "open",
              isDraft: false,
              additions: 0,
              deletions: 0,
              createdAt: "2026-08-30T10:00:00Z",
              updatedAt: "2026-08-30T10:00:00Z",
              reviewRequestedLogins: [],
              labels: [],
              body: "",
              changedFiles: 1,
              mergeability: "mergeable",
              mergedAt: null,
              closedAt: null,
              reviewers: [],
              checks: [],
              headSha: "stale-detail-sha-111111111111111111111111",
              baseComparison: "unknown",
              behindBy: null,
            }),
          getChangeRequestActivity: () =>
            Effect.sync(() => {
              activityReads += 1;
              return { comments: [], commits: [], reviewThreads: [], reactions: [] };
            }),
          getDiff: () =>
            Effect.succeed({
              patch: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n",
              truncated: false,
              headSha: "actual-iteration-sha-22222222222222222222",
            }),
          submitReview: () =>
            Effect.fail(
              new PullRequestProviderError({
                provider: "azure-devops",
                operation: "submitReview",
                reason: "failed",
                detail: "Posted 1 comment before failing: HTTP 503",
              }),
            ),
        };

        const customLayer = PullRequestService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(PullRequestProviderRegistry, fromProviders([provider])),
              projectionsLayer,
              PullRequestObservations.layer,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* PullRequestService.PullRequestService;
          const ref = { projectId, repository: "acme/Platform/tools", number: 7 };

          // Prime both detail and activity caches.
          const detail = yield* service.detail(ref);
          assert.equal(detail.headSha, "stale-detail-sha-111111111111111111111111");
          yield* service.activity(ref);
          assert.equal(activityReads, 1);

          // Diff preserves provider-supplied headSha over the cached detail headSha.
          const diff = yield* service.diff(ref);
          assert.equal(diff.headSha, "actual-iteration-sha-22222222222222222222");

          // A partially failed submitReview still invalidates cached activity.
          yield* service
            .submitReview({
              ...ref,
              verdict: "comment",
              body: "Partial review",
              comments: [],
            })
            .pipe(Effect.flip);

          yield* service.activity(ref);
          assert.equal(activityReads, 2);
        }).pipe(Effect.provide(customLayer));
      }),
  );

  it.effect(
    "attaches projectReleases and entry release metadata on merged listings and invalidates release cache on forced refresh",
    () =>
      Effect.gen(function* () {
        const projectId = ProjectId.make("project-release-test");
        let invalidations = 0;
        let resolveCount = 0;
        const emptyReady = yield* Deferred.make<void>();

        const projectShell = {
          id: projectId,
          kind: "workspace" as const,
          title: "threadlines",
          workspaceRoot: "/work/threadlines",
          defaultModelSelection: null,
          scripts: [],
          repositoryIdentity: {
            canonicalKey: "github:Threadlines/threadlines",
            locator: {
              source: "git-remote" as const,
              remoteName: "origin",
              remoteUrl: "https://github.com/Threadlines/threadlines.git",
            },
            displayName: "Threadlines/threadlines",
            provider: "github",
            host: "github.com",
            owner: "Threadlines",
            name: "threadlines",
          },
          createdAt: "2026-08-30T10:00:00Z",
          updatedAt: "2026-08-30T10:00:00Z",
        };
        const projectionsLayer = Layer.succeed(ProjectionSnapshotQuery, {
          getSnapshot: () => Effect.die("unused"),
          listProjectShells: () =>
            Effect.succeed([
              projectShell,
              project({
                id: "empty",
                title: "Empty",
                provider: "github",
                repository: "Threadlines/empty",
              }),
            ]),
          getShellSnapshot: () =>
            Effect.succeed({
              snapshotSequence: 1,
              projects: [projectShell],
              threads: [],
              updatedAt: "2026-08-30T10:00:00Z",
            }),
          getProjectShellById: (id: ProjectId) =>
            Effect.succeed(id === projectId ? Option.some(projectShell) : Option.none()),
          getThreadDetail: () => Effect.die("unused"),
        } as never);

        const provider: PullRequestProviderApi = {
          ...stubProvider(GITHUB_PULL_REQUEST_CAPABILITIES),
          getViewer: () => Effect.succeed("will"),
          getRepositoryAccess: () =>
            Effect.succeed({
              writeAccess: "allowed" as const,
              mergeMethods: ["squash" as const],
              defaultBranch: "main",
              autoMergeAllowed: true,
            }),
          listChangeRequests: (input) =>
            input.state === "merged" && input.repository === "Threadlines/empty"
              ? Deferred.await(emptyReady).pipe(Effect.as([]))
              : Effect.succeed(
                  input.state === "merged"
                    ? [
                        {
                          number: 1287,
                          title: "Add release markers",
                          url: "https://github.com/Threadlines/threadlines/pull/1287",
                          author: { login: "will", isBot: false, avatarUrl: null },
                          headBranch: "feat/releases",
                          baseBranch: "main",
                          state: "merged" as const,
                          isDraft: false,
                          additions: 120,
                          deletions: 10,
                          createdAt: "2026-12-08T20:00:00Z",
                          updatedAt: "2026-12-08T22:00:00Z",
                          settledAt: "2026-12-08T22:00:00Z",
                          mergeCommitShas: ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
                          reviewRequestedLogins: [],
                          labels: [],
                        },
                      ]
                    : [],
                ),
        };

        const mockTracker = PullRequestReleaseTracker.of({
          resolveForProject: (_project, options) =>
            Effect.sync(() => {
              resolveCount += 1;
              if (resolveCount === 1) options?.onRefreshFailure?.();
              return {
                track: {
                  projectId,
                  defaultBranch: "main",
                  headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                  unreleasedCommitCount: resolveCount === 1 ? 1 : 0,
                  prereleaseCommitCount: resolveCount === 1 ? 42 : 43,
                  latestStable: {
                    tag: "v0.13.2",
                    sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                    taggedAt: "2026-12-06T21:00:00.000Z",
                    commitIndex: 43,
                  },
                  prereleases: [
                    {
                      tag: "v0.14.0-nightly.20261208.437",
                      sha: "cccccccccccccccccccccccccccccccccccccccc",
                      taggedAt: "2026-12-08T21:19:00.000Z",
                      commitIndex: resolveCount === 1 ? 1 : 0,
                      commitCount: 15,
                    },
                  ],
                  isShallow: false,
                },
                readBucket: () => Effect.succeed(null),
                classify: () =>
                  Effect.succeed({
                    mergeCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                    release:
                      resolveCount === 1
                        ? { channel: "unreleased" as const, commitIndex: 0 }
                        : {
                            channel: "prerelease" as const,
                            tag: "v0.14.0-nightly.20261208.437",
                            commitIndex: 0,
                          },
                  }),
              };
            }),
          invalidateProjects: () =>
            Effect.sync(() => {
              invalidations += 1;
            }),
        });

        const customLayer = PullRequestService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(PullRequestProviderRegistry, fromProviders([provider])),
              projectionsLayer,
              PullRequestObservations.layer,
              Layer.succeed(PullRequestReleaseTracker, mockTracker),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* PullRequestService.PullRequestService;

          const openList = yield* service.list({ state: "open", includeAuthored: false });
          assert.isUndefined(openList.projectReleases);
          assert.equal(resolveCount, 0);

          const pending = yield* service
            .list({ state: "merged", includeAuthored: false })
            .pipe(Effect.forkChild);
          yield* TestClock.adjust("1 second");
          assert.equal(resolveCount, 1);
          yield* Deferred.succeed(emptyReady, undefined);
          const mergedFirst = yield* Fiber.join(pending);
          assert.equal(resolveCount, 1);
          assert.equal(mergedFirst.projectReleases?.length, 1);
          assert.equal(mergedFirst.projectReleases?.[0]?.unreleasedCommitCount, 1);
          assert.deepStrictEqual(mergedFirst.entries[0]?.release, {
            channel: "unreleased",
            commitIndex: 0,
          });
          assert.equal(invalidations, 0);

          yield* TestClock.adjust("1 minute");
          const recovered = yield* service.list({ state: "merged", includeAuthored: false });
          assert.equal(resolveCount, 2);
          assert.equal(recovered.entries[0]?.release?.channel, "prerelease");
          const mergedForced = yield* service.list({
            state: "merged",
            includeAuthored: false,
            force: true,
          });
          assert.equal(invalidations, 1);
          assert.equal(resolveCount, 3);
          assert.equal(mergedForced.projectReleases?.[0]?.unreleasedCommitCount, 0);
          assert.deepStrictEqual(mergedForced.entries[0]?.release, {
            channel: "prerelease",
            tag: "v0.14.0-nightly.20261208.437",
            commitIndex: 0,
          });
        }).pipe(Effect.provide(customLayer));
      }),
  );

  it.effect("lists one release in full, keeping only the rows whose commits are in it", () =>
    Effect.gen(function* () {
      withProjects([
        project({
          id: "project-alpha",
          title: "Alpha",
          provider: "github",
          repository: "octocat/example-app",
        }),
        project({
          id: "project-broken",
          title: "Broken",
          provider: "github",
          repository: "octocat/broken",
        }),
        project({
          id: "project-unreadable",
          title: "Unreadable",
          provider: "github",
          repository: "octocat/unreadable",
        }),
      ]);
      let latestStable = { tag: "v0.15.2", sha: "d".repeat(40), commitCount: 28 };
      const inRelease = "a".repeat(40);
      const row = (number: number, sha: string) => ({
        number,
        title: `Change ${number}`,
        url: `https://github.com/octocat/example-app/pull/${number}`,
        author: null,
        headBranch: `feature/${number}`,
        baseBranch: "main",
        state: "merged" as const,
        isDraft: false,
        additions: 1,
        deletions: 0,
        createdAt: "2026-12-20T10:00:00Z",
        updatedAt: "2026-12-21T10:00:00Z",
        settledAt: "2026-12-21T10:00:00Z",
        mergeCommitShas: [sha],
        reviewRequestedLogins: [],
        labels: [],
      });
      const asked: string[] = [];
      const provider: PullRequestProviderApi = {
        ...stubProvider(GITHUB_PULL_REQUEST_CAPABILITIES),
        getRepositoryAccess: () =>
          Effect.succeed({
            writeAccess: "allowed" as const,
            mergeMethods: ["squash" as const],
            defaultBranch: "main",
          }),
        listChangeRequests: unreachable("listChangeRequests"),
        listMergedChangeRequests: (input) => {
          asked.push(`${input.repository} ${input.baseBranch} ${input.mergedSince}`);
          return input.repository === "octocat/broken"
            ? Effect.fail(
                new PullRequestProviderError({
                  provider: "github",
                  operation: "list",
                  reason: "failed",
                  detail: "HTTP 502",
                }),
              )
            : Effect.succeed({
                rows: [row(7, inRelease), row(8, "b".repeat(40))],
                capped: true,
              });
        },
      };
      const tracker = PullRequestReleaseTracker.of({
        resolveForProject: (input) =>
          Effect.succeed({
            track: {
              projectId: input.projectId,
              defaultBranch: "main",
              headSha: "c".repeat(40),
              unreleasedCommitCount: 0,
              prereleaseCommitCount: 0,
              prereleases: [],
              latestStable: { ...latestStable, taggedAt: "2026-12-22T05:32:57Z", commitIndex: 262 },
              isShallow: false,
            },
            classify: () => Effect.succeed({}),
            readBucket: (channel) =>
              input.projectId === "project-unreadable"
                ? Effect.fail(new PullRequestReleaseReadError({ channel }))
                : Effect.succeed({
                    commitCount: latestStable.commitCount,
                    mergedSince: "2026-12-21T00:00:00.000Z",
                    mergedUntil: "2026-12-23T00:00:00.000Z",
                    place: (shas) =>
                      shas.includes(inRelease)
                        ? {
                            mergeCommitSha: inRelease,
                            release: { channel: "stable", tag: latestStable.tag, commitIndex: 262 },
                          }
                        : null,
                  }),
          }),
        invalidateProjects: () => Effect.void,
      });

      yield* Effect.gen(function* () {
        const service = yield* PullRequestService.PullRequestService;
        const list = (force?: true) =>
          service.list({ state: "merged", release: "stable", ...(force ? { force } : {}) });
        const listing = yield* list();
        assert.deepStrictEqual(
          listing.entries.map((entry) => [entry.number, entry.release, entry.viewerWriteAccess]),
          [[7, { channel: "stable", tag: "v0.15.2", commitIndex: 262 }, "allowed"]],
        );
        assert.isTrue(listing.releaseListCapped);
        // One repository failing, at its host or in Git, leaves the other's rows in place.
        assert.deepStrictEqual(
          listing.errors.map((error) => error.repository),
          ["octocat/broken", "octocat/unreadable"],
        );
        assert.deepStrictEqual(asked, [
          "octocat/example-app main 2026-12-21T00:00:00.000Z",
          "octocat/broken main 2026-12-21T00:00:00.000Z",
        ]);

        yield* list();
        assert.equal(asked.length, 2);
        yield* list(true);
        assert.equal(asked.length, 4);
        // A new tag is a different release, so the old one's rows do not answer for it.
        latestStable = { tag: "v0.16.0", sha: "e".repeat(40), commitCount: 3 };
        assert.equal((yield* list()).entries[0]?.release?.tag, "v0.16.0");
      }).pipe(
        Effect.provide(
          PullRequestService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(PullRequestProviderRegistry, fromProviders([provider])),
                projectionsLayer,
                PullRequestObservations.layer,
                Layer.succeed(PullRequestReleaseTracker, tracker),
              ),
            ),
          ),
        ),
      );
    }),
  );

  it.effect(
    "shares host-scoped viewer, raw per-remote list, and repository caches with remaining TTL across projects",
    () =>
      Effect.gen(function* () {
        withProjects([
          project({
            id: "project-alpha",
            title: "Alpha",
            provider: "github",
            repository: "octocat/example-app",
          }),
          project({
            id: "project-beta",
            title: "Beta",
            provider: "github",
            repository: "Octocat/Example-App",
          }),
          project({
            id: "project-gamma",
            title: "Gamma",
            provider: "github",
            repository: "octocat/other-repo",
          }),
        ]);
        listAnswers({
          list: (args) =>
            Effect.succeed(
              processOutput(
                JSON.stringify([
                  pullRequestRow({
                    number: repositoryArg(args) === "octocat/other-repo" ? 2 : 1,
                    author: "hubot",
                  }),
                ]),
              ),
            ),
          repository: () => Effect.succeed(processOutput(repositoryJson())),
        });

        const service = yield* PullRequestService.PullRequestService;

        // First call populates viewer, raw list, and repo caches for octocat/example-app.
        const alpha = yield* service.list({
          state: "open",
          projectId: ProjectId.make("project-alpha"),
          includeAuthored: false,
        });
        assert.deepStrictEqual(
          alpha.entries.map((entry) => [entry.projectId, entry.projectTitle, entry.number]),
          [["project-alpha", "Alpha", 1]],
        );
        const authCalls = () =>
          mockExecute.mock.calls.filter(([input]) => input.args[0] === "auth");
        assert.equal(authCalls().length, 1);
        assert.equal(prListCalls().length, 1);
        assert.equal(repositoryReadCalls().length, 1);

        // Another project on the same GitHub host shares the host-scoped viewer cache.
        yield* service.list({
          state: "open",
          projectId: ProjectId.make("project-gamma"),
          includeAuthored: false,
        });
        assert.equal(authCalls().length, 1);
        assert.equal(prListCalls().length, 2);

        // Advance 20 s (10 s left on the 30 s TTL) and query a sibling project pointing
        // at the same remote. It reuses both raw list and repo caches with Beta's metadata.
        yield* TestClock.adjust("20 seconds");
        const beta = yield* service.list({
          state: "open",
          projectId: ProjectId.make("project-beta"),
          includeAuthored: false,
        });
        assert.deepStrictEqual(
          beta.entries.map((entry) => [entry.projectId, entry.projectTitle, entry.number]),
          [["project-beta", "Beta", 1]],
        );
        assert.equal(prListCalls().length, 2);
        assert.equal(repositoryReadCalls().length, 2);

        // Switching includeAuthored from false to true also reuses the cached raw list.
        yield* service.list({
          state: "open",
          projectId: ProjectId.make("project-beta"),
          includeAuthored: true,
        });
        assert.equal(prListCalls().length, 2);

        // Advancing another 15 s (total 35 s since original fetch) expires Beta's listCache
        // entry because its TTL was capped to the remaining 10 s rather than extended by 30 s.
        yield* TestClock.adjust("15 seconds");
        yield* service.list({
          state: "open",
          projectId: ProjectId.make("project-beta"),
          includeAuthored: false,
        });
        assert.equal(prListCalls().length, 3);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("seeds merged PR number lookups indefinitely from merged listings", () =>
    Effect.gen(function* () {
      onlyGitHubProject();
      listAnswers({
        list: () =>
          Effect.succeed(
            processOutput(
              JSON.stringify([
                {
                  ...pullRequestRow({
                    number: 42,
                    author: "octocat",
                  }),
                  state: "MERGED",
                  mergedAt: "2026-08-31T12:00:00Z",
                },
              ]),
            ),
          ),
      });

      const service = yield* PullRequestService.PullRequestService;
      const listed = yield* service.list({ state: "merged", includeAuthored: false });
      assert.deepStrictEqual(
        listed.entries.map((entry) => [entry.number, entry.state]),
        [[42, "merged"]],
      );
      const callsAfterList = mockExecute.mock.calls.length;

      // Well past the 30 s open lookup TTL, the merged PR number still answers from cache.
      yield* TestClock.adjust("5 minutes");
      const lookedUp = yield* service.lookup({
        ...lookupTarget,
        items: [{ number: 42 }],
      });
      assert.equal(lookedUp.answers[0]?.pullRequest?.number, 42);
      assert.equal(lookedUp.answers[0]?.pullRequest?.state, "merged");
      assert.equal(mockExecute.mock.calls.length, callsAfterList);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "supersedes an unexpired open lookup cache entry when workspace or authored merged listings confirm a merge",
    () =>
      Effect.gen(function* () {
        onlyGitHubProject();
        let stage: "open-lookup" | "merged-list" = "open-lookup";
        mockExecute.mockImplementation((input) => {
          if (input.args[0] === "auth") {
            return Effect.succeed(authStatusOutput("octocat"));
          }
          if (input.args[0] === "api" && input.args[1] === "graphql") {
            const stdin = String(input.stdin ?? "");
            if (stage === "open-lookup" && stdin.includes("pullRequest(number:")) {
              return Effect.succeed(
                processOutput(
                  JSON.stringify({
                    data: {
                      repository: {
                        n0: lookupNode({
                          number: 42,
                          headRefName: "feature/ship",
                          state: "OPEN",
                        }),
                      },
                    },
                  }),
                ),
              );
            }
            if (stdin.includes("pullRequests(first:")) {
              return Effect.succeed(
                toGraphqlRepositoryListOutput(
                  processOutput(
                    JSON.stringify([
                      {
                        ...pullRequestRow({ number: 42, author: "octocat" }),
                        state: "MERGED",
                        mergedAt: "2026-08-31T12:00:00Z",
                      },
                    ]),
                  ),
                ),
              );
            }
            if (stdin.includes("search(query:")) {
              return Effect.succeed(
                processOutput(
                  JSON.stringify({
                    data: {
                      search: {
                        nodes: [
                          {
                            ...authoredSearchNode({
                              number: 77,
                              repository: "octocat/external-repo",
                            }),
                            state: "MERGED",
                            mergedAt: "2026-08-31T12:05:00Z",
                          },
                        ],
                      },
                    },
                  }),
                ),
              );
            }
          }
          return Effect.succeed(processOutput(repositoryJson()));
        });

        const service = yield* PullRequestService.PullRequestService;

        // 1) Look up PR #42 while it is open (populates unexpired 30 s open lookup cache).
        const openLookup = yield* service.lookup({
          ...lookupTarget,
          items: [{ number: 42 }],
        });
        assert.equal(openLookup.answers[0]?.pullRequest?.state, "open");

        // 2) 10 s later (still inside the 30 s open TTL), list merged PRs including authored.
        yield* TestClock.adjust("10 seconds");
        stage = "merged-list";
        const mergedList = yield* service.list({ state: "merged", includeAuthored: true });
        assert.deepStrictEqual(
          mergedList.entries.map((entry) => [entry.repository, entry.number, entry.state]),
          [
            ["octocat/example-app", 42, "merged"],
            ["octocat/external-repo", 77, "merged"],
          ],
        );
        const callsAfterMergedList = mockExecute.mock.calls.length;

        // 3) Immediately (while the original open entry would not have expired), lookup #42
        //    must return the superseded merged answer without hitting GitHub.
        const mergedLookupImmediate = yield* service.lookup({
          ...lookupTarget,
          items: [{ number: 42 }],
        });
        assert.equal(mergedLookupImmediate.answers[0]?.pullRequest?.state, "merged");
        assert.equal(mockExecute.mock.calls.length, callsAfterMergedList);

        // 4) Well past the original open TTL, both #42 and authored-only #77 remain cached
        //    indefinitely as merged with zero provider calls.
        yield* TestClock.adjust("5 minutes");
        const mergedLookupLater = yield* service.lookup({
          ...lookupTarget,
          items: [{ number: 42 }],
        });
        const authoredLookupLater = yield* service.lookup({
          projectId: lookupTarget.projectId,
          repository: "octocat/external-repo",
          items: [{ number: 77 }],
        });
        assert.equal(mergedLookupLater.answers[0]?.pullRequest?.state, "merged");
        assert.equal(authoredLookupLater.answers[0]?.pullRequest?.state, "merged");
        assert.equal(mockExecute.mock.calls.length, callsAfterMergedList);
      }).pipe(Effect.provide(layer)),
  );
});
