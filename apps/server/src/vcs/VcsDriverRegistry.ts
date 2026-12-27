import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import type { VcsDriverKind, VcsError, VcsRepositoryIdentity } from "@threadlines/contracts";
import { VcsUnsupportedOperationError } from "@threadlines/contracts";
import {
  areFilesystemPathsEqual,
  normalizeFilesystemPathForComparison,
} from "@threadlines/shared/path";
import { ServerSettingsService } from "../serverSettings.ts";
import { checkoutPresence } from "./CheckoutPresence.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import * as JjVcsDriver from "./JjVcsDriver.ts";
import { findNearestVcsMarker } from "./jjLayout.ts";
import * as VcsProjectConfig from "./VcsProjectConfig.ts";
import * as VcsDriver from "./VcsDriver.ts";

const DETECTION_CACHE_CAPACITY = 2_048;
const DETECTION_CACHE_TTL = Duration.seconds(2);
const POSITIVE_DETECTION_RECHECK_TTL = Duration.minutes(5);
const RACY_DIR_MTIME_WINDOW_MS = 2_000;

interface AncestorMarkerCheck {
  readonly path: string;
  readonly stableMtimeMs: number | null;
}

interface VcsDetectionCheck {
  readonly requestedKind: VcsDriverKind | "auto";
  readonly configKind: VcsDriverKind | "auto";
  readonly realCwd: string;
  readonly realRootPath: string;
  readonly withoutMarker: ReadonlyArray<AncestorMarkerCheck>;
  readonly expectGitMarker: boolean;
  readonly expectJjMarker: boolean;
}

interface CachedDetectionEntry {
  readonly handle: VcsDriverHandle | null;
  readonly check: VcsDetectionCheck | null;
  /** What the folder held when no repository was found there. */
  readonly markers: string;
  verifiedAtMs: number;
}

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

/** Whether a program could not be started because it isn't on this computer. */
export function isMissingExecutableCause(cause: unknown, depth = 0): boolean {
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
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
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

  const hasEntry = (directory: string, name: ".git" | ".jj" | "HEAD") =>
    fileSystem.exists(path.join(directory, name)).pipe(Effect.orElseSucceed(() => null));

  const readMarkers = (directory: string) =>
    Effect.all([hasEntry(directory, ".git"), hasEntry(directory, ".jj")], {
      concurrency: "unbounded",
    }).pipe(Effect.map((found) => found.join()));

  /** Matches `findNearestVcsMarkerSync`: `.jj` must be a directory with `.jj/repo` file or directory. */
  const hasValidJjMarker = (directory: string): Effect.Effect<boolean | null> =>
    Effect.gen(function* () {
      const dotJj = path.join(directory, ".jj");
      const dotJjStat = yield* fileSystem.stat(dotJj).pipe(
        Effect.map((info) => ({ ok: true as const, type: info.type })),
        Effect.catch((error) =>
          Effect.succeed(
            error.reason._tag === "NotFound"
              ? { ok: true as const, type: null }
              : { ok: false as const, type: null },
          ),
        ),
      );
      if (!dotJjStat.ok) return null;
      if (dotJjStat.type !== "Directory") return false;
      const jjRepoStat = yield* fileSystem.stat(path.join(dotJj, "repo")).pipe(
        Effect.map((info) => ({ ok: true as const, type: info.type })),
        Effect.catch((error) =>
          Effect.succeed(
            error.reason._tag === "NotFound"
              ? { ok: true as const, type: null }
              : { ok: false as const, type: null },
          ),
        ),
      );
      if (!jjRepoStat.ok) return null;
      return jjRepoStat.type === "Directory" || jjRepoStat.type === "File";
    });

  const readDirMtimeMs = (directory: string) =>
    fileSystem.stat(directory).pipe(
      Effect.map((info) => (info.mtime._tag === "Some" ? info.mtime.value.getTime() : null)),
      Effect.orElseSucceed(() => null),
    );

  const directoryHasNoMarker = (directory: string) =>
    Effect.all(
      [
        hasEntry(directory, ".git").pipe(Effect.map((exists) => exists === false)),
        hasEntry(directory, ".jj").pipe(Effect.map((exists) => exists === false)),
        hasEntry(directory, "HEAD").pipe(Effect.map((exists) => exists === false)),
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.map((results) => results.every(Boolean)));

  const recordDetectionCheck = Effect.fn("VcsDriverRegistry.recordDetectionCheck")(
    function* (input: {
      readonly cwd: string;
      readonly requestedKind: VcsDriverKind | "auto";
      readonly configKind: VcsDriverKind | "auto";
      readonly handle: VcsDriverHandle;
      readonly colocatedGitFallback: boolean;
    }) {
      // Keep the short TTL when a colocated `.jj` + `.git` repo fell back to Git
      // because `jj` was missing, so installing `jj` or configuring `jjBinaryPath`
      // takes effect promptly.
      if (input.colocatedGitFallback) {
        return null;
      }
      const [realCwd, realRootPath] = yield* Effect.all(
        [
          fileSystem.realPath(input.cwd).pipe(Effect.orElseSucceed(() => null)),
          fileSystem
            .realPath(input.handle.repository.rootPath.replaceAll("/", path.sep))
            .pipe(Effect.orElseSucceed(() => null)),
        ],
        { concurrency: "unbounded" },
      );
      if (realCwd === null || realRootPath === null) {
        return null;
      }
      const withoutMarkerDirs: string[] = [];
      let directory = realCwd;
      while (!areFilesystemPathsEqual(directory, realRootPath)) {
        withoutMarkerDirs.push(directory);
        const parent = path.dirname(directory);
        if (parent === directory) {
          return null;
        }
        directory = parent;
      }
      const recordedAtMs = Date.now();
      const expectGitMarker = input.handle.kind === "git";
      const expectJjMarker = input.handle.kind === "jj";
      const [ancestorStates, rootHasGit, rootHasJj] = yield* Effect.all(
        [
          Effect.forEach(
            withoutMarkerDirs,
            (dir) =>
              Effect.all([directoryHasNoMarker(dir), readDirMtimeMs(dir)], {
                concurrency: "unbounded",
              }).pipe(
                Effect.map(([clean, mtimeMs]) => ({
                  clean,
                  entry: {
                    path: dir,
                    stableMtimeMs:
                      mtimeMs !== null && recordedAtMs - mtimeMs > RACY_DIR_MTIME_WINDOW_MS
                        ? mtimeMs
                        : null,
                  } satisfies AncestorMarkerCheck,
                })),
              ),
            { concurrency: "unbounded" },
          ),
          hasEntry(realRootPath, ".git"),
          hasValidJjMarker(realRootPath),
        ],
        { concurrency: "unbounded" },
      );
      if (!ancestorStates.every((state) => state.clean)) {
        return null;
      }
      if (expectGitMarker && (rootHasGit !== true || rootHasJj !== false)) {
        return null;
      }
      if (expectJjMarker && rootHasJj !== true) {
        return null;
      }
      return {
        requestedKind: input.requestedKind,
        configKind: input.configKind,
        realCwd,
        realRootPath,
        withoutMarker: ancestorStates.map((state) => state.entry),
        expectGitMarker,
        expectJjMarker,
      } satisfies VcsDetectionCheck;
    },
  );

  const detectionCheckStillHolds = Effect.fn("VcsDriverRegistry.detectionCheckStillHolds")(
    function* (cwd: string, check: VcsDetectionCheck) {
      const checks: Array<Effect.Effect<boolean>> = [
        fileSystem.realPath(cwd).pipe(
          Effect.orElseSucceed(() => null),
          Effect.map((realCwd) => realCwd === check.realCwd),
        ),
      ];
      for (const entry of check.withoutMarker) {
        if (entry.stableMtimeMs !== null) {
          checks.push(
            readDirMtimeMs(entry.path).pipe(
              Effect.flatMap((mtimeMs) =>
                mtimeMs !== null && mtimeMs === entry.stableMtimeMs
                  ? Effect.succeed(true)
                  : directoryHasNoMarker(entry.path),
              ),
            ),
          );
        } else {
          checks.push(directoryHasNoMarker(entry.path));
        }
      }
      if (check.expectGitMarker) {
        checks.push(
          hasEntry(check.realRootPath, ".git").pipe(Effect.map((exists) => exists === true)),
          hasValidJjMarker(check.realRootPath).pipe(Effect.map((valid) => valid === false)),
        );
      } else if (check.expectJjMarker) {
        checks.push(
          hasValidJjMarker(check.realRootPath).pipe(Effect.map((valid) => valid === true)),
        );
      }
      if (check.requestedKind === "auto" && hasMultipleDrivers) {
        checks.push(
          projectConfig.resolveKind({ cwd, requestedKind: "auto" }).pipe(
            Effect.map((kind) => kind === check.configKind),
            Effect.orElseSucceed(() => false),
          ),
        );
      }
      const results = yield* Effect.all(checks, { concurrency: "unbounded" });
      return results.every(Boolean);
    },
  );

  const detectResolvedKind = Effect.fn("VcsDriverRegistry.detectResolvedKind")(function* (input: {
    readonly cwd: string;
    readonly requestedKind: VcsDriverKind | "auto";
  }) {
    const markers = yield* readMarkers(input.cwd);
    // Short-circuit confirmed-missing directories before walking parent
    // configs or spawning `git rev-parse` / `jj`, preserving negative TTL so
    // recreated directories are picked up promptly.
    if (
      (yield* checkoutPresence(input.cwd).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
      )) === "missing"
    ) {
      return {
        handle: null,
        check: null,
        markers,
        verifiedAtMs: yield* Clock.currentTimeMillis,
      } satisfies CachedDetectionEntry;
    }

    // Resolve project-level vcs.json inside the cached lookup so repeated
    // detect/resolve calls on the same cwd avoid walking parent directories on
    // NTFS on every VCS operation.
    const configKind =
      input.requestedKind !== "auto"
        ? input.requestedKind
        : hasMultipleDrivers
          ? yield* projectConfig.resolveKind(input)
          : "git";

    let handle: VcsDriverHandle | null;
    let colocatedGitFallback = false;

    if (configKind !== "auto" && configKind !== "unknown") {
      const driver = yield* get(configKind);
      handle = yield* detectWithDriver(configKind, driver, input.cwd);
    } else {
      // Fast filesystem marker walk avoids spawning `jj` on pure Git repos while
      // routing pure `.jj` repos, secondary `jj` workspaces, and colocated
      // `.jj` + `.git` repos to Jujutsu. When a colocated repo runs on a machine
      // without `jj` on PATH (and no custom `jjBinaryPath` is configured), fall
      // back to Git on ENOENT so the repository remains usable.
      const marker = yield* findNearestVcsMarker(input.cwd);
      if (marker !== null && marker.hasJj) {
        if (!marker.hasGit) {
          handle = yield* detectWithDriver("jj", jj, input.cwd);
        } else {
          handle = yield* detectWithDriver("jj", jj, input.cwd).pipe(
            Effect.catchTag("VcsProcessSpawnError", (spawnError) =>
              Effect.gen(function* () {
                const customJjConfigured = yield* hasCustomJjBinaryPath;
                if (!customJjConfigured && isMissingExecutableCause(spawnError.cause)) {
                  colocatedGitFallback = true;
                  return yield* detectWithDriver("git", git, input.cwd);
                }
                return yield* Effect.fail(spawnError);
              }),
            ),
          );
        }
      } else {
        handle = yield* detectWithDriver("git", git, input.cwd);
      }
    }

    const check =
      handle === null
        ? null
        : yield* recordDetectionCheck({
            cwd: input.cwd,
            requestedKind: input.requestedKind,
            configKind,
            handle,
            colocatedGitFallback,
          });
    const verifiedAtMs = yield* Clock.currentTimeMillis;
    return {
      handle,
      check,
      markers,
      verifiedAtMs,
    } satisfies CachedDetectionEntry;
  });

  const detectionCache = yield* Cache.makeWith<string, CachedDetectionEntry, VcsError>(
    (key) => detectResolvedKind(parseDetectionCacheKey(key)),
    {
      capacity: DETECTION_CACHE_CAPACITY,
      timeToLive: (exit) =>
        Exit.isSuccess(exit)
          ? exit.value.check !== null
            ? POSITIVE_DETECTION_RECHECK_TTL
            : DETECTION_CACHE_TTL
          : Duration.zero,
    },
  );

  const detect: VcsDriverRegistryShape["detect"] = Effect.fn("VcsDriverRegistry.detect")(
    function* (input) {
      const requestedKind = input.requestedKind ?? "auto";
      const key = detectionCacheKey({ cwd: input.cwd, requestedKind });
      const remembered = yield* Cache.get(detectionCache, key);
      if (remembered.check === null) {
        // "No repository here" stops being true the moment one is made, and the
        // status read right after "Initialize Git" has to see that.
        if (remembered.handle !== null || (yield* readMarkers(input.cwd)) === remembered.markers) {
          return remembered.handle;
        }
        yield* Cache.invalidateWhen(detectionCache, key, (current) => current === remembered);
        return (yield* Cache.get(detectionCache, key)).handle;
      }
      const nowMs = yield* Clock.currentTimeMillis;
      if (nowMs - remembered.verifiedAtMs < Duration.toMillis(DETECTION_CACHE_TTL)) {
        return remembered.handle;
      }
      if (yield* detectionCheckStillHolds(input.cwd, remembered.check)) {
        remembered.verifiedAtMs = nowMs;
        return remembered.handle;
      }
      yield* Cache.invalidateWhen(detectionCache, key, (current) => current === remembered);
      return (yield* Cache.get(detectionCache, key)).handle;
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
