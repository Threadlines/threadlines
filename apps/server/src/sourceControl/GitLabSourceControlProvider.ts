import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  SourceControlProviderError,
  type ChangeRequest,
  type SourceControlProviderAccount,
  type SourceControlRepositoryInfo,
} from "@threadlines/contracts";
import { parseGitRemoteEndpoint } from "@threadlines/shared/git";
import { canonicalSourceControlHost } from "@threadlines/shared/sourceControl";

import * as GitLabCli from "./GitLabCli.ts";
import { findAuthenticatedGitLabHost, parseGitLabAuthStatusHosts } from "./gitLabAuthStatus.ts";
import * as SourceControlProvider from "./SourceControlProvider.ts";
import * as SourceControlProviderDiscovery from "./SourceControlProviderDiscovery.ts";

function providerError(
  operation: string,
  cause: GitLabCli.GitLabCliError,
): SourceControlProviderError {
  return new SourceControlProviderError({
    provider: "gitlab",
    operation,
    detail: cause.detail,
    cause,
  });
}

const isSourceControlProviderError = Schema.is(SourceControlProviderError);

const RawGitLabRecentMergeRequestSampleSchema = Schema.Struct({
  title: Schema.String,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  author: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        bot: Schema.optional(Schema.Boolean),
      }),
    ),
  ),
});

const decodeGitLabRecentMergeRequestSamples = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(RawGitLabRecentMergeRequestSampleSchema)),
);

function toRepositoryInfo(
  summary: GitLabCli.GitLabRepositoryCloneUrls,
): SourceControlRepositoryInfo {
  return {
    provider: "gitlab",
    nameWithOwner: summary.nameWithOwner,
    url: summary.url,
    sshUrl: summary.sshUrl,
  };
}

function remoteFromContext(
  context: SourceControlProvider.SourceControlProviderContext | undefined,
): { readonly host: string; readonly projectPath: string } | undefined {
  if (context?.provider.kind !== "gitlab") {
    return undefined;
  }
  const endpoint = parseGitRemoteEndpoint(context.remoteUrl);
  if (endpoint === null) {
    return undefined;
  }
  const host = canonicalSourceControlHost(endpoint.host);
  const projectPath = endpoint.path.replace(/^\/+|\/+$/gu, "").replace(/\.git$/iu, "");
  if (host === null || !projectPath.includes("/")) {
    return undefined;
  }
  return { host, projectPath };
}

function toChangeRequest(summary: GitLabCli.GitLabMergeRequestSummary): ChangeRequest {
  return {
    provider: "gitlab",
    number: summary.number,
    title: summary.title,
    url: summary.url,
    baseRefName: summary.baseRefName,
    headRefName: summary.headRefName,
    state: summary.state ?? "open",
    updatedAt: summary.updatedAt ?? Option.none(),
    ...(summary.autoMergeEnabled !== undefined
      ? { autoMergeEnabled: summary.autoMergeEnabled }
      : {}),
    ...(summary.isCrossRepository !== undefined
      ? { isCrossRepository: summary.isCrossRepository }
      : {}),
    ...(summary.headRepositoryNameWithOwner !== undefined
      ? { headRepositoryNameWithOwner: summary.headRepositoryNameWithOwner }
      : {}),
    ...(summary.headRepositoryOwnerLogin !== undefined
      ? { headRepositoryOwnerLogin: summary.headRepositoryOwnerLogin }
      : {}),
  };
}

function toGitLabProviderAccounts(
  hosts: ReadonlyArray<ReturnType<typeof parseGitLabAuthStatusHosts>[number]>,
): ReadonlyArray<SourceControlProviderAccount> {
  return [...hosts]
    .toSorted((left, right) => {
      if (left.host === "gitlab.com" && right.host !== "gitlab.com") return -1;
      if (right.host === "gitlab.com" && left.host !== "gitlab.com") return 1;
      return left.host.localeCompare(right.host);
    })
    .map((entry) => ({
      host: entry.host,
      account: entry.account ? Option.some(entry.account) : Option.none(),
      status: entry.account !== null ? ("authenticated" as const) : ("unauthenticated" as const),
      ...(entry.preferredProtocol !== undefined
        ? { preferredProtocol: entry.preferredProtocol }
        : {}),
      source: entry.source ?? "cli",
      detail: entry.error ? Option.some(entry.error) : Option.none(),
    }));
}

function parseGitLabAuth(input: SourceControlProviderDiscovery.SourceControlAuthProbeInput) {
  if (input.stdoutTruncated === true || input.stderrTruncated === true) {
    return SourceControlProviderDiscovery.providerAuth({
      status: "unknown",
      detail: "GitLab CLI auth status output was too large to parse completely.",
    });
  }

  const output = SourceControlProviderDiscovery.combinedAuthOutput(input);
  const parsedHosts = parseGitLabAuthStatusHosts(output);
  const accounts = parsedHosts.length > 0 ? toGitLabProviderAccounts(parsedHosts) : undefined;
  const authenticatedHost = findAuthenticatedGitLabHost(parsedHosts);
  const account =
    authenticatedHost?.account ??
    SourceControlProviderDiscovery.matchFirst(output, [
      /Logged in to .* as\s+([^\s(]+)/iu,
      /Logged in to .* account\s+([^\s(]+)/iu,
      /account:\s*([^\s(]+)/iu,
    ]);
  const host = authenticatedHost?.host ?? SourceControlProviderDiscovery.parseCliHost(output);
  const preferredProtocol = authenticatedHost?.preferredProtocol;

  if (account) {
    return SourceControlProviderDiscovery.providerAuth({
      status: "authenticated",
      account,
      host,
      ...(preferredProtocol !== undefined ? { preferredProtocol } : {}),
      ...(accounts !== undefined ? { accounts } : {}),
    });
  }

  if (input.exitCode !== 0) {
    return SourceControlProviderDiscovery.providerAuth({
      status: "unauthenticated",
      host,
      detail:
        SourceControlProviderDiscovery.firstSafeAuthLine(output) ??
        "Run `glab auth login` to authenticate GitLab CLI.",
      ...(accounts !== undefined ? { accounts } : {}),
    });
  }

  return SourceControlProviderDiscovery.providerAuth({
    status: "unknown",
    host,
    detail:
      SourceControlProviderDiscovery.firstSafeAuthLine(output) ??
      "GitLab CLI auth status could not be parsed.",
    ...(accounts !== undefined ? { accounts } : {}),
  });
}

function refineUnknownGitLabRemote(
  input: SourceControlProviderDiscovery.SourceControlUnknownRemoteRefinementInput,
) {
  const host = canonicalSourceControlHost(input.context.provider.name);
  if (host === null) {
    return null;
  }
  const hostname = host.replace(/:\d+$/u, "");
  const authenticated = parseGitLabAuthStatusHosts(
    SourceControlProviderDiscovery.combinedAuthOutput(input.auth),
  ).some((entry) => {
    if (entry.account === null) {
      return false;
    }
    const entryHost = canonicalSourceControlHost(entry.host) ?? entry.host.toLowerCase();
    if (entryHost === host) {
      return true;
    }
    if (entryHost.includes(":") && host.includes(":")) {
      return false;
    }
    return entryHost.replace(/:\d+$/u, "") === hostname;
  });

  if (!authenticated) {
    return null;
  }

  return {
    kind: "gitlab",
    name: "GitLab Self-Hosted",
    baseUrl: input.context.provider.baseUrl,
  } as const;
}

export const discovery = {
  type: "cli",
  kind: "gitlab",
  label: "GitLab",
  executable: "glab",
  versionArgs: ["--version"],
  authArgs: ["auth", "status"],
  parseAuth: parseGitLabAuth,
  refineUnknownRemote: refineUnknownGitLabRemote,
  installHint:
    "Install the GitLab command-line tool (`glab`) from https://gitlab.com/gitlab-org/cli or your package manager (for example `brew install glab`).",
} satisfies SourceControlProviderDiscovery.SourceControlCliDiscoverySpec;

export const make = Effect.fn("makeGitLabSourceControlProvider")(function* () {
  const gitlab = yield* GitLabCli.GitLabCli;

  return SourceControlProvider.SourceControlProvider.of({
    kind: "gitlab",
    listChangeRequests: (input) => {
      const source = SourceControlProvider.sourceControlRefFromInput(input);
      return gitlab
        .listMergeRequests({
          cwd: input.cwd,
          headSelector: input.headSelector,
          ...(source ? { source } : {}),
          state: input.state,
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        })
        .pipe(
          Effect.map((items) => items.map(toChangeRequest)),
          Effect.mapError((error) => providerError("listChangeRequests", error)),
        );
    },
    listRecentMergedChangeRequests: (input) => {
      if (input.limit <= 0) {
        return Effect.succeed([]);
      }
      const remote = remoteFromContext(input.context);
      const hostArgs =
        remote !== undefined && remote.host !== "gitlab.com" ? ["--hostname", remote.host] : [];
      const projectSegment =
        remote !== undefined ? encodeURIComponent(remote.projectPath) : ":fullpath";
      const fetchLimit = Math.min(Math.max(input.limit * 4, input.limit), 40);
      return gitlab
        .execute({
          cwd: input.cwd,
          args: [
            "api",
            ...hostArgs,
            `projects/${projectSegment}/merge_requests?state=merged&order_by=updated_at&sort=desc&per_page=${fetchLimit}`,
          ],
        })
        .pipe(
          Effect.map((result) => result.stdout.trim()),
          Effect.flatMap((raw) =>
            raw.length === 0
              ? Effect.succeed([])
              : decodeGitLabRecentMergeRequestSamples(raw).pipe(
                  Effect.mapError(
                    (cause) =>
                      new SourceControlProviderError({
                        provider: "gitlab",
                        operation: "listRecentMergedChangeRequests",
                        detail: "GitLab CLI returned invalid merge request sample JSON.",
                        cause,
                      }),
                  ),
                ),
          ),
          Effect.map((items) => {
            const samples: SourceControlProvider.ChangeRequestSample[] = [];
            for (const item of items) {
              if (item.author?.bot === true) {
                continue;
              }
              const title = item.title.trim();
              if (title.length === 0) {
                continue;
              }
              samples.push({
                title,
                body: item.description?.trim() ?? "",
              });
              if (samples.length >= input.limit) {
                break;
              }
            }
            return samples;
          }),
          Effect.mapError((error) =>
            isSourceControlProviderError(error)
              ? error
              : providerError("listRecentMergedChangeRequests", error),
          ),
        );
    },
    getChangeRequest: (input) =>
      gitlab.getMergeRequest(input).pipe(
        Effect.map(toChangeRequest),
        Effect.mapError((error) => providerError("getChangeRequest", error)),
      ),
    createChangeRequest: (input) => {
      const source = SourceControlProvider.sourceControlRefFromInput(input);
      return gitlab
        .createMergeRequest({
          cwd: input.cwd,
          baseBranch: input.baseRefName,
          headSelector: input.headSelector,
          ...(source ? { source } : {}),
          ...(input.target ? { target: input.target } : {}),
          title: input.title,
          bodyFile: input.bodyFile,
          ...(input.draft !== undefined ? { draft: input.draft } : {}),
        })
        .pipe(Effect.mapError((error) => providerError("createChangeRequest", error)));
    },
    getRepositoryCloneUrls: (input) =>
      gitlab
        .getRepositoryCloneUrls(input)
        .pipe(Effect.mapError((error) => providerError("getRepositoryCloneUrls", error))),
    listRepositories: (input) => {
      const host = canonicalSourceControlHost(input.host);
      return gitlab
        .listRepositories({
          cwd: input.cwd,
          ...(host !== null ? { host } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        })
        .pipe(
          Effect.map((items) => items.map(toRepositoryInfo)),
          Effect.mapError((error) => providerError("listRepositories", error)),
        );
    },
    createRepository: (input) =>
      gitlab
        .createRepository(input)
        .pipe(Effect.mapError((error) => providerError("createRepository", error))),
    getDefaultBranch: (input) =>
      gitlab
        .getDefaultBranch(input)
        .pipe(Effect.mapError((error) => providerError("getDefaultBranch", error))),
    checkoutChangeRequest: (input) =>
      gitlab
        .checkoutMergeRequest(input)
        .pipe(Effect.mapError((error) => providerError("checkoutChangeRequest", error))),
  });
});

export const layer = Layer.effect(SourceControlProvider.SourceControlProvider, make());
