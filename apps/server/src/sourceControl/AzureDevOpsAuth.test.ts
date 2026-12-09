import { assert, it } from "@effect/vitest";
import type { AzureDevOpsAuthState } from "@threadlines/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  ServerSecretStore,
  type ServerSecretStoreShape,
} from "../auth/Services/ServerSecretStore.ts";
import {
  AZURE_DEVOPS_ANONYMOUS_USER_ID,
  AZURE_DEVOPS_PAT_ORGANIZATIONS_SECRET_KEY,
  expectedDeviceVerificationUrlForAzureCloud,
  make,
  parseAzureDevOpsConnectionIdentity,
  parseAzureDevOpsDefaultOrganization,
  parseAzureDevOpsDevicePrompt,
  readTrackedAzureDevOpsPatOrganizations,
  type AzureDevOpsAuthShape,
} from "./AzureDevOpsAuth.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function makeMemorySecretStore(): ServerSecretStoreShape {
  const entries = new Map<string, Uint8Array>();
  return {
    get: (name) => Effect.succeed(entries.get(name) ?? null),
    set: (name, value) =>
      Effect.sync(() => {
        entries.set(name, value);
      }),
    getOrCreateRandom: (name, bytes) =>
      Effect.sync(() => {
        const existing = entries.get(name);
        if (existing) return existing;
        const created = new Uint8Array(bytes);
        entries.set(name, created);
        return created;
      }),
    remove: (name) =>
      Effect.sync(() => {
        entries.delete(name);
      }),
    list: (prefix) => Effect.succeed([...entries.keys()].filter((key) => key.startsWith(prefix))),
  };
}

function makeHandle(
  input: {
    readonly stdoutChunks?: ReadonlyArray<string>;
    readonly stderrChunks?: ReadonlyArray<string>;
    readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
    readonly kill?: () => Effect.Effect<void>;
    readonly onStdin?: (text: string) => void;
  } = {},
) {
  const stdinChunks: Uint8Array[] = [];
  const stdin = input.onStdin
    ? Sink.forEach((chunk: Uint8Array) =>
        Effect.sync(() => {
          stdinChunks.push(chunk);
        }),
      ).pipe(
        Sink.map(() => {
          const total = stdinChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
          const merged = new Uint8Array(total);
          let offset = 0;
          for (const chunk of stdinChunks) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
          }
          input.onStdin?.(decoder.decode(merged));
        }),
      )
    : Sink.drain;

  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(789),
    exitCode: input.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    isRunning: Effect.succeed(true),
    kill: input.kill ?? (() => Effect.void),
    unref: Effect.succeed(Effect.void),
    stdin,
    stdout: Stream.fromIterable((input.stdoutChunks ?? []).map((chunk) => encoder.encode(chunk))),
    stderr: Stream.fromIterable((input.stderrChunks ?? []).map((chunk) => encoder.encode(chunk))),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function makeHttpClient(
  respond: (request: HttpClientRequest.HttpClientRequest) => Response,
): HttpClient.HttpClient {
  return HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, respond(request))),
  );
}

const waitForState = (
  auth: AzureDevOpsAuthShape,
  predicate: (state: AzureDevOpsAuthState) => boolean,
) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const state = yield* auth.getState;
      if (predicate(state)) return state;
      yield* Effect.yieldNow;
    }
    assert.fail("Azure DevOps sign-in did not reach the expected state.");
  });

it("parses Azure device prompts, default org config, and rejects anonymous identities", () => {
  const commercial = parseAzureDevOpsDevicePrompt(
    "WARNING: To sign in, use a web browser to open the page https://microsoft.com/devicelogin and enter the code AZ9876543 to authenticate.\n",
    "https://microsoft.com/devicelogin",
  );
  assert.deepStrictEqual(commercial, {
    verificationUrl: "https://microsoft.com/devicelogin",
    userCode: "AZ9876543",
  });

  const untrustedUrl = parseAzureDevOpsDevicePrompt(
    "To sign in open https://evil.example/login and enter the code AZ1122334 to authenticate.",
    "https://microsoft.com/devicelogin",
  );
  assert.strictEqual(untrustedUrl, null);
  assert.strictEqual(expectedDeviceVerificationUrlForAzureCloud(""), null);

  const china = parseAzureDevOpsDevicePrompt(
    "Open https://microsoft.com/deviceloginchina and enter the code CN1122334 to authenticate.",
    "https://microsoft.com/deviceloginchina",
  );
  assert.deepStrictEqual(china, {
    verificationUrl: "https://microsoft.com/deviceloginchina",
    userCode: "CN1122334",
  });

  assert.strictEqual(
    parseAzureDevOpsDefaultOrganization(
      "[defaults]\norganization = https://dev.azure.com/contoso\nproject = web\n",
    ),
    "contoso",
  );

  assert.strictEqual(
    parseAzureDevOpsConnectionIdentity(
      JSON.stringify({
        authenticatedUser: {
          id: AZURE_DEVOPS_ANONYMOUS_USER_ID,
          providerDisplayName: "Anonymous",
        },
      }),
    ),
    null,
  );
  assert.deepStrictEqual(
    parseAzureDevOpsConnectionIdentity(
      JSON.stringify({
        authenticatedUser: {
          id: "12345678-1234-1234-1234-1234567890ab",
          providerDisplayName: "Alice Dev",
          properties: { Account: { $value: "alice@contoso.com" } },
        },
      }),
    ),
    { id: "12345678-1234-1234-1234-1234567890ab", account: "alice@contoso.com" },
  );
});

it.effect(
  "runs Entra device-code login with non-interactive v2 disabled and invalidates caches",
  () =>
    Effect.gen(function* () {
      const loginExit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      let loginArgs: ReadonlyArray<string> = [];
      let loginEnvV2: string | undefined;
      let invalidated = 0;

      const auth = yield* make({
        commandAvailable: () => true,
        environment: () => ({}),
        onAuthChanged: Effect.sync(() => {
          invalidated += 1;
        }),
      }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) => {
            if (ChildProcess.isStandardCommand(command)) {
              if (command.args[0] === "extension") {
                return Effect.succeed(makeHandle({ stdoutChunks: ["azure-devops\n"] }));
              }
              if (command.args[0] === "cloud") {
                return Effect.succeed(makeHandle({ stdoutChunks: ["AzureCloud\n"] }));
              }
              if (command.args[0] === "login") {
                loginArgs = command.args.map((arg) => String(arg));
                const rawV2 = command.options.env?.AZURE_CORE_LOGIN_EXPERIENCE_V2;
                loginEnvV2 = typeof rawV2 === "string" ? rawV2 : undefined;
                return Effect.succeed(
                  makeHandle({
                    stderrChunks: [
                      "To sign in, use a web browser to open the page https://microsoft.com/devicelogin and enter the code AB12CD34E to authenticate.\n",
                    ],
                    exitCode: Deferred.await(loginExit),
                  }),
                );
              }
              if (command.args[0] === "account") {
                return Effect.succeed(makeHandle({ stdoutChunks: ["alice@contoso.com\n"] }));
              }
            }
            return Effect.succeed(makeHandle());
          }),
        ),
        Effect.provideService(
          HttpClient.HttpClient,
          makeHttpClient(() => new Response("{}", { status: 200 })),
        ),
      );

      const started = yield* auth.start;
      assert.strictEqual(started.status, "running");

      const promptState = yield* waitForState(auth, (s) => s.userCode !== null);
      assert.strictEqual(promptState.userCode, "AB12CD34E");
      assert.strictEqual(promptState.verificationUrl, "https://microsoft.com/devicelogin");
      assert.isTrue(loginArgs.includes("--use-device-code"));
      assert.isTrue(loginArgs.includes("--allow-no-subscriptions"));
      assert.strictEqual(loginEnvV2, "off");

      yield* Deferred.succeed(loginExit, ChildProcessSpawner.ExitCode(0));
      const finished = yield* waitForState(auth, (s) => s.status === "succeeded");
      assert.match(finished.message ?? "", /alice@contoso\.com/);
      assert.strictEqual(invalidated, 1);
    }).pipe(Effect.scoped),
);

it.effect(
  "verifies PAT directly before calling az devops login and rejects 203 or anonymous responses",
  () =>
    Effect.gen(function* () {
      const store = makeMemorySecretStore();
      const spawnedArgs: ReadonlyArray<string>[] = [];
      const stdinPayloads: string[] = [];
      let httpStatus = 203;
      let httpBody = "<html>Sign in</html>";
      let invalidated = 0;

      const auth = yield* make({
        commandAvailable: () => true,
        environment: () => ({}),
        onAuthChanged: Effect.sync(() => {
          invalidated += 1;
        }),
      }).pipe(
        Effect.provideService(ServerSecretStore, store),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) => {
            if (ChildProcess.isStandardCommand(command)) {
              const args = command.args.map((arg) => String(arg));
              spawnedArgs.push(args);
              if (args[0] === "extension") {
                return Effect.succeed(makeHandle({ stdoutChunks: ["azure-devops\n"] }));
              }
              if (args[0] === "devops" && args[1] === "login") {
                return Effect.succeed(
                  makeHandle({
                    onStdin: (text) => stdinPayloads.push(text),
                  }),
                );
              }
            }
            return Effect.succeed(makeHandle());
          }),
        ),
        Effect.provideService(
          HttpClient.HttpClient,
          makeHttpClient(() => new Response(httpBody, { status: httpStatus })),
        ),
      );

      // 203 HTML login page must fail BEFORE invoking `az devops login`.
      const failed203 = yield* Effect.result(
        auth.signInWithPat({ organization: "https://dev.azure.com/contoso", token: "bad-pat" }),
      );
      assert.strictEqual(failed203._tag, "Failure");
      assert.isFalse(spawnedArgs.some((args) => args[0] === "devops" && args[1] === "login"));

      // 200 anonymous identity must also fail BEFORE invoking `az devops login`.
      httpStatus = 200;
      httpBody = JSON.stringify({
        authenticatedUser: { id: AZURE_DEVOPS_ANONYMOUS_USER_ID, providerDisplayName: "Anonymous" },
      });
      const failedAnon = yield* Effect.result(
        auth.signInWithPat({ organization: "contoso", token: "anon-pat" }),
      );
      assert.strictEqual(failedAnon._tag, "Failure");
      assert.isFalse(spawnedArgs.some((args) => args[0] === "devops" && args[1] === "login"));

      // Valid 200 non-anonymous identity stores PAT via stdin and records org metadata (never the PAT).
      httpBody = JSON.stringify({
        authenticatedUser: {
          id: "11111111-2222-3333-4444-555555555555",
          providerDisplayName: "Alice Dev",
        },
      });
      const ok = yield* auth.signInWithPat({
        organization: "https://contoso.visualstudio.com",
        token: "real-pat-secret",
      });
      assert.strictEqual(ok.provider, "azure-devops");
      assert.strictEqual(ok.host, "dev.azure.com");
      assert.strictEqual(ok.account, "Alice Dev");
      assert.strictEqual(invalidated, 1);
      assert.deepStrictEqual(stdinPayloads, ["real-pat-secret\n"]);
      assert.isTrue(
        spawnedArgs.some(
          (args) =>
            args[0] === "devops" &&
            args[1] === "login" &&
            args.includes("https://dev.azure.com/contoso"),
        ),
      );

      const rawStored = yield* store.get(AZURE_DEVOPS_PAT_ORGANIZATIONS_SECRET_KEY);
      assert.isNotNull(rawStored);
      assert.notInclude(decoder.decode(rawStored!), "real-pat-secret");
      const tracked = yield* readTrackedAzureDevOpsPatOrganizations(Option.some(store));
      assert.deepStrictEqual(tracked, [{ organization: "contoso", account: "Alice Dev" }]);

      // Sign out PAT org removes keyring entry and tracked metadata cleanly.
      const patSignedOut = yield* auth.signOut({ mode: "pat", organization: "contoso" });
      assert.strictEqual(patSignedOut.account, "contoso");
      assert.strictEqual(invalidated, 2);
      assert.isTrue(
        spawnedArgs.some(
          (args) =>
            args[0] === "devops" &&
            args[1] === "logout" &&
            args.includes("https://dev.azure.com/contoso"),
        ),
      );
      const trackedAfter = yield* readTrackedAzureDevOpsPatOrganizations(Option.some(store));
      assert.deepStrictEqual(trackedAfter, []);
    }).pipe(Effect.scoped),
);

it.effect("signs out Entra accounts only with explicit --username", () =>
  Effect.gen(function* () {
    const spawnedArgs: ReadonlyArray<string>[] = [];
    let invalidated = 0;

    const auth = yield* make({
      commandAvailable: () => true,
      environment: () => ({}),
      onAuthChanged: Effect.sync(() => {
        invalidated += 1;
      }),
    }).pipe(
      Effect.provide(Layer.empty),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) {
            const args = command.args.map((arg) => String(arg));
            spawnedArgs.push(args);
            if (args[0] === "account" && args[1] === "list") {
              return Effect.succeed(
                makeHandle({ stdoutChunks: [JSON.stringify(["alice@contoso.com"])] }),
              );
            }
          }
          return Effect.succeed(makeHandle());
        }),
      ),
      Effect.provideService(
        HttpClient.HttpClient,
        makeHttpClient(() => new Response("{}", { status: 200 })),
      ),
    );

    const missing = yield* Effect.result(
      auth.signOut({ mode: "entra", account: "other@contoso.com" }),
    );
    assert.strictEqual(missing._tag, "Failure");
    assert.isFalse(spawnedArgs.some((args) => args[0] === "logout"));

    const result = yield* auth.signOut({ mode: "entra", account: "ALICE@contoso.com" });
    assert.strictEqual(result.account, "alice@contoso.com");
    assert.strictEqual(invalidated, 1);
    assert.isTrue(
      spawnedArgs.some(
        (args) =>
          args[0] === "logout" && args[1] === "--username" && args[2] === "alice@contoso.com",
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect("fails closed when az cloud show fails instead of defaulting to commercial cloud", () =>
  Effect.gen(function* () {
    const spawnedArgs: ReadonlyArray<string>[] = [];

    const auth = yield* make({
      commandAvailable: () => true,
      environment: () => ({}),
    }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) {
            const args = command.args.map((arg) => String(arg));
            spawnedArgs.push(args);
            if (args[0] === "extension") {
              return Effect.succeed(makeHandle({ stdoutChunks: ["azure-devops\n"] }));
            }
            if (args[0] === "cloud") {
              return Effect.succeed(
                makeHandle({ exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)) }),
              );
            }
          }
          return Effect.succeed(makeHandle());
        }),
      ),
      Effect.provideService(
        HttpClient.HttpClient,
        makeHttpClient(() => new Response("{}", { status: 200 })),
      ),
    );

    const failure = yield* Effect.result(auth.start);
    assert.strictEqual(failure._tag, "Failure");
    assert.isFalse(spawnedArgs.some((args) => args[0] === "login"));
  }).pipe(Effect.scoped),
);

it.effect(
  "resets Entra auth state to idle on sign-out and invalidates caches even when PAT metadata storage fails",
  () =>
    Effect.gen(function* () {
      let invalidated = 0;
      const loginExit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const failingStore: ServerSecretStoreShape = {
        get: () => Effect.succeed(null),
        set: () => Effect.die("disk full"),
        getOrCreateRandom: () => Effect.die("disk full"),
        remove: () => Effect.die("disk full"),
        list: () => Effect.succeed([]),
      };

      const auth = yield* make({
        commandAvailable: () => true,
        environment: () => ({}),
        onAuthChanged: Effect.sync(() => {
          invalidated += 1;
        }),
      }).pipe(
        Effect.provideService(ServerSecretStore, failingStore),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) => {
            if (ChildProcess.isStandardCommand(command)) {
              const args = command.args.map((arg) => String(arg));
              if (args[0] === "extension") {
                return Effect.succeed(makeHandle({ stdoutChunks: ["azure-devops\n"] }));
              }
              if (args[0] === "cloud") {
                return Effect.succeed(makeHandle({ stdoutChunks: ["AzureCloud\n"] }));
              }
              if (args[0] === "login") {
                return Effect.succeed(
                  makeHandle({
                    stderrChunks: [
                      "Open https://microsoft.com/devicelogin and enter the code ZZ112233 to authenticate.\n",
                    ],
                    exitCode: Deferred.await(loginExit),
                  }),
                );
              }
              if (args[0] === "account" && args[1] === "show") {
                return Effect.succeed(makeHandle({ stdoutChunks: ["alice@contoso.com\n"] }));
              }
              if (args[0] === "account" && args[1] === "list") {
                return Effect.succeed(
                  makeHandle({ stdoutChunks: [JSON.stringify(["alice@contoso.com"])] }),
                );
              }
            }
            return Effect.succeed(makeHandle());
          }),
        ),
        Effect.provideService(
          HttpClient.HttpClient,
          makeHttpClient(
            () =>
              new Response(
                JSON.stringify({
                  authenticatedUser: {
                    id: "11111111-2222-3333-4444-555555555555",
                    providerDisplayName: "Alice Dev",
                  },
                }),
                { status: 200 },
              ),
          ),
        ),
      );

      yield* auth.start;
      yield* Deferred.succeed(loginExit, ChildProcessSpawner.ExitCode(0));
      yield* waitForState(auth, (s) => s.status === "succeeded");
      yield* auth.signOut({ mode: "entra", account: "alice@contoso.com" });
      const afterSignOut = yield* auth.getState;
      assert.strictEqual(afterSignOut.status, "idle");
      assert.strictEqual(afterSignOut.message, null);
      assert.strictEqual(invalidated, 2);

      // Even if writing tracked PAT metadata dies after `az devops login` succeeds,
      // onAuthChanged has already run so caches are not stale.
      const exit = yield* Effect.exit(
        auth.signInWithPat({ organization: "contoso", token: "valid-pat" }),
      );
      assert.strictEqual(exit._tag, "Failure");
      assert.strictEqual(invalidated, 3);
    }).pipe(Effect.scoped),
);
