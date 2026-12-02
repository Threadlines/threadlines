import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";

import * as CodexClient from "./client.ts";
import * as CodexErrors from "./errors.ts";

const mockPeerPath = Effect.map(Effect.service(Path.Path), (path) =>
  path.join(import.meta.dirname, "../test/fixtures/codex-app-server-mock-peer.ts"),
);

it.layer(NodeServices.layer)("effect-codex-app-server client", (it) => {
  const makeHandle = () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const command = ChildProcess.make(process.execPath, [yield* mockPeerPath], {
        cwd: path.join(import.meta.dirname, ".."),
      });
      return yield* spawner.spawn(command);
    });

  it.effect("initializes, handles typed server requests, and reads account and skills data", () =>
    Effect.gen(function* () {
      const userInputRequests = yield* Ref.make<Array<unknown>>([]);
      const messageDeltas = yield* Ref.make<Array<unknown>>([]);
      const handle = yield* makeHandle();
      const scope = yield* Scope.make();
      const clientLayer = CodexClient.layerChildProcess(handle);
      const context = yield* Layer.buildWithScope(clientLayer, scope);

      const result = yield* Effect.gen(function* () {
        const client = yield* CodexClient.CodexAppServerClient;

        yield* client.handleServerRequest("item/tool/requestUserInput", (payload) =>
          Ref.update(userInputRequests, (current) => [...current, payload]).pipe(
            Effect.as({
              answers: {
                approved: {
                  answers: ["yes"],
                },
              },
            }),
          ),
        );

        yield* client.handleServerNotification("item/agentMessage/delta", () =>
          Effect.fail(CodexErrors.CodexAppServerRequestError.internalError("test handler failed")),
        );
        yield* client.handleServerNotification("item/agentMessage/delta", (payload) =>
          Ref.update(messageDeltas, (current) => [...current, payload]),
        );

        const initialized = yield* client.request("initialize", {
          clientInfo: {
            name: "effect-codex-app-server-test",
            title: "Effect Codex App Server Test",
            version: "0.0.0",
          },
          capabilities: {
            experimentalApi: true,
            optOutNotificationMethods: null,
          },
        });
        assert.equal(initialized.userAgent, "mock-codex-app-server");

        yield* client.notify("initialized", undefined);

        const account = yield* client.request("account/read", {});
        assert.equal(account.requiresOpenaiAuth, false);
        assert.deepEqual(account.account, {
          type: "chatgpt",
          email: "mock@example.com",
          planType: "plus",
        });

        const skills = yield* client.request("skills/list", {
          cwds: [process.cwd()],
        });
        assert.equal(skills.data.length, 1);
        assert.equal(skills.data[0]?.cwd, process.cwd());

        return {
          account,
          skills,
        };
      }).pipe(Effect.provide(context), Effect.ensuring(Scope.close(scope, Exit.void)));

      assert.equal(result.skills.data[0]?.skills.length, 0);
      assert.deepEqual(yield* Ref.get(userInputRequests), [
        {
          itemId: "item-approval-1",
          threadId: "thread-1",
          turnId: "turn-1",
          isBlocking: true,
          questions: [
            {
              id: "approved",
              header: "Approve",
              question: "Continue with the mock skills request?",
              options: [
                {
                  label: "yes",
                  description: "Approve the request",
                },
              ],
            },
          ],
        },
      ]);
      assert.deepEqual(yield* Ref.get(messageDeltas), [
        {
          delta: "Mock server is ready.",
          itemId: "item-1",
          threadId: "thread-1",
          turnId: "turn-1",
        },
      ]);
    }),
  );

  it.effect("keeps requests and notifications flowing while a question awaits its answer", () =>
    Effect.gen(function* () {
      const handle = yield* makeHandle();
      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(CodexClient.layerChildProcess(handle), scope);
      yield* Effect.gen(function* () {
        const client = yield* CodexClient.CodexAppServerClient;
        const requested = yield* Deferred.make<number | string>();
        const answer = yield* Deferred.make<void>();
        const message = yield* Deferred.make<string>();
        yield* client.handleServerRequest("item/tool/requestUserInput", (_, metadata) =>
          Deferred.succeed(requested, metadata.id).pipe(
            Effect.andThen(Deferred.await(answer)),
            Effect.as({ answers: { approved: { answers: ["yes"] } } }),
          ),
        );
        yield* client.handleServerNotification("item/agentMessage/delta", (payload) =>
          Deferred.succeed(message, payload.delta).pipe(Effect.asVoid),
        );
        const skills = yield* client
          .request("skills/list", { cwds: [process.cwd()] })
          .pipe(Effect.forkScoped);
        assert.equal(yield* Deferred.await(requested), 10_000);
        assert.equal((yield* client.request("account/read", {})).requiresOpenaiAuth, false);
        yield* client.notify("initialized", undefined);
        assert.equal(yield* Deferred.await(message), "Mock server is ready.");
        yield* Deferred.succeed(answer, undefined);
        assert.equal((yield* Fiber.join(skills)).data.length, 1);
      }).pipe(Effect.provide(context), Effect.ensuring(Scope.close(scope, Exit.void)));
    }),
  );

  it.effect("drains command stderr so large diagnostics cannot block protocol responses", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const scope = yield* Scope.make();
      const clientLayer = CodexClient.layerCommand({
        command: process.execPath,
        args: [yield* mockPeerPath],
        cwd: path.join(import.meta.dirname, ".."),
        env: {
          CODEX_APP_SERVER_TEST_STDERR_BYTES: String(512 * 1024),
        },
      });
      const context = yield* Layer.buildWithScope(clientLayer, scope);

      const initialized = yield* Effect.gen(function* () {
        const client = yield* CodexClient.CodexAppServerClient;
        return yield* client.request("initialize", {
          clientInfo: {
            name: "effect-codex-app-server-test",
            title: "Effect Codex App Server Test",
            version: "0.0.0",
          },
          capabilities: {
            experimentalApi: true,
            optOutNotificationMethods: null,
          },
        });
      }).pipe(
        Effect.timeout("15 seconds"),
        Effect.provide(context),
        Effect.ensuring(Scope.close(scope, Exit.void)),
      );

      assert.equal(initialized.userAgent, "mock-codex-app-server");
    }),
  );

  it.effect("surfaces stderr when the child process exits before responding", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const stderrLines = yield* Ref.make<Array<string>>([]);
      const clientLayer = CodexClient.layerCommand({
        command: process.execPath,
        args: [
          "-e",
          'process.stderr.write("dyld[123]: Library not loaded: libsimdjson.34.dylib\\n"); process.exit(1);',
        ],
        onStderrLine: (line) => Ref.update(stderrLines, (lines) => [...lines, line]),
      });
      const context = yield* Layer.buildWithScope(clientLayer, scope);

      const result = yield* Effect.gen(function* () {
        const client = yield* CodexClient.CodexAppServerClient;
        return yield* client.request("initialize", {
          clientInfo: {
            name: "effect-codex-app-server-test",
            title: "Effect Codex App Server Test",
            version: "0.0.0",
          },
          capabilities: {
            experimentalApi: true,
            optOutNotificationMethods: null,
          },
        });
      }).pipe(
        Effect.result,
        Effect.provide(context),
        Effect.ensuring(Scope.close(scope, Exit.void)),
      );

      assert.equal(Result.isFailure(result), true);
      if (Result.isFailure(result)) {
        assert.instanceOf(result.failure, CodexErrors.CodexAppServerProcessExitedError);
        const exitError = result.failure as CodexErrors.CodexAppServerProcessExitedError;
        assert.equal(exitError.code, 1);
        assert.equal(exitError.stderr, "dyld[123]: Library not loaded: libsimdjson.34.dylib");
        assert.include(exitError.message, "dyld[123]: Library not loaded: libsimdjson.34.dylib");
      }
      assert.deepEqual(yield* Ref.get(stderrLines), [
        "dyld[123]: Library not loaded: libsimdjson.34.dylib",
      ]);
    }),
  );

  it.effect("surfaces signal and stderr when the child process aborts on POSIX", () =>
    Effect.gen(function* () {
      if (process.platform === "win32") return;
      const scope = yield* Scope.make();
      const clientLayer = CodexClient.layerCommand({
        command: process.execPath,
        args: [
          "-e",
          'process.stderr.write("dyld[123]: Library not loaded: libsimdjson.34.dylib\\n"); process.kill(process.pid, "SIGABRT");',
        ],
      });
      const context = yield* Layer.buildWithScope(clientLayer, scope);

      const result = yield* Effect.gen(function* () {
        const client = yield* CodexClient.CodexAppServerClient;
        return yield* client.request("initialize", {
          clientInfo: {
            name: "effect-codex-app-server-test",
            title: "Effect Codex App Server Test",
            version: "0.0.0",
          },
          capabilities: {
            experimentalApi: true,
            optOutNotificationMethods: null,
          },
        });
      }).pipe(
        Effect.result,
        Effect.provide(context),
        Effect.ensuring(Scope.close(scope, Exit.void)),
      );

      assert.equal(Result.isFailure(result), true);
      if (Result.isFailure(result)) {
        assert.instanceOf(result.failure, CodexErrors.CodexAppServerProcessExitedError);
        const exitError = result.failure as CodexErrors.CodexAppServerProcessExitedError;
        assert.equal(exitError.signal, "SIGABRT");
        assert.equal(exitError.stderr, "dyld[123]: Library not loaded: libsimdjson.34.dylib");
        assert.include(exitError.message, "exited with signal SIGABRT");
        assert.include(exitError.message, "dyld[123]: Library not loaded: libsimdjson.34.dylib");
      }
    }),
  );
});
