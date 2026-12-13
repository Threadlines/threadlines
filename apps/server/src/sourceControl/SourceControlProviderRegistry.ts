import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import {
  SourceControlProviderError,
  type SourceControlProviderDiscoveryItem,
} from "@threadlines/contracts";
import type { SourceControlProviderKind } from "@threadlines/contracts";
import { detectSourceControlProviderFromRemoteUrl } from "@threadlines/shared/sourceControl";

import * as AzureDevOpsSourceControlProvider from "./AzureDevOpsSourceControlProvider.ts";
import * as BitbucketSourceControlProvider from "./BitbucketSourceControlProvider.ts";
import * as GiteaSourceControlProvider from "./GiteaSourceControlProvider.ts";
import * as GitHubSourceControlProvider from "./GitHubSourceControlProvider.ts";
import * as GitLabSourceControlProvider from "./GitLabSourceControlProvider.ts";
import * as SourceControlProvider from "./SourceControlProvider.ts";
import * as SourceControlProviderDiscovery from "./SourceControlProviderDiscovery.ts";
import { ServerConfig } from "../config.ts";
import {
  captureGitConfigFingerprint,
  gitConfigFingerprintStillHolds,
  type GitConfigFingerprint,
} from "../vcs/gitConfigFingerprint.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";

const PROVIDER_DETECTION_CACHE_CAPACITY = 2_048;
const PROVIDER_DETECTION_CACHE_TTL = Duration.seconds(5);
const PROVIDER_DETECTION_RECHECK_TTL = Duration.minutes(10);

interface CachedProviderContextEntry {
  readonly context: SourceControlProvider.SourceControlProviderContext | null;
  readonly gitRootPath: string | null;
  readonly configFingerprint: GitConfigFingerprint | null;
  verifiedAtMs: number;
}

export interface SourceControlProviderRegistration {
  readonly kind: SourceControlProviderKind;
  readonly provider: SourceControlProvider.SourceControlProviderShape;
  readonly discovery: SourceControlProviderDiscovery.SourceControlProviderDiscoverySpec;
}

export interface SourceControlProviderHandle {
  readonly provider: SourceControlProvider.SourceControlProviderShape;
  readonly context: SourceControlProvider.SourceControlProviderContext | null;
}

export interface SourceControlProviderRegistryOptions {
  readonly commandAvailable?: SourceControlProviderDiscovery.CommandAvailability;
}

export interface SourceControlProviderRegistryShape {
  readonly get: (
    kind: SourceControlProviderKind,
  ) => Effect.Effect<SourceControlProvider.SourceControlProviderShape, SourceControlProviderError>;
  readonly resolveHandle: (input: {
    readonly cwd: string;
  }) => Effect.Effect<SourceControlProviderHandle, SourceControlProviderError>;
  readonly resolve: (input: {
    readonly cwd: string;
  }) => Effect.Effect<SourceControlProvider.SourceControlProviderShape, SourceControlProviderError>;
  readonly refineContext?: (input: {
    readonly cwd: string;
    readonly context: SourceControlProvider.SourceControlProviderContext;
  }) => Effect.Effect<SourceControlProvider.SourceControlProviderContext>;
  readonly invalidateCache?: Effect.Effect<void>;
  readonly discover: Effect.Effect<ReadonlyArray<SourceControlProviderDiscoveryItem>>;
}

export class SourceControlProviderRegistry extends Context.Service<
  SourceControlProviderRegistry,
  SourceControlProviderRegistryShape
>()("threadlines/source-control/SourceControlProviderRegistry") {}

function unsupportedProvider(
  kind: SourceControlProviderKind,
): SourceControlProvider.SourceControlProviderShape {
  const unsupported = (operation: string) =>
    Effect.fail(
      new SourceControlProviderError({
        provider: kind,
        operation,
        detail: `No ${kind} source control provider is registered.`,
      }),
    );

  return SourceControlProvider.SourceControlProvider.of({
    kind,
    listChangeRequests: () => unsupported("listChangeRequests"),
    listRecentMergedChangeRequests: () => unsupported("listRecentMergedChangeRequests"),
    getChangeRequest: () => unsupported("getChangeRequest"),
    createChangeRequest: () => unsupported("createChangeRequest"),
    getRepositoryCloneUrls: () => unsupported("getRepositoryCloneUrls"),
    listRepositories: () => unsupported("listRepositories"),
    createRepository: () => unsupported("createRepository"),
    getDefaultBranch: () => unsupported("getDefaultBranch"),
    checkoutChangeRequest: () => unsupported("checkoutChangeRequest"),
  });
}

function providerDetectionError(operation: string, cwd: string, cause: unknown) {
  return new SourceControlProviderError({
    provider: "unknown",
    operation,
    detail: `Failed to detect source control provider for ${cwd}.`,
    cause,
  });
}

function selectProviderContext(
  remotes: ReadonlyArray<{
    readonly name: string;
    readonly url: string;
  }>,
): SourceControlProvider.SourceControlProviderContext | null {
  const candidates = remotes
    .map((remote) => {
      const provider = detectSourceControlProviderFromRemoteUrl(remote.url);
      return provider
        ? {
            provider,
            remoteName: remote.name,
            remoteUrl: remote.url,
          }
        : null;
    })
    .filter((value): value is SourceControlProvider.SourceControlProviderContext => value !== null);

  return (
    candidates.find((candidate) => candidate.remoteName === "origin") ??
    candidates.find((candidate) => candidate.provider.kind !== "unknown") ??
    candidates[0] ??
    null
  );
}

function bindProviderContext(
  provider: SourceControlProvider.SourceControlProviderShape,
  context: SourceControlProvider.SourceControlProviderContext | null,
): SourceControlProvider.SourceControlProviderShape {
  if (context === null) {
    return provider;
  }

  return SourceControlProvider.SourceControlProvider.of({
    kind: provider.kind,
    listChangeRequests: (input) =>
      provider.listChangeRequests({
        ...input,
        context: input.context ?? context,
      }),
    listRecentMergedChangeRequests: (input) =>
      provider.listRecentMergedChangeRequests({
        ...input,
        context: input.context ?? context,
      }),
    getChangeRequest: (input) =>
      provider.getChangeRequest({
        ...input,
        context: input.context ?? context,
      }),
    createChangeRequest: (input) =>
      provider.createChangeRequest({
        ...input,
        context: input.context ?? context,
      }),
    getRepositoryCloneUrls: (input) =>
      provider.getRepositoryCloneUrls({
        ...input,
        context: input.context ?? context,
      }),
    listRepositories: (input) => provider.listRepositories(input),
    createRepository: (input) => provider.createRepository(input),
    getDefaultBranch: (input) =>
      provider.getDefaultBranch({
        ...input,
        context: input.context ?? context,
      }),
    checkoutChangeRequest: (input) =>
      provider.checkoutChangeRequest({
        ...input,
        context: input.context ?? context,
      }),
  });
}

export const makeWithProviders = Effect.fn("makeSourceControlProviderRegistryWithProviders")(
  function* (
    registrations: ReadonlyArray<SourceControlProviderRegistration>,
    options?: SourceControlProviderRegistryOptions,
  ) {
    const config = yield* ServerConfig;
    const process = yield* VcsProcess.VcsProcess;
    const vcsRegistry = yield* VcsDriverRegistry.VcsDriverRegistry;
    const providers = new Map<
      SourceControlProviderKind,
      SourceControlProvider.SourceControlProviderShape
    >(registrations.map((registration) => [registration.kind, registration.provider]));
    const discoverySpecs = registrations.map((registration) => registration.discovery);

    const get: SourceControlProviderRegistryShape["get"] = (kind) =>
      Effect.succeed(providers.get(kind) ?? unsupportedProvider(kind));

    const detectProviderContext = Effect.fn("SourceControlProviderRegistry.detectProviderContext")(
      function* (cwd: string) {
        const handle = yield* vcsRegistry
          .resolve({ cwd })
          .pipe(Effect.mapError((error) => providerDetectionError("detectProvider", cwd, error)));
        // Capture before reading remotes and running auth discovery so a remote
        // change during slow probes can never be tagged with the replacement's
        // fingerprint.
        const initialFingerprint =
          handle.kind === "git"
            ? yield* captureGitConfigFingerprint(handle.repository.rootPath)
            : null;
        const remotes = yield* handle.driver
          .listRemotes(cwd)
          .pipe(Effect.mapError((error) => providerDetectionError("detectProvider", cwd, error)));
        const context = selectProviderContext(remotes.remotes);

        const refined = yield* SourceControlProviderDiscovery.refineUnknownRemoteProvider({
          specs: discoverySpecs,
          process,
          cwd,
          context,
        });
        // Only extend past the 5s fast-hit window when a concrete non-unknown
        // provider was resolved on a Git repo and the pre-read fingerprint still
        // holds after remote/auth discovery completed.
        const configFingerprint =
          initialFingerprint !== null &&
          refined !== null &&
          refined.provider.kind !== "unknown" &&
          (yield* gitConfigFingerprintStillHolds(initialFingerprint))
            ? initialFingerprint
            : null;
        const verifiedAtMs = yield* Clock.currentTimeMillis;
        return {
          context: refined,
          gitRootPath: configFingerprint !== null ? handle.repository.rootPath : null,
          configFingerprint,
          verifiedAtMs,
        } satisfies CachedProviderContextEntry;
      },
    );

    const providerContextCache = yield* Cache.makeWith<
      string,
      CachedProviderContextEntry,
      SourceControlProviderError
    >(detectProviderContext, {
      capacity: PROVIDER_DETECTION_CACHE_CAPACITY,
      timeToLive: (exit) =>
        Exit.isSuccess(exit)
          ? exit.value.configFingerprint !== null
            ? PROVIDER_DETECTION_RECHECK_TTL
            : PROVIDER_DETECTION_CACHE_TTL
          : Duration.zero,
    });

    const providerEntryStillHolds = (cwd: string, entry: CachedProviderContextEntry) =>
      Effect.gen(function* () {
        if (entry.configFingerprint === null || entry.gitRootPath === null) {
          return false;
        }
        const handle = yield* vcsRegistry.resolve({ cwd }).pipe(Effect.orElseSucceed(() => null));
        if (
          handle === null ||
          handle.kind !== "git" ||
          handle.repository.rootPath !== entry.gitRootPath
        ) {
          return false;
        }
        return yield* gitConfigFingerprintStillHolds(entry.configFingerprint);
      });

    const resolveHandle: SourceControlProviderRegistryShape["resolveHandle"] = (input) =>
      Effect.gen(function* () {
        let entry = yield* Cache.get(providerContextCache, input.cwd);
        if (entry.configFingerprint !== null) {
          const nowMs = yield* Clock.currentTimeMillis;
          if (nowMs - entry.verifiedAtMs >= Duration.toMillis(PROVIDER_DETECTION_CACHE_TTL)) {
            if (yield* providerEntryStillHolds(input.cwd, entry)) {
              entry.verifiedAtMs = nowMs;
            } else {
              yield* Cache.invalidateWhen(
                providerContextCache,
                input.cwd,
                (current) => current === entry,
              );
              entry = yield* Cache.get(providerContextCache, input.cwd);
            }
          }
        }
        const context = entry.context;
        const kind = context?.provider.kind ?? "unknown";
        const provider = providers.get(kind) ?? unsupportedProvider(kind);
        return {
          provider: bindProviderContext(provider, context),
          context,
        } satisfies SourceControlProviderHandle;
      });

    const commandAvailabilityOptions =
      options?.commandAvailable === undefined ? {} : { commandAvailable: options.commandAvailable };

    const refineContext: NonNullable<SourceControlProviderRegistryShape["refineContext"]> = (
      input,
    ) =>
      SourceControlProviderDiscovery.refineUnknownRemoteProvider({
        specs: discoverySpecs,
        process,
        cwd: input.cwd,
        context: input.context,
      }).pipe(Effect.map((refined) => refined ?? input.context));

    return SourceControlProviderRegistry.of({
      get,
      resolveHandle,
      resolve: (input) => resolveHandle(input).pipe(Effect.map((handle) => handle.provider)),
      refineContext,
      invalidateCache: Cache.invalidateAll(providerContextCache),
      discover: Effect.all(
        discoverySpecs.map((spec) =>
          SourceControlProviderDiscovery.probeSourceControlProvider({
            spec,
            process,
            cwd: config.cwd,
            ...commandAvailabilityOptions,
          }),
        ),
        { concurrency: "unbounded" },
      ),
    });
  },
);

export const make = Effect.fn("makeSourceControlProviderRegistry")(function* (
  options?: SourceControlProviderRegistryOptions,
) {
  const github = yield* GitHubSourceControlProvider.make();
  const gitlab = yield* GitLabSourceControlProvider.make();
  const bitbucket = yield* BitbucketSourceControlProvider.make();
  const bitbucketDiscovery = yield* BitbucketSourceControlProvider.makeDiscovery();
  const gitea = yield* GiteaSourceControlProvider.make();
  const giteaDiscovery = yield* GiteaSourceControlProvider.makeDiscovery();
  const azureDevOps = yield* AzureDevOpsSourceControlProvider.make();
  const azureDevOpsDiscovery = yield* AzureDevOpsSourceControlProvider.makeDiscovery();
  return yield* makeWithProviders(
    [
      {
        kind: "github",
        provider: github,
        discovery: GitHubSourceControlProvider.discovery,
      },
      {
        kind: "gitlab",
        provider: gitlab,
        discovery: GitLabSourceControlProvider.discovery,
      },
      {
        kind: "azure-devops",
        provider: azureDevOps,
        discovery: azureDevOpsDiscovery,
      },
      {
        kind: "bitbucket",
        provider: bitbucket,
        discovery: bitbucketDiscovery,
      },
      {
        kind: "gitea",
        provider: gitea,
        discovery: giteaDiscovery,
      },
    ],
    options,
  );
});

export const layer = Layer.effect(SourceControlProviderRegistry, make());
