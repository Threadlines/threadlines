// @effect-diagnostics preferSchemaOverJson:off
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import {
  ProjectId,
  type OrchestrationProjectShell,
  type OrchestrationShellSnapshot,
} from "@threadlines/contracts";

import { ServerConfig } from "../config.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { BitbucketApi } from "../sourceControl/BitbucketApi.ts";
import { GITHUB_ISSUE_CAPABILITIES } from "./GitHubIssueProvider.ts";
import { JiraApi, type JiraApiShape } from "./JiraApi.ts";
import {
  fromIssueProviders,
  IssueProviderRegistry,
  type IssueProviderApi,
  type ProviderIssueItem,
} from "./IssueProvider.ts";
import * as IssueService from "./IssueService.ts";

function makeProject(input: {
  readonly id: string;
  readonly title: string;
  readonly provider: string;
  readonly host: string;
  readonly repository: string;
}): OrchestrationProjectShell {
  const parts = input.repository.split("/");
  return {
    id: ProjectId.make(input.id),
    kind: "workspace",
    title: input.title,
    workspaceRoot: `/workspaces/${parts.at(-1) ?? input.id}`,
    repositoryIdentity: {
      canonicalKey: `${input.host}/${input.repository}`,
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: `https://${input.host}/${input.repository}.git`,
      },
      displayName: input.repository,
      provider: input.provider,
      owner: parts[0] ?? "",
      name: parts.at(-1) ?? "",
    },
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
  };
}

function makeProviderItem(input: {
  readonly container: string;
  readonly number: number;
  readonly updatedAt: string;
  readonly title?: string;
}): ProviderIssueItem {
  return {
    provider: "github",
    host: "github.com",
    container: input.container,
    account: "will",
    number: input.number,
    title: input.title ?? `Issue ${input.number}`,
    url: `https://github.com/${input.container}/issues/${input.number}`,
    state: "open",
    stateReason: null,
    author: { login: "alice", isBot: false, avatarUrl: null },
    assignees: [],
    labels: [],
    commentCount: 0,
    createdAt: input.updatedAt,
    updatedAt: input.updatedAt,
    closedAt: null,
    viewerIsAuthor: false,
    viewerIsAssigned: false,
    viewerWriteAccess: "allowed",
    repositories: [
      {
        repository: input.container,
        httpsUrl: `https://github.com/${input.container}.git`,
        sshUrl: `git@github.com:${input.container}.git`,
      },
    ],
  };
}

function makeMockProvider(overrides: Partial<IssueProviderApi>): IssueProviderApi {
  return {
    kind: "github",
    capabilities: GITHUB_ISSUE_CAPABILITIES,
    discoverAccounts: () =>
      Effect.succeed([
        {
          provider: "github",
          host: "github.com",
          account: "will",
          status: "ready",
          detail: null,
        },
      ]),
    discoverMaintainedContainers: () => Effect.succeed([]),
    listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
    getIssue: () => Effect.die("unused"),
    listComments: () => Effect.succeed({ comments: [], hasMore: false, nextCursor: null }),
    listCandidates: () => Effect.succeed({ labels: [], assignees: [] }),
    createIssue: () => Effect.die("unused"),
    comment: () => Effect.die("unused"),
    updateIssue: () => Effect.void,
    updateComment: () => Effect.void,
    setState: () => Effect.die("unused"),
    setReaction: () => Effect.void,
    ...overrides,
  };
}

function makeServiceLayer(input: {
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly providers: ReadonlyArray<IssueProviderApi>;
  readonly bitbucketConfigured?: boolean;
  readonly jiraApi?: Partial<JiraApiShape>;
}) {
  const snapshot: OrchestrationShellSnapshot = {
    snapshotSequence: 1,
    projects: input.projects,
    threads: [],
    updatedAt: "2026-09-01T00:00:00.000Z",
  };
  return IssueService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ServerConfig, { cwd: "/tmp" } as never),
        Layer.mock(ProjectionSnapshotQuery)({
          listProjectShells: () => Effect.succeed(snapshot.projects),
        }),
        Layer.mock(BitbucketApi)({
          probeAuth: Effect.succeed({
            status: input.bitbucketConfigured ? "authenticated" : "unauthenticated",
            account: input.bitbucketConfigured ? Option.some("will-bb") : Option.none(),
            host: Option.some("bitbucket.org"),
            detail: Option.none(),
          }),
        }),
        ...(input.jiraApi ? [Layer.mock(JiraApi)(input.jiraApi)] : []),
        Layer.succeed(IssueProviderRegistry, fromIssueProviders(input.providers)),
      ),
    ),
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("IssueService", () => {
  it.effect(
    "enriches workspace matches, reports Bitbucket Cloud as unsupported, and refills workspaceOnly pages",
    () => {
      const localProject = makeProject({
        id: "proj-local",
        title: "Local Repo",
        provider: "github",
        host: "github.com",
        repository: "acme/local-repo",
      });
      const bbProject = makeProject({
        id: "proj-bb",
        title: "BB Repo",
        provider: "bitbucket",
        host: "bitbucket.org",
        repository: "acme/bb-repo",
      });

      const page1Items = [
        makeProviderItem({
          container: "acme/remote-only",
          number: 100,
          updatedAt: "2026-09-10T10:00:00.000Z",
        }),
        makeProviderItem({
          container: "acme/remote-only",
          number: 99,
          updatedAt: "2026-09-09T10:00:00.000Z",
        }),
      ];
      const page2Items = [
        makeProviderItem({
          container: "acme/local-repo",
          number: 42,
          updatedAt: "2026-09-08T10:00:00.000Z",
        }),
      ];

      const provider = makeMockProvider({
        discoverMaintainedContainers: () =>
          Effect.succeed([
            {
              provider: "github",
              host: "github.com",
              container: "acme/local-repo",
              account: "will",
              label: "acme/local-repo",
              openIssueCount: 1,
              viewerWriteAccess: "allowed",
              repositories: [
                {
                  repository: "acme/local-repo",
                  httpsUrl: "https://github.com/acme/local-repo.git",
                  sshUrl: "git@github.com:acme/local-repo.git",
                },
              ],
            },
            {
              provider: "github",
              host: "github.com",
              container: "acme/remote-only",
              account: "will",
              label: "acme/remote-only",
              openIssueCount: 2,
              viewerWriteAccess: "allowed",
              repositories: [
                {
                  repository: "acme/remote-only",
                  httpsUrl: "https://github.com/acme/remote-only.git",
                  sshUrl: "git@github.com:acme/remote-only.git",
                },
              ],
            },
          ]),
        listIssues: (listInput) =>
          Effect.succeed(
            listInput.cursor === "p2"
              ? { items: page2Items, nextCursor: null }
              : { items: page1Items, nextCursor: "p2" },
          ),
      });

      return Effect.gen(function* () {
        const service = yield* IssueService.IssueService;
        const result = yield* service.list({
          scope: "maintained",
          state: "open",
          workspaceOnly: true,
          limit: 1,
        });

        expect(result.entries).toHaveLength(1);
        expect(result.entries[0]?.container).toBe("acme/local-repo");
        expect(result.entries[0]?.inWorkspace).toBe(true);
        expect(result.entries[0]?.repositories[0]?.projectId).toBe(localProject.id);
        expect(result.hosts).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              provider: "bitbucket",
              status: "unsupported",
            }),
          ]),
        );
      }).pipe(
        Effect.provide(
          makeServiceLayer({
            projects: [localProject, bbProject],
            providers: [provider],
          }),
        ),
      );
    },
  );

  it.effect("blocks stale in-flight discovery writes after invalidateAuthCaches", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      let discoveryCalls = 0;

      const provider = makeMockProvider({
        discoverAccounts: () =>
          Effect.gen(function* () {
            discoveryCalls += 1;
            const callNumber = discoveryCalls;
            if (callNumber === 1) {
              yield* Deferred.await(gate);
              return [
                {
                  provider: "github" as const,
                  host: "github.com",
                  account: "old-account",
                  status: "ready" as const,
                  detail: null,
                },
              ];
            }
            return [
              {
                provider: "github" as const,
                host: "github.com",
                account: "new-account",
                status: "ready" as const,
                detail: null,
              },
            ];
          }),
      });

      const testLayer = makeServiceLayer({ projects: [], providers: [provider] });
      yield* Effect.gen(function* () {
        const service = yield* IssueService.IssueService;
        const firstFiber = yield* Effect.forkChild(
          service.list({ scope: "authored", state: "open" }),
        );
        yield* Effect.yieldNow;
        yield* service.invalidateAuthCaches;
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(firstFiber);

        const second = yield* service.list({ scope: "authored", state: "open" });
        expect(discoveryCalls).toBe(2);
        expect(second.hosts.map((host) => host.account)).toEqual(["new-account"]);
      }).pipe(Effect.provide(testLayer));
    }),
  );

  it.effect("expires pager cursor after invalidateAuthCaches", () =>
    Effect.gen(function* () {
      const provider = makeMockProvider({
        listIssues: () =>
          Effect.succeed({
            items: [
              makeProviderItem({
                container: "acme/repo",
                number: 1,
                updatedAt: "2026-09-10T10:00:00.000Z",
              }),
              makeProviderItem({
                container: "acme/repo",
                number: 2,
                updatedAt: "2026-09-09T10:00:00.000Z",
              }),
            ],
            nextCursor: "next",
          }),
      });
      const testLayer = makeServiceLayer({ projects: [], providers: [provider] });
      yield* Effect.gen(function* () {
        const service = yield* IssueService.IssueService;
        const page1 = yield* service.list({ scope: "authored", state: "open", limit: 1 });
        expect(page1.hasMore).toBe(true);
        expect(page1.nextCursor).not.toBeNull();

        yield* service.invalidateAuthCaches;
        const page2Exit = yield* Effect.exit(
          service.list({
            scope: "authored",
            state: "open",
            limit: 1,
            cursor: page1.nextCursor!,
          }),
        );
        expect(page2Exit._tag).toBe("Failure");
      }).pipe(Effect.provide(testLayer));
    }),
  );

  it.effect(
    "prunes removed workspace repos on updateSeen using server projections and bumps authEpoch on Jira credential save",
    () =>
      Effect.gen(function* () {
        const localProject = makeProject({
          id: "proj-local",
          title: "Local Repo",
          provider: "github",
          host: "github.com",
          repository: "acme/local-repo",
        });
        const testLayer = makeServiceLayer({
          projects: [localProject],
          providers: [makeMockProvider({})],
          jiraApi: {
            saveCredentials: () =>
              Effect.succeed({
                sites: [
                  {
                    host: "acme.atlassian.net",
                    account: "Jane",
                    accountId: "557058:jane",
                    email: "jane@acme.com",
                    source: "saved" as const,
                    status: "authenticated" as const,
                    detail: null,
                  },
                ],
              }),
          },
        });

        yield* Effect.gen(function* () {
          const service = yield* IssueService.IssueService;
          const afterWrite = yield* service.updateSeen({
            authEpoch: 0,
            upserts: [
              {
                provider: "github",
                host: "github.com",
                container: "acme/local-repo",
                at: "2026-12-08T10:00:00Z",
                numbers: [1],
              },
              {
                provider: "github",
                host: "github.com",
                container: "acme/deleted-repo",
                at: "2026-12-08T10:00:00Z",
                numbers: [2],
              },
            ],
            pruneRemovedWorkspaceRepos: true,
          });
          expect(afterWrite.watermarks.map((w) => w.container)).toEqual(["acme/local-repo"]);

          yield* service.jiraSaveCredentials({
            site: "acme.atlassian.net",
            email: "jane@acme.com",
            apiToken: "tok",
          });

          // Pre-save authEpoch write must be ignored and return authEpoch 1 with empty watermarks.
          const afterReset = yield* service.updateSeen({
            authEpoch: 0,
            upserts: [
              {
                provider: "github",
                host: "github.com",
                container: "acme/local-repo",
                at: "2026-12-08T12:00:00Z",
                numbers: [9],
              },
            ],
          });
          expect(afterReset.authEpoch).toBe(1);
          expect(afterReset.watermarks).toEqual([]);
        }).pipe(Effect.provide(testLayer));
      }),
  );

  it.effect(
    "indexes Gitea workspace repositories, routes requests to the Gitea provider, and preserves Gitea watermarks on prune",
    () =>
      Effect.gen(function* () {
        const giteaProject = makeProject({
          id: "proj-gitea",
          title: "Forgejo App",
          provider: "gitea",
          host: "git.corp.internal:8443",
          repository: "team/app",
        });
        const giteaProvider = makeMockProvider({
          kind: "gitea",
          discoverAccounts: () =>
            Effect.succeed([
              {
                provider: "gitea",
                host: "git.corp.internal:8443",
                account: "alice",
                status: "ready",
                detail: null,
              },
            ]),
          discoverMaintainedContainers: () =>
            Effect.succeed([
              {
                provider: "gitea",
                host: "git.corp.internal:8443",
                container: "team/app",
                label: "team/app",
                openIssueCount: 1,
                viewerWriteAccess: "allowed",
                repositories: [
                  {
                    repository: "team/app",
                    httpsUrl: "https://git.corp.internal:8443/team/app.git",
                    sshUrl: null,
                  },
                ],
              },
            ]),
          listIssues: () =>
            Effect.succeed({
              items: [
                {
                  provider: "gitea",
                  host: "git.corp.internal:8443",
                  container: "team/app",
                  number: 7,
                  title: "Support custom port",
                  url: "https://git.corp.internal:8443/team/app/issues/7",
                  state: "open",
                  stateReason: null,
                  author: { login: "alice", avatarUrl: null, isBot: false },
                  assignees: [],
                  labels: [],
                  commentCount: 0,
                  createdAt: "2026-12-08T10:00:00Z",
                  updatedAt: "2026-12-08T12:00:00Z",
                  closedAt: null,
                  viewerIsAuthor: true,
                  viewerIsAssigned: false,
                  viewerWriteAccess: "allowed",
                  repositories: [
                    {
                      repository: "team/app",
                      httpsUrl: "https://git.corp.internal:8443/team/app.git",
                      sshUrl: null,
                    },
                  ],
                },
              ],
              nextCursor: null,
            }),
        });

        const testLayer = makeServiceLayer({
          projects: [giteaProject],
          providers: [giteaProvider],
        });

        yield* Effect.gen(function* () {
          const service = yield* IssueService.IssueService;
          const listed = yield* service.list({
            scope: "maintained",
            state: "open",
            provider: "gitea",
          });
          expect(listed.entries).toHaveLength(1);
          expect(listed.entries[0]?.host).toBe("git.corp.internal:8443");
          expect(listed.entries[0]?.inWorkspace).toBe(true);

          const afterPrune = yield* service.updateSeen({
            authEpoch: 0,
            upserts: [
              {
                provider: "gitea",
                host: "git.corp.internal:8443",
                container: "team/app",
                at: "2026-12-08T12:00:00Z",
                numbers: [7],
              },
              {
                provider: "gitea",
                host: "codeberg.org",
                container: "team/removed",
                at: "2026-12-08T12:00:00Z",
                numbers: [1],
              },
            ],
            pruneRemovedWorkspaceRepos: true,
          });
          expect(afterPrune.watermarks).toEqual([
            {
              provider: "gitea",
              host: "git.corp.internal:8443",
              container: "team/app",
              at: "2026-12-08T12:00:00Z",
              numbers: [7],
            },
          ]);
        }).pipe(Effect.provide(testLayer));
      }),
  );
});
