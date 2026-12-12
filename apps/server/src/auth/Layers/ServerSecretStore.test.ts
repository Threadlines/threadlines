import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

import { ServerConfig } from "../../config.ts";
import { SecretStoreError, ServerSecretStore } from "../Services/ServerSecretStore.ts";
import { makeServerSecretStoreWith, ServerSecretStoreLive } from "./ServerSecretStore.ts";

const makeServerConfigLayer = () =>
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-secret-store-test-" });

const makeServerSecretStoreLayer = () =>
  Layer.provide(ServerSecretStoreLive, makeServerConfigLayer());

const PermissionDeniedFileSystemLayer = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;

    return {
      ...fileSystem,
      readFile: (path) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "readFile",
            pathOrDescriptor: path,
            description: "Permission denied while reading secret file.",
          }),
        ),
    } satisfies FileSystem.FileSystem;
  }),
).pipe(Layer.provide(NodeServices.layer));

const makePermissionDeniedSecretStoreLayer = () =>
  ServerSecretStoreLive.pipe(
    Layer.provide(makeServerConfigLayer()),
    Layer.provideMerge(PermissionDeniedFileSystemLayer),
  );

const RenameFailureFileSystemLayer = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;

    return {
      ...fileSystem,
      rename: (from, to) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "rename",
            pathOrDescriptor: `${String(from)} -> ${String(to)}`,
            description: "Permission denied while persisting secret file.",
          }),
        ),
    } satisfies FileSystem.FileSystem;
  }),
).pipe(Layer.provide(NodeServices.layer));

const makeRenameFailureSecretStoreLayer = () =>
  ServerSecretStoreLive.pipe(
    Layer.provide(makeServerConfigLayer()),
    Layer.provideMerge(RenameFailureFileSystemLayer),
  );

const RemoveFailureFileSystemLayer = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;

    return {
      ...fileSystem,
      remove: (path, options) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "remove",
            pathOrDescriptor: String(path),
            description: `Permission denied while removing secret file.${options ? " options-set" : ""}`,
          }),
        ),
    } satisfies FileSystem.FileSystem;
  }),
).pipe(Layer.provide(NodeServices.layer));

const makeRemoveFailureSecretStoreLayer = () =>
  ServerSecretStoreLive.pipe(
    Layer.provide(makeServerConfigLayer()),
    Layer.provideMerge(RemoveFailureFileSystemLayer),
  );

/**
 * Both creators miss the secret on their first read, so both write it. Bytes
 * written straight into the secret's own name are held back until the other
 * creator has read the secret again (or for 300 ms, when no such read comes):
 * a store that lets the name exist before its bytes, and hands out what it
 * reads there, gives that reader an empty secret every time.
 */
const concurrentReadMissFileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const readCountRef = yield* Ref.make(0);
    const readBarrier = yield* Deferred.make<void>();
    const writeGate = yield* Deferred.make<void>();
    const firstWriterRef = yield* Ref.make(true);
    const isSecretFile = (path: string) => path.split(/[\\/]/).at(-1) === "session-signing-key.bin";

    return {
      ...fileSystem,
      open: (path, options) =>
        fileSystem.open(path, options).pipe(
          Effect.flatMap((file) =>
            isSecretFile(String(path))
              ? Ref.getAndSet(firstWriterRef, false).pipe(
                  Effect.map((first) =>
                    first
                      ? new Proxy(file, {
                          get: (target, key) =>
                            key === "writeAll"
                              ? (buffer: Uint8Array) =>
                                  // A real timer: these tests run on the test clock.
                                  Effect.race(
                                    Deferred.await(writeGate),
                                    Effect.promise(
                                      () =>
                                        new Promise<void>((resolve) => setTimeout(resolve, 300)),
                                    ),
                                  ).pipe(Effect.andThen(target.writeAll(buffer)))
                              : Reflect.get(target, key),
                        })
                      : file,
                  ),
                )
              : Effect.succeed(file),
          ),
        ),
      readFile: (path) =>
        isSecretFile(String(path))
          ? Ref.updateAndGet(readCountRef, (count) => count + 1).pipe(
              Effect.flatMap((count) => {
                if (count > 2) {
                  return fileSystem
                    .readFile(path)
                    .pipe(Effect.ensuring(Deferred.succeed(writeGate, void 0)));
                }
                return Effect.gen(function* () {
                  if (count === 2) {
                    yield* Deferred.succeed(readBarrier, void 0);
                  }
                  yield* Deferred.await(readBarrier);
                  return yield* Effect.failCause(
                    Cause.fail(
                      PlatformError.systemError({
                        _tag: "NotFound",
                        module: "FileSystem",
                        method: "readFile",
                        pathOrDescriptor: String(path),
                        description: "Secret file does not exist yet.",
                      }),
                    ),
                  );
                });
              }),
            )
          : fileSystem.readFile(path),
    } satisfies FileSystem.FileSystem;
  }),
);

const ConcurrentReadMissFileSystemLayer = concurrentReadMissFileSystem.pipe(
  Layer.provide(NodeServices.layer),
);

const makeConcurrentCreateSecretStoreLayer = () =>
  ServerSecretStoreLive.pipe(
    Layer.provideMerge(makeServerConfigLayer()),
    Layer.provideMerge(ConcurrentReadMissFileSystemLayer),
  );

/** A volume without hard links, such as exFAT: every `link` is refused. */
const noHardLinksFileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return {
      ...fileSystem,
      link: (fromPath) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "link",
            pathOrDescriptor: fromPath,
            description: "Hard links are not supported on this volume.",
          }),
        ),
    } satisfies FileSystem.FileSystem;
  }),
);

const NoHardLinksFileSystemLayer = noHardLinksFileSystem.pipe(Layer.provide(NodeServices.layer));

it.layer(NodeServices.layer)("ServerSecretStoreLive", (it) => {
  it.effect("returns null when a secret file does not exist", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore;

      const secret = yield* secretStore.get("missing-secret");

      expect(secret).toBeNull();
    }).pipe(Effect.provide(makeServerSecretStoreLayer())),
  );

  it.effect("reuses an existing secret instead of regenerating it", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore;

      const first = yield* secretStore.getOrCreateRandom("session-signing-key", 32);
      const second = yield* secretStore.getOrCreateRandom("session-signing-key", 32);

      expect(Array.from(second)).toEqual(Array.from(first));
    }).pipe(Effect.provide(makeServerSecretStoreLayer())),
  );

  it.effect("returns the persisted secret when concurrent creators race", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore;

      const [first, second] = yield* Effect.all(
        [
          secretStore.getOrCreateRandom("session-signing-key", 32),
          secretStore.getOrCreateRandom("session-signing-key", 32),
        ],
        { concurrency: "unbounded" },
      );
      const persisted = yield* secretStore.get("session-signing-key");

      expect(persisted).not.toBeNull();
      expect(Array.from(first)).toEqual(Array.from(persisted ?? new Uint8Array()));
      expect(Array.from(second)).toEqual(Array.from(persisted ?? new Uint8Array()));
      expect(persisted?.length).toBe(32);
      // The losing creator's temp copy is gone too.
      const fileSystem = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig;
      const entries = yield* fileSystem.readDirectory(config.secretsDir);
      expect(entries.filter((entry) => entry.endsWith(".tmp"))).toEqual([]);
    }).pipe(Effect.provide(makeConcurrentCreateSecretStoreLayer())),
  );

  it.effect("creates the secret on a volume without hard links", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore;
      const created = yield* secretStore.getOrCreateRandom("session-signing-key", 32);
      const persisted = yield* secretStore.get("session-signing-key");

      expect(created.length).toBe(32);
      expect(Array.from(persisted ?? new Uint8Array())).toEqual(Array.from(created));
      const fileSystem = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig;
      const entries = yield* fileSystem.readDirectory(config.secretsDir);
      expect(entries.filter((entry) => entry.endsWith(".tmp"))).toEqual([]);
    }).pipe(
      Effect.provide(
        ServerSecretStoreLive.pipe(
          Layer.provideMerge(makeServerConfigLayer()),
          Layer.provideMerge(NoHardLinksFileSystemLayer),
        ),
      ),
    ),
  );

  it.effect("never hands out a partial secret when creators race without hard links", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore;

      // The live clock: a creator that finds the secret still filling waits
      // between reads.
      const [first, second] = yield* TestClock.withLive(
        Effect.all(
          [
            secretStore.getOrCreateRandom("session-signing-key", 32),
            secretStore.getOrCreateRandom("session-signing-key", 32),
          ],
          { concurrency: "unbounded" },
        ),
      );
      const persisted = yield* secretStore.get("session-signing-key");

      expect(persisted?.length).toBe(32);
      expect(Array.from(first)).toEqual(Array.from(persisted ?? new Uint8Array()));
      expect(Array.from(second)).toEqual(Array.from(persisted ?? new Uint8Array()));
    }).pipe(
      Effect.provide(
        ServerSecretStoreLive.pipe(
          Layer.provideMerge(makeServerConfigLayer()),
          Layer.provideMerge(
            concurrentReadMissFileSystem.pipe(
              Layer.provide(noHardLinksFileSystem),
              Layer.provide(NodeServices.layer),
            ),
          ),
        ),
      ),
    ),
  );

  it.effect("uses the Windows ACL even when chmod is denied for folders and files", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const restricted: string[] = [];
      const store = yield* makeServerSecretStoreWith({
        platform: "win32",
        restrictFolder: async (folder) => {
          restricted.push(folder);
          return true;
        },
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          chmod: (path) =>
            Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "chmod",
                pathOrDescriptor: path,
                description: "EPERM",
              }),
            ),
        }),
      );
      expect(restricted).toEqual([config.secretsDir]);
      const key = yield* store.getOrCreateRandom("session-signing-key", 32);
      yield* store.set("other", key);
      expect(yield* store.get("other")).toEqual(key);
    }).pipe(Effect.provide(makeServerConfigLayer())),
  );

  it.effect("limits the secrets folder to this user on Windows, and still runs when it can't", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      for (const restrictedOk of [true, false]) {
        const restrictCalls: Array<string> = [];
        const secretStore = yield* makeServerSecretStoreWith({
          platform: "win32",
          restrictFolder: async (folder) => {
            restrictCalls.push(folder);
            return restrictedOk;
          },
        }).pipe(Effect.scoped);

        expect(restrictCalls).toEqual([config.secretsDir]);
        const created = yield* secretStore.getOrCreateRandom(`windows-key-${restrictedOk}`, 16);
        expect(created.length).toBe(16);
      }

      // Elsewhere chmod does the job and no ACL is set.
      const otherCalls: Array<string> = [];
      yield* makeServerSecretStoreWith({
        platform: "linux",
        restrictFolder: async (folder) => {
          otherCalls.push(folder);
          return true;
        },
      }).pipe(Effect.scoped);
      expect(otherCalls).toEqual([]);
    }).pipe(Effect.provide(Layer.merge(makeServerConfigLayer(), NodeServices.layer))),
  );

  it.effect("removes a crashed write's leftover temp copy when it starts", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.makeDirectory(config.secretsDir, { recursive: true });
      const leftover = `${config.secretsDir}/session-signing-key.bin.0c1d.tmp`;
      yield* fileSystem.writeFileString(leftover, "a plain copy");
      const anHourAgo = new Date(Date.now() - 60 * 60 * 1000);
      yield* fileSystem.utimes(leftover, anHourAgo, anHourAgo);
      // A fresh one may be another server's write in progress: it stays.
      const inProgress = `${config.secretsDir}/other-key.bin.5e6f.tmp`;
      yield* fileSystem.writeFileString(inProgress, "being written");

      // The store ages temp copies by the clock, which starts at 0 here.
      yield* TestClock.setTime(Date.now());
      const secretStore = yield* Effect.service(ServerSecretStore).pipe(
        Effect.provide(ServerSecretStoreLive),
      );

      expect(yield* fileSystem.exists(leftover)).toBe(false);
      expect(yield* fileSystem.exists(inProgress)).toBe(true);
      expect(yield* secretStore.list("")).toEqual([]);
    }).pipe(Effect.provide(Layer.merge(makeServerConfigLayer(), NodeServices.layer))),
  );

  it.effect("uses restrictive POSIX permissions for the secret directory and files", () =>
    Effect.gen(function* () {
      const chmodCalls: Array<{ readonly path: string; readonly mode: number }> = [];
      const recordingFileSystemLayer = Layer.effect(
        FileSystem.FileSystem,
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;

          return {
            ...fileSystem,
            makeDirectory: () => Effect.void,
            writeFile: () => Effect.void,
            // `set` writes its temp file through an owner-only open.
            open: () => Effect.succeed({ writeAll: () => Effect.void, sync: Effect.void } as never),
            readDirectory: () => Effect.succeed([]),
            rename: () => Effect.void,
            chmod: (path, mode) =>
              Effect.sync(() => {
                chmodCalls.push({ path: String(path), mode });
              }),
          } satisfies FileSystem.FileSystem;
        }),
      ).pipe(Layer.provide(NodeServices.layer));

      const secretStore = yield* makeServerSecretStoreWith({ platform: "linux" }).pipe(
        Effect.provide(Layer.merge(makeServerConfigLayer(), recordingFileSystemLayer)),
      );

      yield* secretStore.set("session-signing-key", Uint8Array.from([1, 2, 3]));

      expect(
        chmodCalls.some(
          (call) => call.mode === 0o700 && call.path.replaceAll("\\", "/").endsWith("/secrets"),
        ),
      ).toBe(true);
      expect(chmodCalls.filter((call) => call.mode === 0o600).length).toBeGreaterThanOrEqual(2);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("propagates read failures other than missing-file errors", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore;

      const error = yield* Effect.flip(secretStore.getOrCreateRandom("session-signing-key", 32));

      expect(error).toBeInstanceOf(SecretStoreError);
      expect(error.message).toContain("Failed to read secret session-signing-key.");
      expect(error.cause).toBeInstanceOf(PlatformError.PlatformError);
      expect((error.cause as PlatformError.PlatformError).reason._tag).toBe("PermissionDenied");
    }).pipe(Effect.provide(makePermissionDeniedSecretStoreLayer())),
  );

  it.effect("propagates write failures instead of treating them as success", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore;

      const error = yield* Effect.flip(
        secretStore.set("session-signing-key", Uint8Array.from([1, 2, 3])),
      );

      expect(error).toBeInstanceOf(SecretStoreError);
      expect(error.message).toContain("Failed to persist secret session-signing-key.");
      expect(error.cause).toBeInstanceOf(PlatformError.PlatformError);
      expect((error.cause as PlatformError.PlatformError).reason._tag).toBe("PermissionDenied");
    }).pipe(Effect.provide(makeRenameFailureSecretStoreLayer())),
  );

  it.effect("propagates remove failures other than missing-file errors", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore;

      const error = yield* Effect.flip(secretStore.remove("session-signing-key"));

      expect(error).toBeInstanceOf(SecretStoreError);
      expect(error.message).toContain("Failed to remove secret session-signing-key.");
      expect(error.cause).toBeInstanceOf(PlatformError.PlatformError);
      expect((error.cause as PlatformError.PlatformError).reason._tag).toBe("PermissionDenied");
    }).pipe(Effect.provide(makeRemoveFailureSecretStoreLayer())),
  );
});
