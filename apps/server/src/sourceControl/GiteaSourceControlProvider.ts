import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import {
  SourceControlProviderError,
  type ChangeRequest,
  type SourceControlRepositoryInfo,
} from "@threadlines/contracts";

import * as GiteaApi from "./GiteaApi.ts";
import type * as GiteaPullRequests from "./giteaPullRequests.ts";
import * as SourceControlProvider from "./SourceControlProvider.ts";
import type * as SourceControlProviderDiscovery from "./SourceControlProviderDiscovery.ts";

function providerError(
  operation: string,
  cause: GiteaApi.GiteaApiError,
): SourceControlProviderError {
  return new SourceControlProviderError({
    provider: "gitea",
    operation,
    detail: cause.detail,
    cause,
  });
}

function toChangeRequest(
  summary: GiteaPullRequests.NormalizedGiteaPullRequestRecord,
): ChangeRequest {
  return {
    provider: "gitea",
    number: summary.number,
    title: summary.title,
    url: summary.url,
    baseRefName: summary.baseRefName,
    headRefName: summary.headRefName,
    state: summary.state,
    updatedAt: summary.updatedAt ?? Option.none(),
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

export const make = Effect.fn("makeGiteaSourceControlProvider")(function* () {
  const gitea = yield* GiteaApi.GiteaApi;

  return SourceControlProvider.SourceControlProvider.of({
    kind: "gitea",
    listChangeRequests: (input) => {
      const source = SourceControlProvider.sourceControlRefFromInput(input);
      return gitea
        .listPullRequests({
          cwd: input.cwd,
          ...(input.context ? { context: input.context } : {}),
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
    listRecentMergedChangeRequests: (input) =>
      gitea
        .listRecentMergedPullRequests({
          cwd: input.cwd,
          ...(input.context ? { context: input.context } : {}),
          limit: input.limit,
        })
        .pipe(Effect.mapError((error) => providerError("listRecentMergedChangeRequests", error))),
    getChangeRequest: (input) =>
      gitea.getPullRequest(input).pipe(
        Effect.map(toChangeRequest),
        Effect.mapError((error) => providerError("getChangeRequest", error)),
      ),
    createChangeRequest: (input) => {
      const source = SourceControlProvider.sourceControlRefFromInput(input);
      return gitea
        .createPullRequest({
          cwd: input.cwd,
          ...(input.context ? { context: input.context } : {}),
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
      gitea
        .getRepositoryCloneUrls(input)
        .pipe(Effect.mapError((error) => providerError("getRepositoryCloneUrls", error))),
    listRepositories: (input) =>
      gitea.listRepositories(input).pipe(
        Effect.map((items) =>
          items.map((item): SourceControlRepositoryInfo => ({
            provider: "gitea",
            nameWithOwner: item.nameWithOwner,
            url: item.url,
            sshUrl: item.sshUrl,
          })),
        ),
        Effect.mapError((error) => providerError("listRepositories", error)),
      ),
    createRepository: (input) =>
      gitea
        .createRepository(input)
        .pipe(Effect.mapError((error) => providerError("createRepository", error))),
    getDefaultBranch: (input) =>
      gitea
        .getDefaultBranch({
          cwd: input.cwd,
          ...(input.context ? { context: input.context } : {}),
        })
        .pipe(Effect.mapError((error) => providerError("getDefaultBranch", error))),
    checkoutChangeRequest: (input) =>
      gitea
        .checkoutPullRequest({
          cwd: input.cwd,
          ...(input.context ? { context: input.context } : {}),
          reference: input.reference,
          ...(input.force !== undefined ? { force: input.force } : {}),
        })
        .pipe(Effect.mapError((error) => providerError("checkoutChangeRequest", error))),
  });
});

export const layer = Layer.effect(SourceControlProvider.SourceControlProvider, make());

export const makeDiscovery = Effect.fn("makeGiteaSourceControlProviderDiscovery")(function* () {
  const gitea = yield* GiteaApi.GiteaApi;

  return {
    type: "api",
    kind: "gitea",
    label: "Gitea / Forgejo",
    installHint:
      "Sign in with a personal access token in Settings -> Source Control, or set THREADLINES_GITEA_HOST and THREADLINES_GITEA_TOKEN on the server.",
    probeAuth: gitea.probeAuth,
    refineUnknownRemote: ({ context }) =>
      gitea.refineUnknownRemote({ remoteUrl: context.remoteUrl }),
  } satisfies SourceControlProviderDiscovery.SourceControlApiDiscoverySpec;
});
