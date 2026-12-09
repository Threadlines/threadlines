import * as NodeOS from "node:os";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  SourceControlRepositoryError,
  type SourceControlCloneRepositoryInput,
  type SourceControlCloneRepositoryResult,
  type SourceControlListRepositoriesInput,
  type SourceControlListRepositoriesResult,
  type SourceControlCloneProtocol,
  type SourceControlProviderKind,
  type SourceControlPublishRepositoryInput,
  type SourceControlPublishRepositoryResult,
  type SourceControlRepositoryCloneUrls,
  type SourceControlRepositoryInfo,
  type SourceControlRepositoryLookupInput,
} from "@threadlines/contracts";
import { deriveRepositoryDirectoryName, parseGitRemoteEndpoint } from "@threadlines/shared/git";
import {
  canonicalSourceControlHost,
  defaultSourceControlHost,
  normalizeSourceControlAuthHost,
  resolveRemoteCloneProtocol,
} from "@threadlines/shared/sourceControl";

import { ServerConfig } from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as JjVcsWorkflow from "../vcs/JjVcsWorkflow.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as SourceControlProviderRegistry from "./SourceControlProviderRegistry.ts";
const isSourceControlRepositoryError = Schema.is(SourceControlRepositoryError);

export interface SourceControlRepositoryServiceShape {
  readonly lookupRepository: (
    input: SourceControlRepositoryLookupInput,
  ) => Effect.Effect<SourceControlRepositoryInfo, SourceControlRepositoryError>;
  readonly listRepositories: (
    input: SourceControlListRepositoriesInput,
  ) => Effect.Effect<SourceControlListRepositoriesResult, SourceControlRepositoryError>;
  readonly cloneRepository: (
    input: SourceControlCloneRepositoryInput,
  ) => Effect.Effect<SourceControlCloneRepositoryResult, SourceControlRepositoryError>;
  readonly publishRepository: (
    input: SourceControlPublishRepositoryInput,
  ) => Effect.Effect<SourceControlPublishRepositoryResult, SourceControlRepositoryError>;
}

export class SourceControlRepositoryService extends Context.Service<
  SourceControlRepositoryService,
  SourceControlRepositoryServiceShape
>()("threadlines/source-control/SourceControlRepositoryService") {}

function detailFromUnknown(cause: unknown): string {
  if (typeof cause === "object" && cause !== null) {
    if ("detail" in cause && typeof cause.detail === "string" && cause.detail.length > 0) {
      return cause.detail;
    }
    if ("message" in cause && typeof cause.message === "string" && cause.message.length > 0) {
      return cause.message;
    }
  }

  return "An unexpected source control error occurred.";
}

function repositoryError(input: {
  readonly operation: string;
  readonly provider: SourceControlProviderKind;
  readonly detail: string;
  readonly cause?: unknown;
}): SourceControlRepositoryError {
  return new SourceControlRepositoryError({
    provider: input.provider,
    operation: input.operation,
    detail: input.detail,
    ...(input.cause === undefined ? {} : { cause: input.cause }),
  });
}

function mapRepositoryError(operation: string, provider: SourceControlProviderKind) {
  return Effect.mapError((cause: unknown) =>
    isSourceControlRepositoryError(cause)
      ? cause
      : repositoryError({
          operation,
          provider,
          detail: detailFromUnknown(cause),
          cause,
        }),
  );
}

function toRepositoryInfo(
  provider: SourceControlProviderKind,
  urls: SourceControlRepositoryCloneUrls,
): SourceControlRepositoryInfo {
  return {
    provider,
    nameWithOwner: urls.nameWithOwner,
    url: urls.url,
    sshUrl: urls.sshUrl,
  };
}

function repositoryBaseUrl(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

function selectRemoteUrl(
  urls: SourceControlRepositoryCloneUrls,
  protocol: "ssh" | "https",
): string {
  return protocol === "https" ? urls.url : urls.sshUrl;
}

function expandHomePath(input: string, path: Path.Path): string {
  if (input === "~") {
    return NodeOS.homedir();
  }
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(NodeOS.homedir(), input.slice(2));
  }
  return input;
}

export const make = Effect.fn("makeSourceControlRepositoryService")(function* () {
  const config = yield* ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const jjWorkflow = yield* Effect.serviceOption(JjVcsWorkflow.JjVcsWorkflow);
  const vcsRegistry = yield* Effect.serviceOption(VcsDriverRegistry.VcsDriverRegistry);
  const path = yield* Path.Path;
  const providers = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const serverSettings = yield* Effect.serviceOption(ServerSettingsService);

  const resolveEffectiveProtocol = (input: {
    readonly provider: SourceControlProviderKind;
    readonly host?: string | undefined;
    readonly requestedProtocol: SourceControlCloneProtocol | undefined;
  }): Effect.Effect<"ssh" | "https"> =>
    Effect.gen(function* () {
      if (input.requestedProtocol === "ssh" || input.requestedProtocol === "https") {
        return input.requestedProtocol;
      }
      const configuredProtocol = yield* Option.match(serverSettings, {
        onNone: () => Effect.succeed<SourceControlCloneProtocol>("auto"),
        onSome: (service) =>
          service.readStored.pipe(
            Effect.map((settings) => settings.sourceControlRemoteProtocol),
            Effect.catch(() => Effect.succeed<SourceControlCloneProtocol>("auto")),
          ),
      });
      if (configuredProtocol === "ssh" || configuredProtocol === "https") {
        return configuredProtocol;
      }
      const normalizedHost = canonicalSourceControlHost(input.host);
      const providerPreferredProtocol =
        input.provider === "unknown"
          ? null
          : yield* providers.discover.pipe(
              Effect.map((items) => {
                const matched = items.find((item) => item.kind === input.provider);
                if (!matched) {
                  return null;
                }
                if (normalizedHost !== null) {
                  const hostAccounts = (matched.auth.accounts ?? []).filter(
                    (account) => canonicalSourceControlHost(account.host) === normalizedHost,
                  );
                  const hostAccount =
                    hostAccounts.find(
                      (account) => account.status === "authenticated" && account.active === true,
                    ) ??
                    hostAccounts.find((account) => account.status === "authenticated") ??
                    hostAccounts[0];
                  if (hostAccount?.preferredProtocol) {
                    return hostAccount.preferredProtocol;
                  }
                }
                return matched.auth.preferredProtocol ?? null;
              }),
              Effect.catch(() => Effect.succeed(null)),
            );
      return resolveRemoteCloneProtocol({
        ...(input.requestedProtocol !== undefined
          ? { explicitProtocol: input.requestedProtocol }
          : {}),
        configuredProtocol,
        providerPreferredProtocol,
      });
    });

  const ensureConcreteProvider = (input: {
    readonly operation: string;
    readonly provider: SourceControlProviderKind;
  }) => {
    if (input.provider !== "unknown") {
      return Effect.succeed(input.provider);
    }

    return Effect.fail(
      repositoryError({
        operation: input.operation,
        provider: input.provider,
        detail: "Choose a source control provider before continuing.",
      }),
    );
  };

  /**
   * Refuse caller-supplied hosts that are not the provider's canonical cloud
   * host or an authenticated host discovered on this server so ambient
   * enterprise tokens (such as GH_ENTERPRISE_TOKEN or GITLAB_TOKEN) can never
   * be directed at an arbitrary attacker host.
   */
  const ensureAuthorizedHost = (input: {
    readonly operation: string;
    readonly provider: Exclude<SourceControlProviderKind, "unknown">;
    readonly host: string | undefined;
  }): Effect.Effect<string | undefined, SourceControlRepositoryError> =>
    Effect.gen(function* () {
      const readAllowedHosts = Effect.gen(function* () {
        const discovered = yield* providers.discover.pipe(
          Effect.map((items) => items.find((item) => item.kind === input.provider) ?? null),
          Effect.catch(() => Effect.succeed(null)),
        );
        const allowedHosts = new Set<string>();
        const normalizeAccountHost = (raw: string): string | null =>
          input.provider === "gitea"
            ? normalizeSourceControlAuthHost(raw)
            : canonicalSourceControlHost(raw);
        if (discovered !== null) {
          if (discovered.auth.status === "authenticated" && Option.isSome(discovered.auth.host)) {
            const singleHost = normalizeAccountHost(discovered.auth.host.value);
            if (singleHost !== null) {
              allowedHosts.add(singleHost);
            }
          }
          for (const account of discovered.auth.accounts ?? []) {
            if (account.status !== "authenticated") {
              continue;
            }
            const accountHost = normalizeAccountHost(account.host);
            if (accountHost !== null) {
              allowedHosts.add(accountHost);
            }
          }
        }
        return allowedHosts;
      });

      if (input.host === undefined) {
        if (input.provider === "gitea") {
          const allowedHosts = yield* readAllowedHosts;
          if (allowedHosts.size === 1) {
            return [...allowedHosts][0];
          }
          if (allowedHosts.size === 0) {
            return yield* repositoryError({
              operation: input.operation,
              provider: input.provider,
              detail:
                "No Gitea or Forgejo host is authenticated on this server. Sign in from Source Control settings first.",
            });
          }
          return yield* repositoryError({
            operation: input.operation,
            provider: input.provider,
            detail:
              "Multiple Gitea / Forgejo hosts are signed in. Select a target host before continuing.",
          });
        }
        return undefined;
      }
      const normalized = normalizeSourceControlAuthHost(input.host);
      if (normalized === null) {
        return yield* repositoryError({
          operation: input.operation,
          provider: input.provider,
          detail: "Enter a valid host name before continuing.",
        });
      }
      const defaultHost = defaultSourceControlHost(input.provider);
      if (defaultHost !== null && normalized === defaultHost) {
        return normalized;
      }
      const allowedHosts = yield* readAllowedHosts;
      if (allowedHosts.has(normalized)) {
        return normalized;
      }
      return yield* repositoryError({
        operation: input.operation,
        provider: input.provider,
        detail: `Host "${normalized}" is not authenticated for ${input.provider} on this server. Sign in to that host in Source Control settings first.`,
      });
    });

  const ensureValidLookupRepository = (input: {
    readonly operation: string;
    readonly provider: Exclude<SourceControlProviderKind, "unknown">;
    readonly repository: string;
  }): Effect.Effect<string, SourceControlRepositoryError> => {
    const trimmed = input.repository.trim();
    if (
      trimmed.length === 0 ||
      trimmed.startsWith("-") ||
      trimmed.includes("://") ||
      /\s/.test(trimmed)
    ) {
      return repositoryError({
        operation: input.operation,
        provider: input.provider,
        detail: "Enter a valid repository path without a URL scheme or leading dash.",
      });
    }
    if (
      input.provider === "github" ||
      input.provider === "bitbucket" ||
      input.provider === "gitea"
    ) {
      const segments = trimmed.split("/");
      if (
        segments.length !== 2 ||
        segments.some(
          (segment) =>
            segment.length === 0 || segment === "." || segment === ".." || segment.startsWith("-"),
        )
      ) {
        return repositoryError({
          operation: input.operation,
          provider: input.provider,
          detail:
            input.provider === "github"
              ? "Enter a GitHub repository as owner/repo."
              : input.provider === "gitea"
                ? "Enter a Gitea / Forgejo repository as owner/repo."
                : "Enter a Bitbucket repository as workspace/repo.",
        });
      }
    }
    return Effect.succeed(trimmed);
  };

  const lookupRepository = Effect.fn("SourceControlRepositoryService.lookupRepository")(function* (
    input: SourceControlRepositoryLookupInput,
  ) {
    const providerKind = yield* ensureConcreteProvider({
      operation: "lookupRepository",
      provider: input.provider,
    });
    const repository = yield* ensureValidLookupRepository({
      operation: "lookupRepository",
      provider: providerKind,
      repository: input.repository,
    });
    const authorizedHost = yield* ensureAuthorizedHost({
      operation: "lookupRepository",
      provider: providerKind,
      host: input.host,
    });
    const provider = yield* providers.get(providerKind);
    const urls = yield* provider.getRepositoryCloneUrls({
      cwd: input.cwd ?? config.cwd,
      ...(authorizedHost !== undefined ? { host: authorizedHost } : {}),
      repository,
    });
    return toRepositoryInfo(providerKind, urls);
  });

  const listRepositories = Effect.fn("SourceControlRepositoryService.listRepositories")(function* (
    input: SourceControlListRepositoriesInput,
  ) {
    const providerKind = yield* ensureConcreteProvider({
      operation: "listRepositories",
      provider: input.provider,
    });
    const authorizedHost = yield* ensureAuthorizedHost({
      operation: "listRepositories",
      provider: providerKind,
      host: input.host,
    });
    const provider = yield* providers.get(providerKind);
    const repositories = yield* provider.listRepositories({
      cwd: input.cwd ?? config.cwd,
      ...(authorizedHost !== undefined ? { host: authorizedHost } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    });
    return { repositories };
  });

  const normalizeDestinationPath = Effect.fn("SourceControlRepositoryService.normalizeDestination")(
    function* (destinationPath: string) {
      const trimmed = destinationPath.trim();
      if (trimmed.length === 0) {
        return yield* repositoryError({
          operation: "cloneRepository",
          provider: "unknown",
          detail: "Choose a destination path before cloning.",
        });
      }

      return path.resolve(expandHomePath(trimmed, path));
    },
  );

  const prepareConcreteDestination = Effect.fn(
    "SourceControlRepositoryService.prepareConcreteDestination",
  )(function* (normalizedDestination: string, provider: SourceControlProviderKind) {
    if (yield* fileSystem.exists(normalizedDestination).pipe(Effect.orElseSucceed(() => false))) {
      const entries = yield* fileSystem
        .readDirectory(normalizedDestination, { recursive: false })
        .pipe(
          Effect.mapError((cause) =>
            repositoryError({
              operation: "cloneRepository",
              provider,
              detail: "Destination path already exists and is not a directory.",
              cause,
            }),
          ),
        );
      if (entries.length > 0) {
        return yield* repositoryError({
          operation: "cloneRepository",
          provider,
          detail: "Destination path already exists and is not empty.",
        });
      }
    } else {
      yield* fileSystem.makeDirectory(path.dirname(normalizedDestination), { recursive: true });
    }

    return {
      destinationPath: normalizedDestination,
      parentPath: path.dirname(normalizedDestination),
      directoryName: path.basename(normalizedDestination),
    };
  });

  const prepareDestination = Effect.fn("SourceControlRepositoryService.prepareDestination")(
    function* (input: {
      readonly destinationPath: string;
      readonly provider: SourceControlProviderKind;
      readonly fallbackDirectoryName: string | null;
    }) {
      const normalizedDestination = yield* normalizeDestinationPath(input.destinationPath);
      if (
        input.fallbackDirectoryName &&
        (yield* fileSystem.exists(normalizedDestination).pipe(Effect.orElseSucceed(() => false)))
      ) {
        const entries = yield* fileSystem
          .readDirectory(normalizedDestination, { recursive: false })
          .pipe(
            Effect.mapError((cause) =>
              repositoryError({
                operation: "cloneRepository",
                provider: input.provider,
                detail: "Destination path already exists and is not a directory.",
                cause,
              }),
            ),
          );
        if (
          entries.length > 0 &&
          path.basename(normalizedDestination).toLowerCase() !==
            input.fallbackDirectoryName.toLowerCase()
        ) {
          return yield* prepareConcreteDestination(
            path.join(normalizedDestination, input.fallbackDirectoryName),
            input.provider,
          );
        }
      }

      return yield* prepareConcreteDestination(normalizedDestination, input.provider);
    },
  );

  const cloneRepository = Effect.fn("SourceControlRepositoryService.cloneRepository")(function* (
    input: SourceControlCloneRepositoryInput,
  ) {
    let provider: SourceControlProviderKind = input.provider ?? "unknown";
    const preparedDestination = yield* prepareDestination({
      destinationPath: input.destinationPath,
      provider,
      fallbackDirectoryName:
        deriveRepositoryDirectoryName(input.repository) ??
        deriveRepositoryDirectoryName(input.remoteUrl),
    });
    let repository: SourceControlRepositoryInfo | null = null;
    let remoteUrl = input.remoteUrl?.trim() ?? null;

    if (input.provider && input.repository) {
      repository = yield* lookupRepository({
        provider: input.provider,
        repository: input.repository,
        ...(input.host !== undefined ? { host: input.host } : {}),
        cwd: preparedDestination.parentPath,
      });
      const effectiveProtocol = yield* resolveEffectiveProtocol({
        provider: input.provider,
        ...(input.host !== undefined ? { host: input.host } : {}),
        requestedProtocol: input.protocol,
      });
      remoteUrl = selectRemoteUrl(repository, effectiveProtocol);
      provider = input.provider;
    }

    if (!remoteUrl) {
      return yield* repositoryError({
        operation: "cloneRepository",
        provider,
        detail: "Enter a repository path or clone URL before cloning.",
      });
    }

    if (input.provider === "gitea" && !input.repository) {
      const authorizedHost = yield* ensureAuthorizedHost({
        operation: "cloneRepository",
        provider: "gitea",
        host: input.host,
      });
      if (authorizedHost !== undefined) {
        const endpoint = parseGitRemoteEndpoint(remoteUrl);
        if (endpoint === null) {
          return yield* repositoryError({
            operation: "cloneRepository",
            provider: "gitea",
            detail: "Invalid Gitea / Forgejo clone URL.",
          });
        }
        let remoteMatchesHost = false;
        if (/^https?:\/\//iu.test(remoteUrl)) {
          try {
            remoteMatchesHost =
              normalizeSourceControlAuthHost(new URL(remoteUrl).host) === authorizedHost;
          } catch {
            remoteMatchesHost = false;
          }
        } else {
          const sshHostname = endpoint.host.trim().toLowerCase().replace(/:\d+$/u, "");
          const authorizedHostname = authorizedHost.replace(/:\d+$/u, "");
          remoteMatchesHost = sshHostname === authorizedHostname;
        }
        if (!remoteMatchesHost) {
          return yield* repositoryError({
            operation: "cloneRepository",
            provider: "gitea",
            detail: `Clone URL does not match authorized Gitea / Forgejo host "${authorizedHost}".`,
          });
        }
      }
    }

    yield* git.execute({
      operation: "SourceControlRepositoryService.cloneRepository",
      cwd: preparedDestination.parentPath,
      args: ["clone", remoteUrl, preparedDestination.directoryName],
      timeoutMs: 120_000,
      maxOutputBytes: 256 * 1024,
    });

    return {
      cwd: preparedDestination.destinationPath,
      remoteUrl,
      repository,
    };
  });

  const publishRepository = Effect.fn("SourceControlRepositoryService.publishRepository")(
    function* (input: SourceControlPublishRepositoryInput) {
      const providerKind = yield* ensureConcreteProvider({
        operation: "publishRepository",
        provider: input.provider,
      });
      const authorizedHost = yield* ensureAuthorizedHost({
        operation: "publishRepository",
        provider: providerKind,
        host: input.host,
      });
      const validatedRepository =
        providerKind === "gitea"
          ? yield* ensureValidLookupRepository({
              operation: "publishRepository",
              provider: providerKind,
              repository: input.repository,
            })
          : input.repository.trim();
      const provider = yield* providers.get(providerKind);
      // Propagate VCS detection failures instead of silently falling back to Git
      // (VcsDriverRegistry already handles the narrow default-ENOENT colocated fallback).
      const detectedVcs = Option.isSome(vcsRegistry)
        ? yield* vcsRegistry.value.detect({ cwd: input.cwd })
        : null;
      const useJjWorkflow = detectedVcs?.kind === "jj" && Option.isSome(jjWorkflow);

      if (useJjWorkflow && detectedVcs !== null) {
        const jj = jjWorkflow.value;
        // Propagate local inspection errors BEFORE creating a remote so a transient
        // timeout never creates an empty remote or misreports a populated repo.
        const [localDetails, localBranches] = yield* Effect.all([
          jj.statusDetails(input.cwd),
          jj.listLocalBranchNames(input.cwd),
        ]);
        const isNonRootSha = (sha: string | null | undefined): sha is string =>
          typeof sha === "string" && sha.length > 0 && !/^0+$/u.test(sha);
        type JjPublishTarget =
          | {
              readonly kind: "bookmark";
              readonly name: string;
              readonly isDefault: boolean;
              readonly commitSha: string;
            }
          | { readonly kind: "completed_parent"; readonly revision: string }
          | null;
        let publishTarget: JjPublishTarget = null;
        if (localDetails.branch && isNonRootSha(localDetails.headSha)) {
          publishTarget = {
            kind: "bookmark",
            name: localDetails.branch,
            isDefault: localDetails.isDefaultBranch,
            commitSha: localDetails.headSha,
          };
        } else {
          const resolveHeadCommit = detectedVcs.driver.checkpoints?.resolveHeadCommit;
          if (!resolveHeadCommit) {
            return yield* repositoryError({
              operation: "publishRepository",
              provider: providerKind,
              detail: "Could not inspect the Jujutsu repository's completed revision.",
            });
          }
          const completedParentSha = yield* resolveHeadCommit(input.cwd);
          if (isNonRootSha(completedParentSha)) {
            publishTarget = {
              kind: "completed_parent",
              revision: completedParentSha,
            };
          }
        }

        const urls = yield* provider.createRepository({
          cwd: input.cwd,
          ...(authorizedHost !== undefined ? { host: authorizedHost } : {}),
          repository: validatedRepository,
          visibility: input.visibility,
          ...(input.description ? { description: input.description.trim() } : {}),
          ...(input.team ? { team: input.team.trim() } : {}),
        });
        const effectiveProtocol = yield* resolveEffectiveProtocol({
          provider: providerKind,
          ...(authorizedHost !== undefined ? { host: authorizedHost } : {}),
          requestedProtocol: input.protocol,
        });
        const remoteUrl = selectRemoteUrl(urls, effectiveProtocol);
        const remoteName = yield* jj.ensureRemote({
          cwd: input.cwd,
          preferredName: input.remoteName?.trim() || "origin",
          url: remoteUrl,
        });
        const providerDefaultBranch =
          urls.defaultBranch ??
          (yield* provider
            .getDefaultBranch({
              cwd: input.cwd,
              context: {
                provider: {
                  kind: providerKind,
                  name: providerKind,
                  baseUrl: repositoryBaseUrl(urls.url),
                },
                remoteName,
                remoteUrl,
              },
            })
            .pipe(Effect.catch(() => Effect.succeed(null)))) ??
          "main";

        if (publishTarget === null) {
          return {
            repository: toRepositoryInfo(providerKind, urls),
            remoteName,
            remoteUrl,
            branch: localDetails.branch ?? providerDefaultBranch,
            status: "remote_added" as const,
          };
        }

        let publishBranch: string;
        let expectedCommitSha: string;
        if (publishTarget.kind === "bookmark") {
          publishBranch = publishTarget.name;
          expectedCommitSha = publishTarget.commitSha;
          if (
            publishTarget.isDefault &&
            publishBranch !== providerDefaultBranch &&
            !localBranches.includes(providerDefaultBranch)
          ) {
            const renamed = yield* jj.renameBranch({
              cwd: input.cwd,
              oldBranch: publishBranch,
              newBranch: providerDefaultBranch,
            });
            publishBranch = renamed.branch;
          }
        } else {
          publishBranch = providerDefaultBranch;
          expectedCommitSha = publishTarget.revision;
          if (localBranches.includes(publishBranch)) {
            return {
              repository: toRepositoryInfo(providerKind, urls),
              remoteName,
              remoteUrl,
              branch: publishBranch,
              status: "remote_added" as const,
            };
          }
          yield* jj.createBookmarkAtRevision({
            cwd: input.cwd,
            refName: publishBranch,
            revision: publishTarget.revision,
            setActive: true,
          });
        }

        const pushResult = yield* jj.pushBookmark({
          cwd: input.cwd,
          bookmark: publishBranch,
          remoteName,
          expectedCommitSha,
        });
        return {
          repository: toRepositoryInfo(providerKind, urls),
          remoteName,
          remoteUrl,
          branch: pushResult.branch,
          ...(pushResult.upstreamBranch ? { upstreamBranch: pushResult.upstreamBranch } : {}),
          status: "pushed" as const,
        };
      }

      const localDetails = yield* git
        .statusDetails(input.cwd)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const hasCommits = yield* git
        .execute({
          operation: "SourceControlRepositoryService.publishRepository.headCheck",
          cwd: input.cwd,
          args: ["rev-parse", "--verify", "HEAD"],
        })
        .pipe(
          Effect.map(() => true),
          Effect.catch(() => Effect.succeed(false)),
        );
      const urls = yield* provider.createRepository({
        cwd: input.cwd,
        ...(authorizedHost !== undefined ? { host: authorizedHost } : {}),
        repository: validatedRepository,
        visibility: input.visibility,
        ...(input.description ? { description: input.description.trim() } : {}),
        ...(input.team ? { team: input.team.trim() } : {}),
      });
      const effectiveProtocol = yield* resolveEffectiveProtocol({
        provider: providerKind,
        ...(authorizedHost !== undefined ? { host: authorizedHost } : {}),
        requestedProtocol: input.protocol,
      });
      const remoteUrl = selectRemoteUrl(urls, effectiveProtocol);
      const remoteName = yield* git.ensureRemote({
        cwd: input.cwd,
        preferredName: input.remoteName?.trim() || "origin",
        url: remoteUrl,
      });

      const providerDefaultBranch =
        urls.defaultBranch ??
        (yield* provider
          .getDefaultBranch({
            cwd: input.cwd,
            context: {
              provider: {
                kind: providerKind,
                name: providerKind,
                baseUrl: repositoryBaseUrl(urls.url),
              },
              remoteName,
              remoteUrl,
            },
          })
          .pipe(Effect.catch(() => Effect.succeed(null)))) ??
        "main";

      let publishBranch = localDetails?.branch ?? providerDefaultBranch;
      if (localDetails?.isDefaultBranch === true && publishBranch !== providerDefaultBranch) {
        const renamed = yield* git.renameBranch({
          cwd: input.cwd,
          oldBranch: publishBranch,
          newBranch: providerDefaultBranch,
        });
        publishBranch = renamed.branch;
      }

      // An empty local repo (no commits) would make `git push HEAD:...` fail
      // with an opaque "src refspec HEAD does not match any". Treat this as a
      // partial success: the remote was created and wired up, but there is
      // nothing to push yet. The unborn branch is still aligned with the
      // provider's default so the first commit publishes to the expected ref.
      if (!hasCommits) {
        return {
          repository: toRepositoryInfo(providerKind, urls),
          remoteName,
          remoteUrl,
          branch: publishBranch,
          status: "remote_added" as const,
        };
      }

      const pushResult = yield* git.pushCurrentBranch(input.cwd, null, { remoteName });

      return {
        repository: toRepositoryInfo(providerKind, urls),
        remoteName,
        remoteUrl,
        branch: pushResult.branch,
        ...(pushResult.upstreamBranch ? { upstreamBranch: pushResult.upstreamBranch } : {}),
        status: "pushed" as const,
      };
    },
  );

  return SourceControlRepositoryService.of({
    lookupRepository: (input) =>
      lookupRepository(input).pipe(mapRepositoryError("lookupRepository", input.provider)),
    listRepositories: (input) =>
      listRepositories(input).pipe(mapRepositoryError("listRepositories", input.provider)),
    cloneRepository: (input) =>
      cloneRepository(input).pipe(
        mapRepositoryError("cloneRepository", input.provider ?? "unknown"),
      ),
    publishRepository: (input) =>
      publishRepository(input).pipe(mapRepositoryError("publishRepository", input.provider)),
  });
});

export const layer = Layer.effect(SourceControlRepositoryService, make());
