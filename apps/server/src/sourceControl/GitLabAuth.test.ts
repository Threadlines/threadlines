import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { make } from "./GitLabAuth.ts";

const decoder = new TextDecoder();

function makeHandle(onStdin?: (text: string) => void, exitCode = 0) {
  const chunks: Uint8Array[] = [];
  const stdin = onStdin
    ? Sink.forEach((chunk: Uint8Array) =>
        Effect.sync(() => {
          chunks.push(chunk);
        }),
      ).pipe(
        Sink.map(() => {
          const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
          const merged = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
          }
          onStdin(decoder.decode(merged));
        }),
      )
    : Sink.drain;

  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(456),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
    isRunning: Effect.succeed(true),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

it.effect("verifies the token against the GitLab API before writing via glab stdin", () =>
  Effect.gen(function* () {
    const requests: HttpClientRequest.HttpClientRequest[] = [];
    const calls: ReadonlyArray<string>[] = [];
    const stdinPayloads: string[] = [];
    let invalidated = 0;

    const auth = yield* make({
      commandAvailable: () => true,
      environment: () => ({}),
      onAuthChanged: Effect.sync(() => {
        invalidated += 1;
      }),
    }).pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          requests.push(request);
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json({ username: "gitlab-dev" })),
          );
        }),
      ),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          assert.strictEqual(command._tag, "StandardCommand");
          const standard = command as ChildProcess.StandardCommand;
          const args = standard.args.map(String);
          calls.push(args);
          assert.strictEqual(
            args.some((arg) => arg.includes("glpat-secret-123")),
            false,
          );
          return Effect.succeed(makeHandle((text) => stdinPayloads.push(text)));
        }),
      ),
    );

    const result = yield* auth.signInWithToken({
      host: "https://gitlab.acme.internal/",
      token: "glpat-secret-123",
    });

    assert.deepStrictEqual(result, {
      provider: "gitlab",
      host: "gitlab.acme.internal",
      account: "gitlab-dev",
      message: "Signed in to gitlab.acme.internal as gitlab-dev.",
    });
    assert.strictEqual(requests[0]?.url, "https://gitlab.acme.internal/api/v4/user");
    assert.strictEqual(requests[0]?.headers["private-token"], "glpat-secret-123");
    assert.deepStrictEqual(calls, [
      ["auth", "login", "--hostname", "gitlab.acme.internal", "--stdin"],
    ]);
    assert.deepStrictEqual(stdinPayloads, ["glpat-secret-123\n"]);
    assert.strictEqual(invalidated, 1);
  }).pipe(Effect.scoped),
);

it.effect("never runs glab login when pre-login verification rejects an invalid token", () =>
  Effect.gen(function* () {
    let spawned = 0;
    const auth = yield* make({ commandAvailable: () => true, environment: () => ({}) }).pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response("secret upstream error body", { status: 401 }),
            ),
          ),
        ),
      ),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => {
          spawned += 1;
          return Effect.succeed(makeHandle());
        }),
      ),
    );

    const result = yield* Effect.result(
      auth.signInWithToken({ host: "gitlab.com", token: "glpat-bad" }),
    );
    assert.strictEqual(result._tag, "Failure");
    if (result._tag === "Failure") {
      assert.match(result.failure.detail, /GitLab rejected this token/);
      assert.notMatch(result.failure.detail, /glpat-bad/);
      assert.notMatch(result.failure.detail, /secret upstream error body/);
    }
    assert.strictEqual(spawned, 0);
  }).pipe(Effect.scoped),
);

it.effect(
  "signs out a configured GitLab host and honors GITLAB_TOKEN / GITLAB_HOST overrides",
  () =>
    Effect.gen(function* () {
      const calls: ReadonlyArray<string>[] = [];
      let invalidated = 0;
      const auth = yield* make({
        commandAvailable: () => true,
        environment: () => ({
          GITLAB_TOKEN: "env-token",
          GITLAB_HOST: "gitlab.env.internal",
        }),
        onAuthChanged: Effect.sync(() => {
          invalidated += 1;
        }),
      }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response(null, { status: 200 })),
            ),
          ),
        ),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) => {
            assert.strictEqual(command._tag, "StandardCommand");
            calls.push((command as ChildProcess.StandardCommand).args.map(String));
            return Effect.succeed(makeHandle());
          }),
        ),
      );

      const envBlocked = yield* Effect.result(auth.signOut({ host: "gitlab.env.internal" }));
      assert.strictEqual(envBlocked._tag, "Failure");

      const signedOut = yield* auth.signOut({ host: "gitlab.com" });
      assert.strictEqual(signedOut.host, "gitlab.com");
      assert.strictEqual(invalidated, 1);
      assert.deepStrictEqual(calls, [["auth", "logout", "--hostname", "gitlab.com"]]);
    }).pipe(Effect.scoped),
);

it.effect(
  "rejects redirects, non-JSON SSO HTML pages, and missing usernames without invoking glab",
  () =>
    Effect.gen(function* () {
      let spawned = 0;
      const seenFetchInits: Array<globalThis.RequestInit | undefined> = [];
      const makeAuthWithFetch = (
        fetchImpl: (
          input: string | URL | Request,
          init?: globalThis.RequestInit,
        ) => Promise<Response>,
      ) =>
        make({ commandAvailable: () => true, environment: () => ({}) }).pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(FetchHttpClient.Fetch, fetchImpl as typeof globalThis.fetch),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => {
              spawned += 1;
              return Effect.succeed(makeHandle());
            }),
          ),
        );

      const redirectAuth = yield* makeAuthWithFetch(async (_input, init) => {
        seenFetchInits.push(init);
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.example/api/v4/user" },
        });
      });
      const redirectResult = yield* Effect.result(
        redirectAuth.signInWithToken({ host: "gitlab.acme.internal", token: "glpat-secret" }),
      );
      assert.strictEqual(redirectResult._tag, "Failure");
      if (redirectResult._tag === "Failure") {
        assert.match(redirectResult.failure.detail, /redirected/i);
      }
      assert.strictEqual(seenFetchInits[0]?.redirect, "manual");

      const htmlAuth = yield* makeAuthWithFetch(
        async () =>
          new Response("<html><body>SSO Login</body></html>", {
            status: 200,
            headers: { "content-type": "text/html" },
          }),
      );
      const htmlResult = yield* Effect.result(
        htmlAuth.signInWithToken({ host: "gitlab.acme.internal", token: "glpat-secret" }),
      );
      assert.strictEqual(htmlResult._tag, "Failure");
      if (htmlResult._tag === "Failure") {
        assert.match(htmlResult.failure.detail, /did not return a valid GitLab user response/);
      }

      const emptyJsonAuth = yield* makeAuthWithFetch(async () => Response.json({}));
      const emptyJsonResult = yield* Effect.result(
        emptyJsonAuth.signInWithToken({ host: "gitlab.acme.internal", token: "glpat-secret" }),
      );
      assert.strictEqual(emptyJsonResult._tag, "Failure");
      assert.strictEqual(spawned, 0);
    }).pipe(Effect.scoped),
);
