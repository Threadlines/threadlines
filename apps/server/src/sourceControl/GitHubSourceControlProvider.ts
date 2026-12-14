import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  SourceControlProviderError,
  type ChangeRequest,
  type ChangeRequestState,
  type SourceControlProviderAccount,
  type SourceControlRepositoryInfo,
} from "@threadlines/contracts";
import { parseGitHubRemoteSpecFromRemoteUrl, type GitHubRemoteSpec } from "@threadlines/shared/git";
import { decodeJsonResult } from "@threadlines/shared/schemaJson";
import { canonicalSourceControlHost } from "@threadlines/shared/sourceControl";

import { withGitHubMergeQueue } from "./gitHubMergeQueue.ts";
import * as GitHubCli from "./GitHubCli.ts";
import { THREADLINES_GITHUB_CLI_ENV } from "./GitHubCliEnvironment.ts";
import {
  findAuthenticatedGitHubAccount,
  hasAuthenticatedGitHubHost,
  parseGitHubAuthStatus,
} from "./gitHubAuthStatus.ts";
import * as GitHubPullRequests from "./gitHubPullRequests.ts";
import * as SourceControlProvider from "./SourceControlProvider.ts";
import * as SourceControlProviderDiscovery from "./SourceControlProviderDiscovery.ts";
const isSourceControlProviderError = Schema.is(SourceControlProviderError);

const MERGED_SAMPLE_FETCH_MULTIPLIER = 4;

const GitHubMergedPullRequestSampleSchema = Schema.Array(
  Schema.Struct({
    title: Schema.String,
    body: Schema.optional(Schema.NullOr(Schema.String)),
    author: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          is_bot: Schema.optional(Schema.Boolean),
        }),
      ),
    ),
  }),
);
const decodeMergedPullRequestSamples = decodeJsonResult(GitHubMergedPullRequestSampleSchema);

function providerError(
  operation: string,
  cause: GitHubCli.GitHubCliError,
): SourceControlProviderError {
  return new SourceControlProviderError({
    provider: "github",
    operation,
    detail: cause.detail,
    cause,
  });
}

function toChangeRequest(summary: GitHubCli.GitHubPullRequestSummary): ChangeRequest {
  return {
    provider: "github",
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

function toRepositoryInfo(
  summary: GitHubCli.GitHubRepositoryCloneUrls,
): SourceControlRepositoryInfo {
  return {
    provider: "github",
    nameWithOwner: summary.nameWithOwner,
    url: summary.url,
    sshUrl: summary.sshUrl,
  };
}

function remoteFromContext(
  context: SourceControlProvider.SourceControlProviderContext | undefined,
): GitHubRemoteSpec | undefined {
  if (context?.provider.kind !== "github") {
    return undefined;
  }

  return parseGitHubRemoteSpecFromRemoteUrl(context.remoteUrl, { allowAnyHost: true }) ?? undefined;
}

function repoTargetOptionsFromContext(
  context: SourceControlProvider.SourceControlProviderContext | undefined,
): { readonly host?: string; readonly repository?: string } {
  const remote = remoteFromContext(context);
  return remote !== undefined ? { host: remote.host, repository: remote.repoArg } : {};
}

function apiRepositoryOptionsFromContext(
  context: SourceControlProvider.SourceControlProviderContext | undefined,
): { readonly host?: string; readonly repository?: string } {
  const remote = remoteFromContext(context);
  return remote !== undefined ? { host: remote.host, repository: remote.repository } : {};
}

function repositoryFlagArgs(repository: string | undefined): ReadonlyArray<string> {
  const trimmed = repository?.trim() ?? "";
  return trimmed.length > 0 ? ["--repo", trimmed] : [];
}

function sortGitHubAuthAccounts(
  accounts: ReadonlyArray<ReturnType<typeof parseGitHubAuthStatus>["accounts"][number]>,
): ReadonlyArray<ReturnType<typeof parseGitHubAuthStatus>["accounts"][number]> {
  return [...accounts].toSorted((left, right) => {
    if (left.host !== right.host) {
      if (left.host === "github.com") return -1;
      if (right.host === "github.com") return 1;
      return left.host.localeCompare(right.host);
    }
    return left.account.localeCompare(right.account);
  });
}

function toGitHubProviderAccounts(
  accounts: ReadonlyArray<ReturnType<typeof parseGitHubAuthStatus>["accounts"][number]>,
): ReadonlyArray<SourceControlProviderAccount> {
  // Keep rows in stable host + account order so switching the active account
  // never reorders buttons under the user's pointer.
  return sortGitHubAuthAccounts(accounts).map((entry) => ({
    host: entry.host,
    account: Option.some(entry.account),
    status: entry.authenticated ? ("authenticated" as const) : ("unauthenticated" as const),
    active: entry.active,
    ...(entry.preferredProtocol !== null ? { preferredProtocol: entry.preferredProtocol } : {}),
    source: entry.source ?? "cli",
    detail: entry.error ? Option.some(entry.error) : Option.none(),
  }));
}

function parseGitHubAuth(input: SourceControlProviderDiscovery.SourceControlAuthProbeInput) {
  if (input.stdoutTruncated === true || input.stderrTruncated === true) {
    return SourceControlProviderDiscovery.providerAuth({
      status: "unknown",
      detail: "GitHub CLI auth status output was too large to parse completely.",
    });
  }

  const output = SourceControlProviderDiscovery.combinedAuthOutput(input);
  const authStatus = parseGitHubAuthStatus(input.stdout);
  const sortedAccounts = authStatus.parsed ? sortGitHubAuthAccounts(authStatus.accounts) : [];
  const accounts = authStatus.parsed ? toGitHubProviderAccounts(authStatus.accounts) : undefined;
  const authenticatedAccount = findAuthenticatedGitHubAccount(sortedAccounts);
  const host = authenticatedAccount?.host;

  if (authenticatedAccount) {
    return SourceControlProviderDiscovery.providerAuth({
      status: "authenticated",
      account: authenticatedAccount.account,
      host,
      ...(authenticatedAccount.preferredProtocol !== null
        ? { preferredProtocol: authenticatedAccount.preferredProtocol }
        : {}),
      ...(accounts !== undefined ? { accounts } : {}),
    });
  }

  const failedAccount = authStatus.accounts.find((entry) => entry.active) ?? authStatus.accounts[0];
  if (authStatus.parsed) {
    return SourceControlProviderDiscovery.providerAuth({
      status: "unauthenticated",
      host: failedAccount?.host,
      detail:
        failedAccount?.error ??
        "Run `gh auth login` to authenticate GitHub CLI with an active account.",
      ...(accounts !== undefined ? { accounts } : {}),
    });
  }

  if (input.exitCode !== 0) {
    return SourceControlProviderDiscovery.providerAuth({
      status: "unauthenticated",
      host,
      detail:
        SourceControlProviderDiscovery.firstSafeAuthLine(output) ??
        "Run `gh auth login` to authenticate GitHub CLI.",
    });
  }

  return SourceControlProviderDiscovery.providerAuth({
    status: "unknown",
    host,
    detail: "GitHub CLI auth status could not be parsed.",
  });
}

function refineUnknownGitHubRemote(
  input: SourceControlProviderDiscovery.SourceControlUnknownRemoteRefinementInput,
) {
  const host = canonicalSourceControlHost(input.context.provider.name);
  if (host === null) {
    return null;
  }
  const authStatus = parseGitHubAuthStatus(input.auth.stdout);
  if (!hasAuthenticatedGitHubHost(authStatus.accounts, host)) {
    return null;
  }

  return {
    kind: "github",
    name: "GitHub Self-Hosted",
    baseUrl: input.context.provider.baseUrl,
  } as const;
}

export const discovery = {
  type: "cli",
  kind: "github",
  label: "GitHub",
  executable: "gh",
  versionArgs: ["--version"],
  authArgs: ["auth", "status", "--json", "hosts"],
  env: THREADLINES_GITHUB_CLI_ENV,
  parseAuth: parseGitHubAuth,
  refineUnknownRemote: refineUnknownGitHubRemote,
  installHint:
    "Install the GitHub command-line tool (`gh`) via https://cli.github.com/ or your package manager (for example `brew install gh`).",
} satisfies SourceControlProviderDiscovery.SourceControlCliDiscoverySpec;

export const make = Effect.fn("makeGitHubSourceControlProvider")(function* () {
  const github = yield* GitHubCli.GitHubCli;

  const listChangeRequests: SourceControlProvider.SourceControlProviderShape["listChangeRequests"] =
    (input) => {
      const remote = remoteFromContext(input.context);
      if (input.state === "open") {
        return github
          .listOpenPullRequests({
            cwd: input.cwd,
            ...(remote !== undefined ? { host: remote.host, repository: remote.repoArg } : {}),
            headSelector: input.headSelector,
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          })
          .pipe(
            Effect.map((items) => items.map(toChangeRequest)),
            Effect.mapError((error) => providerError("listChangeRequests", error)),
          );
      }

      const stateArg: ChangeRequestState | "all" = input.state;
      return github
        .execute({
          cwd: input.cwd,
          ...(remote !== undefined ? { host: remote.host } : {}),
          args: [
            "pr",
            "list",
            ...repositoryFlagArgs(remote?.repoArg),
            "--head",
            input.headSelector,
            "--state",
            stateArg,
            "--limit",
            String(input.limit ?? 20),
            "--json",
            "id,number,title,url,baseRefName,headRefName,state,mergedAt,updatedAt,autoMergeRequest,isCrossRepository,headRepository,headRepositoryOwner",
          ],
        })
        .pipe(
          Effect.flatMap((result) => {
            const raw = result.stdout.trim();
            if (raw.length === 0) {
              return Effect.succeed([]);
            }
            return Effect.sync(() => GitHubPullRequests.decodeGitHubPullRequestListJson(raw)).pipe(
              Effect.flatMap((decoded) =>
                Result.isSuccess(decoded)
                  ? withGitHubMergeQueue(github.execute, input.cwd, decoded.success).pipe(
                      Effect.map((rows) =>
                        rows.map((item) => ({
                          ...toChangeRequest(item),
                          updatedAt: item.updatedAt,
                        })),
                      ),
                    )
                  : Effect.fail(
                      new SourceControlProviderError({
                        provider: "github",
                        operation: "listChangeRequests",
                        detail: "GitHub CLI returned invalid change request JSON.",
                        cause: decoded.failure,
                      }),
                    ),
              ),
            );
          }),
          Effect.mapError((error) =>
            isSourceControlProviderError(error)
              ? error
              : providerError("listChangeRequests", error),
          ),
        );
    };

  const listRecentMergedChangeRequests: SourceControlProvider.SourceControlProviderShape["listRecentMergedChangeRequests"] =
    (input) => {
      const remote = remoteFromContext(input.context);
      return github
        .execute({
          cwd: input.cwd,
          ...(remote !== undefined ? { host: remote.host } : {}),
          args: [
            "pr",
            "list",
            ...repositoryFlagArgs(remote?.repoArg),
            "--state",
            "merged",
            // Bot pull requests (dependency bumps) are dropped below, so fetch
            // a few more than asked for to still fill the sample.
            "--limit",
            String(input.limit * MERGED_SAMPLE_FETCH_MULTIPLIER),
            "--json",
            "title,body,author",
          ],
        })
        .pipe(
          Effect.flatMap((result) => {
            const raw = result.stdout.trim();
            if (raw.length === 0) {
              return Effect.succeed([]);
            }
            const decoded = decodeMergedPullRequestSamples(raw);
            if (!Result.isSuccess(decoded)) {
              return Effect.fail(
                new SourceControlProviderError({
                  provider: "github",
                  operation: "listRecentMergedChangeRequests",
                  detail: "GitHub CLI returned invalid merged pull request JSON.",
                  cause: decoded.failure,
                }),
              );
            }
            return Effect.succeed(
              decoded.success
                .filter((entry) => entry.author?.is_bot !== true)
                .map((entry) => ({
                  title: entry.title.trim(),
                  body: entry.body?.trim() ?? "",
                }))
                .filter((sample) => sample.title.length > 0)
                .slice(0, input.limit),
            );
          }),
          Effect.mapError((error) =>
            isSourceControlProviderError(error)
              ? error
              : providerError("listRecentMergedChangeRequests", error),
          ),
        );
    };

  return SourceControlProvider.SourceControlProvider.of({
    kind: "github",
    listChangeRequests,
    listRecentMergedChangeRequests,
    getChangeRequest: (input) =>
      github
        .getPullRequest({
          cwd: input.cwd,
          ...repoTargetOptionsFromContext(input.context),
          reference: input.reference,
        })
        .pipe(
          Effect.map(toChangeRequest),
          Effect.mapError((error) => providerError("getChangeRequest", error)),
        ),
    createChangeRequest: (input) =>
      github
        .createPullRequest({
          cwd: input.cwd,
          ...repoTargetOptionsFromContext(input.context),
          baseBranch: input.baseRefName,
          headSelector: input.headSelector,
          title: input.title,
          bodyFile: input.bodyFile,
          ...(input.draft !== undefined ? { draft: input.draft } : {}),
        })
        .pipe(Effect.mapError((error) => providerError("createChangeRequest", error))),
    getRepositoryCloneUrls: (input) => {
      const remote = remoteFromContext(input.context);
      const host = canonicalSourceControlHost(input.host) ?? remote?.host;
      const trimmedRepo = input.repository.trim();
      const expectedPrefix = host && host !== "github.com" ? `${host}/` : null;
      const unprefixedRepo =
        expectedPrefix !== null && trimmedRepo.toLowerCase().startsWith(expectedPrefix)
          ? trimmedRepo.slice(expectedPrefix.length)
          : trimmedRepo;
      const segments = unprefixedRepo.split("/");
      if (
        trimmedRepo.includes("://") ||
        segments.length !== 2 ||
        segments.some(
          (segment) =>
            segment.length === 0 || segment === "." || segment === ".." || segment.startsWith("-"),
        )
      ) {
        return Effect.fail(
          new SourceControlProviderError({
            provider: "github",
            operation: "getRepositoryCloneUrls",
            detail: "GitHub repository must be specified as owner/repo.",
          }),
        );
      }
      const repository =
        host && host !== "github.com" ? `${host}/${unprefixedRepo}` : unprefixedRepo;
      return github
        .getRepositoryCloneUrls({
          cwd: input.cwd,
          ...(host ? { host } : {}),
          repository,
        })
        .pipe(Effect.mapError((error) => providerError("getRepositoryCloneUrls", error)));
    },
    listRepositories: (input) => {
      const host = canonicalSourceControlHost(input.host);
      return github
        .listRepositories({
          cwd: input.cwd,
          ...(host !== null ? { host } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        })
        .pipe(
          Effect.map((repositories) => repositories.map(toRepositoryInfo)),
          Effect.mapError((error) => providerError("listRepositories", error)),
        );
    },
    createRepository: (input) =>
      github
        .createRepository(input)
        .pipe(Effect.mapError((error) => providerError("createRepository", error))),
    getDefaultBranch: (input) =>
      github
        .getDefaultBranch({
          cwd: input.cwd,
          ...apiRepositoryOptionsFromContext(input.context),
        })
        .pipe(Effect.mapError((error) => providerError("getDefaultBranch", error))),
    checkoutChangeRequest: (input) =>
      github
        .checkoutPullRequest({
          cwd: input.cwd,
          ...repoTargetOptionsFromContext(input.context),
          reference: input.reference,
          ...(input.force !== undefined ? { force: input.force } : {}),
        })
        .pipe(Effect.mapError((error) => providerError("checkoutChangeRequest", error))),
  });
});

export const layer = Layer.effect(SourceControlProvider.SourceControlProvider, make());
