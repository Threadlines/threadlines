import { assert, it } from "@effect/vitest";
import type { GitHubAuthState } from "@threadlines/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { make, type GitHubAuthShape } from "./GitHubAuth.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function handle(
  input: {
    readonly chunks?: ReadonlyArray<string>;
    readonly stdoutChunks?: ReadonlyArray<string>;
    readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
    readonly kill?: () => Effect.Effect<void>;
    readonly onStdin?: (text: string) => void;
  } = {},
) {
  const stdinChunks: Uint8Array[] = [];
  const stdinSink = input.onStdin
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
    pid: ChildProcessSpawner.ProcessId(123),
    exitCode: input.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    isRunning: Effect.succeed(true),
    kill: input.kill ?? (() => Effect.void),
    unref: Effect.succeed(Effect.void),
    stdin: stdinSink,
    stdout: Stream.fromIterable((input.stdoutChunks ?? []).map((chunk) => encoder.encode(chunk))),
    stderr: Stream.fromIterable((input.chunks ?? []).map((chunk) => encoder.encode(chunk))),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

const waitForState = (auth: GitHubAuthShape, predicate: (state: GitHubAuthState) => boolean) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const state = yield* auth.getState;
      if (predicate(state)) return state;
      yield* Effect.yieldNow;
    }
    assert.fail("GitHub sign-in did not reach the expected state.");
  });

for (const prompt of [
  { name: "default", chunks: ["! First copy your one-time co", "de: ABCD-1234\n"] },
  { name: "clipboard", chunks: ["! One-time code (AB", "CD-1234) copied to clipboard\n"] },
]) {
  it.effect(
    `keeps the ${prompt.name} device code available until login and verification finish`,
    () =>
      Effect.gen(function* () {
        const loginExit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        const calls: ReadonlyArray<string>[] = [];
        let invalidated = 0;
        const spawner = ChildProcessSpawner.make((command) => {
          assert.strictEqual(command._tag, "StandardCommand");
          const standard = command as ChildProcess.StandardCommand;
          calls.push(standard.args.map(String));
          return Effect.succeed(
            calls.length === 1
              ? handle({
                  chunks: [
                    ...prompt.chunks,
                    "Open this URL to continue in your web browser: https://github.com/login/device\n",
                    "private auth transcript should not appear in state",
                  ],
                  exitCode: Deferred.await(loginExit),
                })
              : handle(),
          );
        });
        const auth = yield* make({
          commandAvailable: () => true,
          environment: () => ({}),
          onAuthChanged: Effect.sync(() => {
            invalidated += 1;
          }),
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
        assert.strictEqual((yield* auth.start()).status, "running");
        const state = yield* waitForState(auth, (state) => state.userCode !== null);
        assert.strictEqual(state?.userCode, "ABCD-1234");
        assert.strictEqual(state?.verificationUrl, "https://github.com/login/device");
        assert.strictEqual(state?.host, "github.com");
        assert.strictEqual((yield* auth.start()).userCode, "ABCD-1234");
        assert.strictEqual(calls.length, 1);

        yield* Deferred.succeed(loginExit, ChildProcessSpawner.ExitCode(0));
        const completed = yield* waitForState(auth, (state) => state.status === "succeeded");
        assert.deepStrictEqual(completed, {
          status: "succeeded",
          host: "github.com",
          userCode: null,
          verificationUrl: null,
          message: "Signed in to GitHub.",
        });
        assert.strictEqual(invalidated, 1);
        assert.deepStrictEqual(calls, [
          ["auth", "login", "--hostname", "github.com", "--web", "--scopes", "workflow"],
          ["api", "--hostname", "github.com", "user", "--silent"],
          ["auth", "setup-git", "--hostname", "github.com"],
        ]);
      }).pipe(Effect.scoped),
  );
}

it.effect("cancels only its login process and can start a fresh sign-in", () =>
  Effect.gen(function* () {
    let killed = 0;
    let spawned = 0;
    const spawner = ChildProcessSpawner.make(() => {
      spawned += 1;
      return Effect.succeed(
        handle({
          chunks: ["First copy your one-time code: ABCD-1234"],
          exitCode: Effect.never,
          kill: () =>
            Effect.sync(() => {
              killed += 1;
            }),
        }),
      );
    });
    const auth = yield* make({ commandAvailable: () => true, environment: () => ({}) }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    yield* auth.start();
    yield* waitForState(auth, (state) => state.userCode !== null);
    yield* auth.cancel();
    assert.strictEqual(killed, 1);
    assert.deepStrictEqual(yield* auth.getState, {
      status: "cancelled",
      host: "github.com",
      userCode: null,
      verificationUrl: null,
      message: "GitHub sign-in cancelled.",
    });
    yield* auth.start();
    yield* waitForState(auth, (state) => state.userCode !== null);
    assert.strictEqual(spawned, 2);
    yield* auth.cancel();
  }).pipe(Effect.scoped),
);

it.effect(
  "binds browser sign-in to a GHES host, rejects concurrent host conflict, and scopes cancel",
  () =>
    Effect.gen(function* () {
      let killed = 0;
      const calls: ReadonlyArray<string>[] = [];
      const spawner = ChildProcessSpawner.make((command) => {
        assert.strictEqual(command._tag, "StandardCommand");
        const standard = command as ChildProcess.StandardCommand;
        calls.push(standard.args.map(String));
        return Effect.succeed(
          handle({
            chunks: ["First copy your one-time code: WXYZ-9876"],
            exitCode: Effect.never,
            kill: () =>
              Effect.sync(() => {
                killed += 1;
              }),
          }),
        );
      });
      const auth = yield* make({
        commandAvailable: () => true,
        // GH_TOKEN applies to github.com only, so GHES login must still be allowed.
        environment: () => ({ GH_TOKEN: "cloud-only-token" }),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const started = yield* auth.start({ host: "https://GitHub.Acme.Internal/" });
      assert.strictEqual(started.host, "github.acme.internal");
      const running = yield* waitForState(auth, (state) => state.userCode !== null);
      assert.strictEqual(running.verificationUrl, "https://github.acme.internal/login/device");
      assert.strictEqual(running.userCode, "WXYZ-9876");

      // Starting for a different host while GHES is running fails instead of reusing the GHES session.
      const conflict = yield* Effect.result(auth.start({ host: "github.com" }));
      assert.strictEqual(conflict._tag, "Failure");

      // Cancelling with no host (older github.com client) or github.com does not cancel the running GHES flow.
      yield* auth.cancel();
      yield* auth.cancel({ host: "github.com" });
      assert.strictEqual(killed, 0);
      assert.strictEqual((yield* auth.getState).status, "running");

      // Cancelling the matching GHES host stops it cleanly.
      yield* auth.cancel({ host: "github.acme.internal" });
      assert.strictEqual(killed, 1);
      assert.strictEqual((yield* auth.getState).status, "cancelled");
      assert.deepStrictEqual(calls, [
        ["auth", "login", "--hostname", "github.acme.internal", "--web", "--scopes", "workflow"],
      ]);
    }).pipe(Effect.scoped),
);

it.effect("configures Git access when Git is installed after GitHub sign-in", () =>
  Effect.gen(function* () {
    let gitInstalled = false;
    let gitConfigured = false;
    const spawner = ChildProcessSpawner.make((command) => {
      assert.strictEqual(command._tag, "StandardCommand");
      const standard = command as ChildProcess.StandardCommand;
      if (standard.args.includes("setup-git")) {
        assert.strictEqual(gitInstalled, true);
        gitConfigured = true;
      }
      return Effect.succeed(handle());
    });
    const options = {
      commandAvailable: (command: string) => command === "gh" || gitInstalled,
      environment: () => ({}),
    };
    const createAuth = make(options).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const auth = yield* createAuth;
    yield* auth.start();
    yield* waitForState(auth, (state) => state.status === "succeeded");
    assert.strictEqual(gitConfigured, false);

    // A restart clears the in-memory sign-in state, but the CLI keeps its credential.
    const restarted = yield* createAuth;
    gitInstalled = true;
    yield* restarted.configureGit;
    assert.strictEqual(gitConfigured, true);
    assert.strictEqual((yield* restarted.getState).status, "idle");
  }).pipe(Effect.scoped),
);

it.effect("leaves Git credentials alone when GitHub has no working sign-in", () =>
  Effect.gen(function* () {
    let gitConfigured = false;
    const auth = yield* make({ commandAvailable: () => true, environment: () => ({}) }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          assert.strictEqual(command._tag, "StandardCommand");
          const standard = command as ChildProcess.StandardCommand;
          gitConfigured ||= standard.args.includes("setup-git");
          return Effect.succeed(
            handle({ exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)) }),
          );
        }),
      ),
    );
    yield* auth.configureGit;
    assert.strictEqual(gitConfigured, false);
    assert.strictEqual((yield* auth.getState).status, "idle");
  }).pipe(Effect.scoped),
);

it.effect("reports a Git configuration failure without exposing the CLI output", () =>
  Effect.gen(function* () {
    const auth = yield* make({ commandAvailable: () => true, environment: () => ({}) }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          assert.strictEqual(command._tag, "StandardCommand");
          const standard = command as ChildProcess.StandardCommand;
          return Effect.succeed(
            handle({
              chunks: ["private-token-value"],
              exitCode: Effect.succeed(
                ChildProcessSpawner.ExitCode(standard.args.includes("setup-git") ? 1 : 0),
              ),
            }),
          );
        }),
      ),
    );
    const result = yield* Effect.result(auth.configureGit);
    assert.strictEqual(result._tag, "Failure");
    if (result._tag === "Failure") {
      assert.strictEqual(result.failure.operation, "configureGit");
      assert.match(result.failure.detail, /Git is installed/);
      assert.match(result.failure.detail, /gh auth setup-git --hostname github.com/);
      assert.notMatch(result.failure.detail, /private-token-value/);
    }
  }).pipe(Effect.scoped),
);

it.effect(
  "rejects host-matched credential overrides before starting and never exposes their values",
  () =>
    Effect.gen(function* () {
      let spawned = false;
      const auth = yield* make({
        commandAvailable: () => true,
        environment: () => ({
          GH_TOKEN: "private-cloud-token",
          GH_ENTERPRISE_TOKEN: "private-ghes-token",
        }),
      }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => {
            spawned = true;
            return Effect.succeed(handle());
          }),
        ),
      );
      const cloudResult = yield* Effect.result(auth.start());
      assert.strictEqual(cloudResult._tag, "Failure");
      if (cloudResult._tag === "Failure") {
        assert.match(cloudResult.failure.detail, /GH_TOKEN/);
        assert.notMatch(cloudResult.failure.detail, /private-cloud-token/);
      }
      const ghesResult = yield* Effect.result(auth.start({ host: "github.acme.internal" }));
      assert.strictEqual(ghesResult._tag, "Failure");
      if (ghesResult._tag === "Failure") {
        assert.match(ghesResult.failure.detail, /GH_ENTERPRISE_TOKEN/);
        assert.notMatch(ghesResult.failure.detail, /private-ghes-token/);
      }
      assert.strictEqual(spawned, false);
      assert.strictEqual((yield* auth.getState).status, "idle");
    }).pipe(Effect.scoped),
);

it.effect("signs in with a PAT via stdin only, verifies login, and configures Git", () =>
  Effect.gen(function* () {
    const calls: ReadonlyArray<string>[] = [];
    const receivedStdin: string[] = [];
    let invalidated = 0;
    const spawner = ChildProcessSpawner.make((command) => {
      assert.strictEqual(command._tag, "StandardCommand");
      const standard = command as ChildProcess.StandardCommand;
      const args = standard.args.map(String);
      calls.push(args);
      assert.strictEqual(
        args.some((arg) => arg.includes("ghp_super_secret")),
        false,
      );
      if (args[1] === "login") {
        return Effect.succeed(
          handle({
            onStdin: (text) => receivedStdin.push(text),
          }),
        );
      }
      if (args[0] === "api") {
        return Effect.succeed(
          handle({
            stdoutChunks: [JSON.stringify({ login: "enterprise-octocat" })],
          }),
        );
      }
      return Effect.succeed(handle());
    });

    const auth = yield* make({
      commandAvailable: () => true,
      environment: () => ({}),
      onAuthChanged: Effect.sync(() => {
        invalidated += 1;
      }),
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

    const result = yield* auth.signInWithToken({
      host: "github.acme.internal",
      token: "ghp_super_secret",
    });

    assert.deepStrictEqual(result, {
      provider: "github",
      host: "github.acme.internal",
      account: "enterprise-octocat",
      message: "Signed in to github.acme.internal as enterprise-octocat.",
    });
    assert.deepStrictEqual(receivedStdin, ["ghp_super_secret\n"]);
    assert.strictEqual(invalidated, 1);
    assert.deepStrictEqual(calls, [
      ["auth", "login", "--hostname", "github.acme.internal", "--with-token"],
      ["api", "--hostname", "github.acme.internal", "user"],
      ["auth", "setup-git", "--hostname", "github.acme.internal"],
    ]);
  }).pipe(Effect.scoped),
);

it.effect(
  "signs out locally with --no-revoke using discovered account and falls back when flag is unknown",
  () =>
    Effect.gen(function* () {
      const calls: ReadonlyArray<string>[] = [];
      let invalidated = 0;
      const spawner = ChildProcessSpawner.make((command) => {
        assert.strictEqual(command._tag, "StandardCommand");
        const standard = command as ChildProcess.StandardCommand;
        const args = standard.args.map(String);
        calls.push(args);
        if (args[1] === "status") {
          return Effect.succeed(
            handle({
              stdoutChunks: [
                JSON.stringify({
                  hosts: {
                    "github.acme.internal": [
                      {
                        state: "success",
                        active: true,
                        host: "github.acme.internal",
                        login: "octocat",
                        tokenSource: "keyring",
                      },
                    ],
                  },
                }),
              ],
            }),
          );
        }
        if (args.includes("--no-revoke")) {
          return Effect.succeed(
            handle({
              chunks: ["unknown flag: --no-revoke\n"],
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
            }),
          );
        }
        return Effect.succeed(handle());
      });

      const auth = yield* make({
        commandAvailable: () => true,
        environment: () => ({}),
        onAuthChanged: Effect.sync(() => {
          invalidated += 1;
        }),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const result = yield* auth.signOut({ host: "github.acme.internal" });
      assert.strictEqual(result.account, "octocat");
      assert.strictEqual(invalidated, 1);
      assert.deepStrictEqual(calls, [
        ["auth", "status", "--json", "hosts"],
        [
          "auth",
          "logout",
          "--hostname",
          "github.acme.internal",
          "--user",
          "octocat",
          "--no-revoke",
        ],
        ["auth", "logout", "--hostname", "github.acme.internal", "--user", "octocat"],
      ]);
    }).pipe(Effect.scoped),
);

it.effect("rejects unsafe account names and ambiguous multi-account sign-outs", () =>
  Effect.gen(function* () {
    let spawned = 0;
    const spawner = ChildProcessSpawner.make((command) => {
      spawned += 1;
      assert.strictEqual(command._tag, "StandardCommand");
      return Effect.succeed(
        handle({
          stdoutChunks: [
            JSON.stringify({
              hosts: {
                "github.com": [
                  { state: "success", active: true, host: "github.com", login: "alice" },
                  { state: "success", active: false, host: "github.com", login: "bob" },
                ],
              },
            }),
          ],
        }),
      );
    });
    const auth = yield* make({ commandAvailable: () => true, environment: () => ({}) }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

    // Unsafe Windows shell metacharacter rejected before spawning gh.
    const unsafe = yield* Effect.result(auth.signOut({ host: "github.com", account: "%PATH%" }));
    assert.strictEqual(unsafe._tag, "Failure");
    assert.strictEqual(spawned, 0);

    // Multiple accounts without explicit selection rejected without calling logout.
    const ambiguous = yield* Effect.result(auth.signOut({ host: "github.com" }));
    assert.strictEqual(ambiguous._tag, "Failure");
    assert.strictEqual(spawned, 1);
  }).pipe(Effect.scoped),
);

it.effect("clears the device code after timeout and stops the login process", () =>
  Effect.gen(function* () {
    let killed = 0;
    const auth = yield* make({ commandAvailable: () => true, environment: () => ({}) }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            handle({
              chunks: ["First copy your one-time code: ABCD-1234"],
              exitCode: Effect.never,
              kill: () =>
                Effect.sync(() => {
                  killed += 1;
                }),
            }),
          ),
        ),
      ),
    );
    yield* auth.start();
    yield* waitForState(auth, (state) => state.userCode !== null);
    yield* TestClock.adjust("15 minutes");
    const failed = yield* waitForState(auth, (state) => state.status === "failed");
    assert.strictEqual(failed?.userCode, null);
    assert.match(failed?.message ?? "", /timed out/);
    assert.strictEqual(killed, 1);
  }).pipe(Effect.scoped),
);

it.effect(
  "still invalidates auth caches when gh auth login succeeds but follow-up verification fails",
  () =>
    Effect.gen(function* () {
      let browserSpawned = 0;
      let browserInvalidated = 0;
      const browserAuth = yield* make({
        commandAvailable: () => true,
        environment: () => ({}),
        onAuthChanged: Effect.sync(() => {
          browserInvalidated += 1;
        }),
      }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => {
            browserSpawned += 1;
            return Effect.succeed(
              handle({
                chunks: ["private-token-value"],
                exitCode: Effect.succeed(
                  ChildProcessSpawner.ExitCode(browserSpawned === 1 ? 0 : 1),
                ),
              }),
            );
          }),
        ),
      );
      yield* browserAuth.start();
      const failed = yield* waitForState(browserAuth, (state) => state.status === "failed");
      assert.strictEqual(browserSpawned, 2);
      assert.strictEqual(browserInvalidated, 1);
      assert.strictEqual(failed?.userCode, null);
      assert.match(failed?.message ?? "", /could not verify/);
      assert.notMatch(failed?.message ?? "", /private-token-value/);

      let tokenSpawned = 0;
      let tokenInvalidated = 0;
      const tokenAuth = yield* make({
        commandAvailable: () => true,
        environment: () => ({}),
        onAuthChanged: Effect.sync(() => {
          tokenInvalidated += 1;
        }),
      }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => {
            tokenSpawned += 1;
            return Effect.succeed(
              handle({
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(tokenSpawned === 1 ? 0 : 1)),
              }),
            );
          }),
        ),
      );
      const tokenResult = yield* Effect.result(
        tokenAuth.signInWithToken({ host: "github.com", token: "ghp_valid_but_unverified" }),
      );
      assert.strictEqual(tokenResult._tag, "Failure");
      assert.strictEqual(tokenInvalidated, 1);
    }).pipe(Effect.scoped),
);

it.effect(
  "switches same-host GitHub accounts via gh auth switch, invalidates caches, and enforces guards",
  () =>
    Effect.gen(function* () {
      const commands: ReadonlyArray<string>[] = [];
      let invalidated = 0;
      const statusJson = JSON.stringify({
        hosts: {
          "github.com": [
            {
              host: "github.com",
              login: "work-octo",
              state: "success",
              active: true,
              tokenSource: "keyring",
              gitProtocol: "https",
            },
            {
              host: "github.com",
              login: "personal-octo",
              state: "success",
              active: false,
              tokenSource: "keyring",
              gitProtocol: "ssh",
            },
            {
              host: "github.com",
              login: "expired-octo",
              state: "error",
              active: false,
              tokenSource: "keyring",
              error: "token invalid",
            },
          ],
        },
      });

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
              const args = command.args.map((arg) => String(arg));
              commands.push(args);
              if (args[0] === "auth" && args[1] === "status") {
                return Effect.succeed(handle({ stdoutChunks: [statusJson] }));
              }
            }
            return Effect.succeed(handle());
          }),
        ),
      );

      const switched = yield* auth.switchAccount({
        host: "github.com",
        account: "personal-octo",
      });
      assert.strictEqual(switched.account, "personal-octo");
      assert.strictEqual(invalidated, 1);
      assert.isTrue(
        commands.some(
          (args) =>
            args[0] === "auth" &&
            args[1] === "switch" &&
            args.includes("--hostname") &&
            args.includes("github.com") &&
            args.includes("--user") &&
            args.includes("personal-octo"),
        ),
      );

      // Idempotent when already active.
      const beforeIdempotentCount = commands.length;
      const alreadyActive = yield* auth.switchAccount({
        host: "github.com",
        account: "work-octo",
      });
      assert.match(alreadyActive.message, /Already using work-octo/);
      assert.strictEqual(invalidated, 1);
      assert.strictEqual(commands.length, beforeIdempotentCount + 1);

      // Rejects unauthenticated accounts.
      const expiredResult = yield* Effect.result(
        auth.switchAccount({ host: "github.com", account: "expired-octo" }),
      );
      assert.strictEqual(expiredResult._tag, "Failure");

      // Rejects when GH_TOKEN overrides github.com.
      const envAuth = yield* make({
        commandAvailable: () => true,
        environment: () => ({ GH_TOKEN: "ghp_env_override" }),
      }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.succeed(handle())),
        ),
      );
      const envResult = yield* Effect.result(
        envAuth.switchAccount({ host: "github.com", account: "personal-octo" }),
      );
      assert.strictEqual(envResult._tag, "Failure");
      if (envResult._tag === "Failure") {
        assert.match(envResult.failure.detail, /GH_TOKEN/);
      }

      // Reports v2.81.0 minimum when older gh rejects `auth status --json`.
      const legacyAuth = yield* make({
        commandAvailable: () => true,
        environment: () => ({}),
      }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.succeed(
              handle({
                chunks: ["unknown flag: --json\n"],
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
              }),
            ),
          ),
        ),
      );
      const legacyResult = yield* Effect.result(
        legacyAuth.switchAccount({ host: "github.com", account: "personal-octo" }),
      );
      assert.strictEqual(legacyResult._tag, "Failure");
      if (legacyResult._tag === "Failure") {
        assert.match(legacyResult.failure.detail, /2\.81\.0/);
      }
    }).pipe(Effect.scoped),
);
