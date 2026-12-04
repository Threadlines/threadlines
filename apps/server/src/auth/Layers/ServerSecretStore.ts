import * as Crypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as PlatformError from "effect/PlatformError";

import { ServerConfig } from "../../config.ts";
import { restrictWindowsFolderToCurrentUser } from "../../secrets/ownerOnlyFolder.ts";
import {
  SecretStoreError,
  ServerSecretStore,
  type ServerSecretStoreShape,
} from "../Services/ServerSecretStore.ts";

/** Temp copies younger than this may belong to a write still in progress. */
const LEFTOVER_TEMP_MIN_AGE_MS = 60_000;
/** How often, and how far apart, a racing creator re-reads a secret still filling. */
const CONCURRENT_READ_ATTEMPTS = 40;
const CONCURRENT_READ_RETRY_MS = 50;

/** For tests: the platform the store runs on, and the Windows ACL step. */
export interface ServerSecretStoreOptions {
  readonly platform?: NodeJS.Platform;
  readonly restrictFolder?: (folder: string) => Promise<boolean>;
}

export const makeServerSecretStoreWith = (options: ServerSecretStoreOptions = {}) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const serverConfig = yield* ServerConfig;

    yield* fileSystem.makeDirectory(serverConfig.secretsDir, { recursive: true });
    yield* fileSystem.chmod(serverConfig.secretsDir, 0o700).pipe(
      Effect.mapError(
        (cause) =>
          new SecretStoreError({
            message: `Failed to secure secrets directory ${serverConfig.secretsDir}.`,
            cause,
          }),
      ),
    );
    // Windows ignores chmod: an ACL keeps the folder, and the keys made in it,
    // to this user. A state folder outside the user profile can otherwise
    // inherit read access for every account. Without it the store still runs,
    // as it did before the ACL, and says why.
    if ((options.platform ?? process.platform) === "win32") {
      const restricted = yield* Effect.promise(() =>
        (options.restrictFolder ?? restrictWindowsFolderToCurrentUser)(serverConfig.secretsDir),
      );
      if (!restricted) {
        yield* Effect.logWarning("couldn't limit the secrets folder to this Windows user", {
          secretsDir: serverConfig.secretsDir,
        });
      }
    }

    // A crash between a write and its rename or link leaves a plain copy behind
    // under a temp name that `list` never shows: remove those. Only ones older
    // than a minute go, so a second server starting beside one still writing
    // doesn't delete the copy it is about to put in place; a second pass a
    // minute after start takes the ones that were too young the first time.
    const sweepLeftoverTemps = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const entries = yield* fileSystem.readDirectory(serverConfig.secretsDir);
      yield* Effect.forEach(
        entries.filter((entry) => entry.endsWith(".tmp")),
        (entry) => {
          const entryPath = path.join(serverConfig.secretsDir, entry);
          return fileSystem.stat(entryPath).pipe(
            Effect.flatMap((info) => {
              const modified = Option.getOrUndefined(info.mtime)?.getTime();
              return modified !== undefined && now - modified < LEFTOVER_TEMP_MIN_AGE_MS
                ? Effect.void
                : fileSystem.remove(entryPath);
            }),
            // One copy gone meanwhile (its writer finished) doesn't stop the rest.
            Effect.catch((cause) =>
              cause.reason._tag === "NotFound"
                ? Effect.void
                : Effect.logWarning("couldn't remove a leftover secret temp file", {
                    entry,
                    cause,
                  }),
            ),
          );
        },
        { discard: true },
      );
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("couldn't remove leftover secret temp files", { cause }),
      ),
    );
    yield* sweepLeftoverTemps;
    yield* Effect.forkScoped(
      Effect.sleep(LEFTOVER_TEMP_MIN_AGE_MS + 1_000).pipe(Effect.andThen(sweepLeftoverTemps)),
    );

    const resolveSecretPath = (name: string) => path.join(serverConfig.secretsDir, `${name}.bin`);

    const isPlatformError = (u: unknown): u is PlatformError.PlatformError =>
      Predicate.isTagged(u, "PlatformError");

    const get: ServerSecretStoreShape["get"] = (name) =>
      fileSystem.readFile(resolveSecretPath(name)).pipe(
        Effect.map((bytes) => Uint8Array.from(bytes)),
        Effect.catch((cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed(null)
            : Effect.fail(
                new SecretStoreError({
                  message: `Failed to read secret ${name}.`,
                  cause,
                }),
              ),
        ),
      );

    const set: ServerSecretStoreShape["set"] = (name, value) => {
      const secretPath = resolveSecretPath(name);
      const tempPath = `${secretPath}.${Crypto.randomUUID()}.tmp`;
      return Effect.gen(function* () {
        // Private from the moment it exists, not narrowed after the write.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const file = yield* fileSystem.open(tempPath, { flag: "wx", mode: 0o600 });
            yield* file.writeAll(value);
            yield* file.sync;
          }),
        );
        yield* fileSystem.chmod(tempPath, 0o600);
        yield* fileSystem.rename(tempPath, secretPath);
        yield* fileSystem.chmod(secretPath, 0o600);
      }).pipe(
        Effect.catch((cause) =>
          fileSystem.remove(tempPath).pipe(
            Effect.ignore,
            Effect.flatMap(() =>
              Effect.fail(
                new SecretStoreError({
                  message: `Failed to persist secret ${name}.`,
                  cause,
                }),
              ),
            ),
          ),
        ),
      );
    };

    /**
     * Writes a secret only if none exists yet. The bytes go to a temp copy
     * first, which is then hard-linked under the real name: the link fails with
     * AlreadyExists when another writer got there first, and a reader never sees
     * the real name before its bytes are in it. Opening the real name with `wx`
     * and writing after would let a racing creator read an empty secret.
     */
    const create: ServerSecretStoreShape["set"] = (name, value) => {
      const secretPath = resolveSecretPath(name);
      const tempPath = `${secretPath}.${Crypto.randomUUID()}.tmp`;
      const writePrivate = (target: string) =>
        Effect.gen(function* () {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const file = yield* fileSystem.open(target, { flag: "wx", mode: 0o600 });
              yield* file.writeAll(value);
              yield* file.sync;
            }),
          );
          yield* fileSystem.chmod(target, 0o600);
        });
      return Effect.gen(function* () {
        yield* writePrivate(tempPath);
        yield* fileSystem.link(tempPath, secretPath).pipe(
          // A volume without hard links (exFAT, some network shares) can't
          // publish this way: write the real name directly, as before.
          Effect.catch((cause) =>
            cause.reason._tag === "AlreadyExists"
              ? Effect.fail(cause)
              : fileSystem
                  .remove(tempPath)
                  .pipe(Effect.ignore, Effect.andThen(writePrivate(secretPath))),
          ),
        );
      }).pipe(
        Effect.ensuring(
          fileSystem
            .remove(tempPath)
            .pipe(
              Effect.catch((cause) =>
                cause.reason._tag === "NotFound"
                  ? Effect.void
                  : Effect.logWarning("couldn't remove a secret's temp copy", { name, cause }),
              ),
            ),
        ),
        Effect.mapError(
          (cause) =>
            new SecretStoreError({
              message: `Failed to persist secret ${name}.`,
              cause,
            }),
        ),
      );
    };

    /**
     * The secret another creator just wrote. A linked secret is whole as soon
     * as its name exists; one written directly (a volume without hard links)
     * can still be filling, so a short one is read again until it holds all its
     * bytes, and never handed out partial.
     */
    const readConcurrentlyCreated = (name: string, bytes: number) =>
      Effect.gen(function* () {
        for (let attempt = 0; attempt < CONCURRENT_READ_ATTEMPTS; attempt += 1) {
          const created = yield* get(name);
          if (created !== null && created.length === bytes) return created;
          yield* Effect.sleep(CONCURRENT_READ_RETRY_MS);
        }
        return yield* new SecretStoreError({
          message: `Failed to read secret ${name} after concurrent creation.`,
        });
      });

    const getOrCreateRandom: ServerSecretStoreShape["getOrCreateRandom"] = (name, bytes) =>
      get(name).pipe(
        Effect.flatMap((existing) => {
          if (existing) {
            return Effect.succeed(existing);
          }

          const generated = Crypto.randomBytes(bytes);
          return create(name, generated).pipe(
            Effect.as(Uint8Array.from(generated)),
            Effect.catchTag("SecretStoreError", (error) =>
              isPlatformError(error.cause) && error.cause.reason._tag === "AlreadyExists"
                ? readConcurrentlyCreated(name, bytes)
                : Effect.fail(error),
            ),
          );
        }),
      );

    const remove: ServerSecretStoreShape["remove"] = (name) =>
      fileSystem.remove(resolveSecretPath(name)).pipe(
        Effect.catch((cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.void
            : Effect.fail(
                new SecretStoreError({
                  message: `Failed to remove secret ${name}.`,
                  cause,
                }),
              ),
        ),
      );

    const list: ServerSecretStoreShape["list"] = (prefix) =>
      fileSystem.readDirectory(serverConfig.secretsDir).pipe(
        Effect.map((entries) =>
          entries.flatMap((entry) => {
            if (!entry.endsWith(".bin")) return [];
            const name = entry.slice(0, -".bin".length);
            return name.startsWith(prefix) ? [name] : [];
          }),
        ),
        Effect.mapError(
          (cause) => new SecretStoreError({ message: "Failed to list secrets.", cause }),
        ),
      );

    return {
      get,
      set,
      getOrCreateRandom,
      remove,
      list,
    } satisfies ServerSecretStoreShape;
  });

export const makeServerSecretStore = makeServerSecretStoreWith();

export const ServerSecretStoreLive = Layer.effect(ServerSecretStore, makeServerSecretStore);
