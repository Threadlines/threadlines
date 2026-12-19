import {
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  ServerProvider as ServerProviderSchema,
} from "@threadlines/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { writeFileStringAtomically } from "../atomicWrite.ts";

const decodeProviderStatusCache = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ServerProviderSchema),
);

const mergeProviderModels = (
  fallbackModels: ReadonlyArray<ServerProvider["models"][number]>,
  cachedModels: ReadonlyArray<ServerProvider["models"][number]>,
): ReadonlyArray<ServerProvider["models"][number]> => {
  const fallbackSlugs = new Set(fallbackModels.map((model) => model.slug));
  // The fallback names no default of its own (Codex's is just the user's
  // custom models): a cached default with the same slug as one of them stays
  // the default, or the list would come back with none until the first check.
  const cachedDefault = fallbackModels.some((model) => model.isDefault === true)
    ? undefined
    : cachedModels.find((model) => model.isDefault === true && fallbackSlugs.has(model.slug));
  return [
    ...fallbackModels.map((model) => (model.slug === cachedDefault?.slug ? cachedDefault : model)),
    ...cachedModels.filter((model) => !fallbackSlugs.has(model.slug)),
  ];
};

export const orderProviderSnapshots = (
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<ServerProvider> =>
  [...providers].toSorted(
    (left, right) =>
      (left.displayName ?? "").localeCompare(right.displayName ?? "") ||
      left.driver.localeCompare(right.driver) ||
      left.instanceId.localeCompare(right.instanceId),
  );

export const isCachedProviderCorrelated = (input: {
  readonly cachedProvider: ServerProvider;
  readonly fallbackProvider: ServerProvider;
}): boolean =>
  input.cachedProvider.instanceId === input.fallbackProvider.instanceId &&
  input.cachedProvider.driver === input.fallbackProvider.driver;

const CLAUDE_DRIVER = "claudeAgent";

/**
 * Drop session-bound live chat auth outcomes (`verified` / `unavailable`) when
 * hydrating across a restart or instance rebuild so a previous session's failed
 * live chat cannot override a fresh successful probe on the same account.
 */
export const sanitizeCachedProviderAuth = (
  auth: ServerProvider["auth"],
): ServerProvider["auth"] => {
  const chatStatus = auth.capabilities?.chat?.status;
  if (chatStatus !== "verified" && chatStatus !== "unavailable") {
    return auth;
  }
  const { chat: _chat, ...remainingCapabilities } = auth.capabilities!;
  const { capabilities: _capabilities, ...restAuth } = auth;
  return Object.keys(remainingCapabilities).length > 0
    ? { ...restAuth, capabilities: remainingCapabilities }
    : restAuth;
};

const sanitizeCachedAccountUsage = (
  usage: NonNullable<ServerProvider["accountUsage"]>,
): NonNullable<ServerProvider["accountUsage"]> => {
  // A cached snapshot from a previous run cannot prove chat ownership after a restart.
  if (!usage.matchesChatAccount) {
    return usage;
  }
  const { matchesChatAccount: _matchesChatAccount, ...sanitized } = usage;
  return sanitized;
};

export const hydrateCachedProvider = (input: {
  readonly cachedProvider: ServerProvider;
  readonly fallbackProvider: ServerProvider;
}): ServerProvider => {
  if (!isCachedProviderCorrelated(input)) {
    return input.fallbackProvider;
  }

  if (
    !input.fallbackProvider.enabled ||
    input.cachedProvider.enabled !== input.fallbackProvider.enabled
  ) {
    return input.fallbackProvider;
  }

  // ClaudeDriver seeds its own pending snapshot from this cache so expired
  // windows roll forward, chat ownership proof stays stripped, and accounts
  // sharing main history do not resurrect a token calendar.
  const accountUsage =
    input.fallbackProvider.accountUsage !== undefined
      ? input.fallbackProvider.accountUsage
      : input.fallbackProvider.driver === CLAUDE_DRIVER &&
          input.fallbackProvider.statusReason === "provider_probe_pending"
        ? undefined
        : input.cachedProvider.accountUsage
          ? sanitizeCachedAccountUsage(input.cachedProvider.accountUsage)
          : undefined;

  const {
    message: _fallbackMessage,
    accountUsage: _fallbackAccountUsage,
    ...fallbackWithoutMessage
  } = input.fallbackProvider;
  const hydratedProvider: ServerProvider = {
    ...fallbackWithoutMessage,
    models: mergeProviderModels(input.fallbackProvider.models, input.cachedProvider.models),
    installed: input.cachedProvider.installed,
    version: input.cachedProvider.version,
    status: input.cachedProvider.status,
    ...(input.cachedProvider.runnable === false ? { runnable: false } : {}),
    auth: sanitizeCachedProviderAuth(input.cachedProvider.auth),
    ...(accountUsage ? { accountUsage } : {}),
    checkedAt: input.cachedProvider.checkedAt,
    slashCommands: input.cachedProvider.slashCommands,
    skills: input.cachedProvider.skills,
  };

  return input.cachedProvider.message
    ? { ...hydratedProvider, message: input.cachedProvider.message }
    : hydratedProvider;
};

/**
 * Resolve the on-disk cache path for a provider instance snapshot.
 *
 * File naming: `<cacheDir>/<instanceId>.json`. For the default instance of
 * a built-in kind this equals the legacy `<kind>.json` path (because
 * `defaultInstanceIdForDriver(kind).toString() === kind`), so existing
 * cached snapshots remain readable without any rename step.
 *
 * Non-default instances (e.g. `codex_personal`) land in their own files and
 * never collide with other instances.
 *
 * Cache contents must still carry matching `instanceId` + `driver` identity
 * before hydration. The filename alone is not trusted as a routing key.
 */
export const resolveProviderStatusCachePath = Effect.fn("resolveProviderStatusCachePath")(
  function* (input: {
    readonly cacheDir: string;
    readonly instanceId: ProviderInstanceId;
  }): Effect.fn.Return<string, never, Path.Path> {
    const path = yield* Path.Path;
    return path.join(input.cacheDir, `${input.instanceId}.json`);
  },
);

/**
 * Legacy kind-keyed path resolver retained for callers that still think in
 * terms of `ProviderDriverKind`. Prefer `resolveProviderStatusCachePath` with an
 * `instanceId`; new code should route through the instance registry.
 *
 * @deprecated use `resolveProviderStatusCachePath` with an instance id.
 */
export const resolveLegacyProviderStatusCachePath = Effect.fn(
  "resolveLegacyProviderStatusCachePath",
)(function* (input: {
  readonly cacheDir: string;
  readonly provider: ProviderDriverKind;
}): Effect.fn.Return<string, never, Path.Path> {
  const path = yield* Path.Path;
  return path.join(input.cacheDir, `${input.provider}.json`);
});

export const readProviderStatusCache = (filePath: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      return undefined;
    }

    const raw = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return undefined;
    }

    return yield* decodeProviderStatusCache(trimmed).pipe(
      Effect.matchCauseEffect({
        onFailure: (cause) =>
          Effect.logWarning("failed to parse provider status cache, ignoring", {
            path: filePath,
            issues: Cause.pretty(cause),
          }).pipe(Effect.as(undefined)),
        onSuccess: Effect.succeed,
      }),
    );
  });

export const writeProviderStatusCache = (input: {
  readonly filePath: string;
  readonly provider: ServerProvider;
}) => {
  // Live session state never goes to disk: the sessions are gone after a restart.
  const {
    updateState: _updateState,
    sessionCommands: _sessionCommands,
    ...cacheableProvider
  } = input.provider;
  return writeFileStringAtomically({
    filePath: input.filePath,
    contents: `${JSON.stringify(cacheableProvider, null, 2)}\n`,
  });
};
