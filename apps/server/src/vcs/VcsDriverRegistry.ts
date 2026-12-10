import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import type { VcsDriverKind, VcsError, VcsRepositoryIdentity } from "@threadlines/contracts";
import { VcsUnsupportedOperationError } from "@threadlines/contracts";
import { normalizeFilesystemPathForComparison } from "@threadlines/shared/path";
import { ServerSettingsService } from "../serverSettings.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import * as JjVcsDriver from "./JjVcsDriver.ts";
import { findNearestVcsMarker } from "./jjLayout.ts";
import * as VcsProjectConfig from "./VcsProjectConfig.ts";
import * as VcsDriver from "./VcsDriver.ts";

const DETECTION_CACHE_CAPACITY = 2_048;
const DETECTION_CACHE_TTL = Duration.seconds(2);

export interface VcsDriverResolveInput {
  readonly cwd: string;
  readonly requestedKind?: VcsDriverKind | "auto";
}

export interface VcsDriverHandle {
  readonly kind: VcsDriverKind;
  readonly repository: VcsRepositoryIdentity;
  readonly driver: VcsDriver.VcsDriverShape;
}

export interface VcsDriverRegistryShape {
  readonly get: (kind: VcsDriverKind) => Effect.Effect<VcsDriver.VcsDriverShape, VcsError>;
  readonly detect: (
    input: VcsDriverResolveInput,
  ) => Effect.Effect<VcsDriverHandle | null, VcsError>;
  readonly resolve: (input: VcsDriverResolveInput) => Effect.Effect<VcsDriverHandle, VcsError>;
}

export class VcsDriverRegistry extends Context.Service<VcsDriverRegistry, VcsDriverRegistryShape>()(
  "threadlines/vcs/VcsDriverRegistry",
) {}

const unsupported = (operation: string, kind: VcsDriverKind, detail: string) =>
  new VcsUnsupportedOperationError({
    operation,
    kind,
    detail,
  });

function detectionCacheKey(input: {
  readonly cwd: string;
  readonly requestedKind: VcsDriverKind | "auto";
}): string {
  const normalizedCwd =
    process.platform === "win32" ? normalizeFilesystemPathForComparison(input.cwd) : input.cwd;
  return `${input.requestedKind}\0${normalizedCwd}`;
}

function parseDetectionCacheKey(key: string): {
  readonly cwd: string;
  readonly requestedKind: VcsDriverKind | "auto";
} {
  const separatorIndex = key.indexOf("\0");
  if (separatorIndex === -1) {
    return {
      cwd: key,
      requestedKind: "auto",
    };
  }
  return {
    requestedKind: key.slice(0, separatorIndex) as VcsDriverKind | "auto",
    cwd: key.slice(separatorIndex + 1),
  };
}

function isMissingExecutableCause(cause: unknown, depth = 0): boolean {
  if (depth > 5 || cause === null || cause === undefined) {
    return false;
  }
  if (typeof cause === "string") {
    return /\bENOENT\b/u.test(cause);
  }
  if (typeof cause !== "object") {
    return false;
  }
  const record = cause as Record<string, unknown>;
  if (record._tag === "InvalidJjBinaryPathError") {
    return false;
  }
  if (record.code === "EACCES" || record.code === "EPERM") {
    return false;
  }
  if (record.code === "ENOENT" || record._tag === "NotFound") {
    return true;
  }
  if (typeof record.message === "string" && /\bENOENT\b/u.test(record.message)) {
    return true;
  }
  if ("reason" in record && isMissingExecutableCause(record.reason, depth + 1)) {
    return true;
  }
  if ("cause" in record && isMissingExecutableCause(record.cause, depth + 1)) {
    return true;
  }
  return false;
}

export const make = Effect.fn("makeVcsDriverRegistry")(function* () {
  const projectConfig = yield* VcsProjectConfig.VcsProjectConfig;
  const serverSettings = yield* Effect.serviceOption(ServerSettingsService);
  const git = yield* GitVcsDriver.makeVcsDriverShape();
  const jj = yield* JjVcsDriver.makeVcsDriverShape();
  const hasCustomJjBinaryPath: Effect.Effect<boolean> = Option.match(serverSettings, {
    onNone: () => Effect.succeed(false),
    onSome: (service) =>
      service.readStored.pipe(
        Effect.map((settings) => {
          const trimmed = settings.jjBinaryPath.trim();
          return trimmed.length > 0 && trimmed !== "jj";
        }),
        // Fail closed on settings read failure so a broken settings store never
        // silently downgrades a configured Jujutsu path to Git.
        Effect.catch(() => Effect.succeed(true)),
      ),
  });
  const drivers: Partial<Record<VcsDriverKind, VcsDriver.VcsDriverShape>> = {
    git,
    jj,
  };
  const hasMultipleDrivers = Object.keys(drivers).length > 1;

  const get: VcsDriverRegistryShape["get"] = (kind) => {
    const driver = drivers[kind];
    if (!driver) {
      return Effect.fail(
        unsupported("VcsDriverRegistry.get", kind, `No ${kind} VCS driver is registered.`),
      );
    }
    return Effect.succeed(driver);
  };

  const detectWithDriver = Effect.fn("VcsDriverRegistry.detectWithDriver")(function* (
    kind: VcsDriverKind,
    driver: VcsDriver.VcsDriverShape,
    cwd: string,
  ) {
    const repository = yield* driver.detectRepository(cwd);
    if (!repository) {
      return null;
    }
    return {
      kind,
      repository,
      driver,
    } satisfies VcsDriverHandle;
  });

  const detectResolvedKind = Effect.fn("VcsDriverRegistry.detectResolvedKind")(function* (input: {
    readonly cwd: string;
    readonly requestedKind: VcsDriverKind | "auto";
  }) {
    // Resolve project-level vcs.json inside the cached lookup so repeated
    // detect/resolve calls on the same cwd avoid walking parent directories on
    // NTFS on every VCS operation.
    const requestedKind =
      input.requestedKind !== "auto"
        ? input.requestedKind
        : hasMultipleDrivers
          ? yield* projectConfig.resolveKind(input)
          : "git";

    if (requestedKind !== "auto" && requestedKind !== "unknown") {
      const driver = yield* get(requestedKind);
      return yield* detectWithDriver(requestedKind, driver, input.cwd);
    }

    // Fast filesystem marker walk avoids spawning `jj` on pure Git repos while
    // routing pure `.jj` repos, secondary `jj` workspaces, and colocated
    // `.jj` + `.git` repos to Jujutsu. When a colocated repo runs on a machine
    // without `jj` on PATH (and no custom `jjBinaryPath` is configured), fall
    // back to Git on ENOENT so the repository remains usable.
    const marker = yield* findNearestVcsMarker(input.cwd);
    if (marker !== null && marker.hasJj) {
      if (!marker.hasGit) {
        return yield* detectWithDriver("jj", jj, input.cwd);
      }
      return yield* detectWithDriver("jj", jj, input.cwd).pipe(
        Effect.catchTag("VcsProcessSpawnError", (spawnError) =>
          Effect.gen(function* () {
            const customJjConfigured = yield* hasCustomJjBinaryPath;
            if (!customJjConfigured && isMissingExecutableCause(spawnError.cause)) {
              return yield* detectWithDriver("git", git, input.cwd);
            }
            return yield* Effect.fail(spawnError);
          }),
        ),
      );
    }

    return yield* detectWithDriver("git", git, input.cwd);
  });

  const detectionCache = yield* Cache.makeWith<string, VcsDriverHandle | null, VcsError>(
    (key) => detectResolvedKind(parseDetectionCacheKey(key)),
    {
      capacity: DETECTION_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? DETECTION_CACHE_TTL : Duration.zero),
    },
  );

  const detect: VcsDriverRegistryShape["detect"] = Effect.fn("VcsDriverRegistry.detect")(
    function* (input) {
      const requestedKind = input.requestedKind ?? "auto";
      return yield* Cache.get(detectionCache, detectionCacheKey({ cwd: input.cwd, requestedKind }));
    },
  );

  const resolve: VcsDriverRegistryShape["resolve"] = Effect.fn("VcsDriverRegistry.resolve")(
    function* (input) {
      const detected = yield* detect(input);
      if (detected) {
        return detected;
      }

      const requestedKind = input.requestedKind ?? "auto";
      return yield* unsupported(
        "VcsDriverRegistry.resolve",
        requestedKind === "auto" ? "unknown" : requestedKind,
        requestedKind === "auto"
          ? `No supported VCS repository was detected at ${input.cwd}.`
          : `No ${requestedKind} repository was detected at ${input.cwd}.`,
      );
    },
  );

  return VcsDriverRegistry.of({
    get,
    detect,
    resolve,
  });
});

export const layer = Layer.effect(VcsDriverRegistry, make()).pipe(
  Layer.provide(VcsProjectConfig.layer),
);
