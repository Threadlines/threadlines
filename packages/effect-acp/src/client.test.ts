import * as Path from "effect/Path";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, assert } from "@effect/vitest";

import * as AcpClient from "./client.ts";
import * as AcpSchema from "./schema.ts";
import * as AcpError from "./errors.ts";
import { encodeJsonl, jsonRpcRequest, jsonRpcResponse } from "./_internal/shared.ts";
import { makeInMemoryStdio } from "./_internal/stdio.ts";

const InitializeRequest = jsonRpcRequest("initialize", AcpSchema.InitializeRequest);
const InitializeResponse = jsonRpcResponse(AcpSchema.InitializeResponse);
const PromptRequest = jsonRpcRequest("session/prompt", AcpSchema.PromptRequest);
const PromptResponse = jsonRpcResponse(AcpSchema.PromptResponse);
const ExtRequest = jsonRpcRequest("x/test", Schema.Struct({ hello: Schema.String }));
const ExtResponse = jsonRpcResponse(Schema.Struct({ ok: Schema.Boolean }));
const mockPeerPath = Effect.map(Effect.service(Path.Path), (path) =>
  path.join(import.meta.dirname, "../test/fixtures/acp-mock-peer.ts"),
);

it.layer(NodeServices.layer)("effect-acp client", (it) => {
  const makeHandle = (env?: Record<string, string>) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const command = ChildProcess.make(process.execPath, [yield* mockPeerPath], {
        cwd: path.join(import.meta.dirname, ".."),
        ...(env ? { env: { ...process.env, ...env } } : {}),
      });
      return yield* spawner.spawn(command);
    });

  it.effect("initializes, prompts, receives updates, and handles permission requests", () =>
    Effect.gen(function* () {
      const updates = yield* Ref.make<Array<unknown>>([]);
      const elicitationCompletions = yield* Ref.make<Array<unknown>>([]);
      const typedRequests = yield* Ref.make<Array<unknown>>([]);
      const typedNotifications = yield* Ref.make<Array<unknown>>([]);
      const handle = yield* makeHandle();
      const scope = yield* Scope.make();
      const acpLayer = AcpClient.layerChildProcess(handle);
      const context = yield* Layer.buildWithScope(acpLayer, scope);

      const ext = yield* Effect.gen(function* () {
        const acp = yield* AcpClient.AcpClient;

        yield* acp.handleRequestPermission(() =>
          Effect.succeed({
            outcome: {
              outcome: "selected",
              optionId: "allow",
            },
          }),
        );
        yield* acp.handleElicitation(() =>
          Effect.succeed({
            action: "accept" as const,
            content: {
              approved: true,
            },
          }),
        );
        yield* acp.handleSessionUpdate((notification) =>
          Ref.update(updates, (current) => [...current, notification]),
        );
        yield* acp.handleElicitationComplete((notification) =>
          Ref.update(elicitationCompletions, (current) => [...current, notification]),
        );
        yield* acp.handleExtRequest(
          "x/typed_request",
          Schema.Struct({ message: Schema.String }),
          (payload) =>
            Ref.update(typedRequests, (current) => [...current, payload]).pipe(
              Effect.as({
                ok: true,
                echoedMessage: payload.message,
              }),
            ),
        );
        yield* acp.handleExtNotification(
          "x/typed_notification",
          Schema.Struct({ count: Schema.Number }),
          (payload) => Ref.update(typedNotifications, (current) => [...current, payload]),
        );

        const init = yield* acp.agent.initialize({
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: {
            name: "effect-acp-test",
            version: "0.0.0",
          },
        });
        assert.equal(init.protocolVersion, 1);

        yield* acp.agent.authenticate({ methodId: "cursor_login" });

        const session = yield* acp.agent.createSession({
          cwd: process.cwd(),
          mcpServers: [],
        });
        assert.equal(session.sessionId, "mock-session-1");

        const prompt = yield* acp.agent.prompt({
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "hello" }],
        });
        assert.equal(prompt.stopReason, "end_turn");

        const streamed = yield* Stream.runCollect(Stream.take(acp.raw.notifications, 2));
        assert.equal(streamed.length, 2);
        assert.equal(streamed[0]?._tag, "SessionUpdate");
        assert.equal(streamed[1]?._tag, "ElicitationComplete");
        assert.equal((yield* Ref.get(updates)).length, 1);
        assert.equal((yield* Ref.get(elicitationCompletions)).length, 1);
        assert.deepEqual(yield* Ref.get(typedRequests), [{ message: "hello from typed request" }]);
        assert.deepEqual(yield* Ref.get(typedNotifications), [{ count: 2 }]);

        return yield* acp.raw.request("x/echo", {
          hello: "world",
        });
      }).pipe(Effect.provide(context), Effect.ensuring(Scope.close(scope, Exit.void)));

      assert.deepEqual(ext, {
        echoedMethod: "x/echo",
        echoedParams: {
          hello: "world",
        },
      });
    }),
  );

  it.effect(
    "returns formatted invalid params when a typed extension request payload is wrong",
    () =>
      Effect.gen(function* () {
        const handle = yield* makeHandle({ ACP_MOCK_BAD_TYPED_REQUEST: "1" });
        const scope = yield* Scope.make();
        const acpLayer = AcpClient.layerChildProcess(handle);
        const context = yield* Layer.buildWithScope(acpLayer, scope);

        const result = yield* Effect.gen(function* () {
          const acp = yield* AcpClient.AcpClient;

          yield* acp.handleRequestPermission(() =>
            Effect.succeed({
              outcome: {
                outcome: "selected",
                optionId: "allow",
              },
            }),
          );
          yield* acp.handleElicitation(() =>
            Effect.succeed({
              action: "accept" as const,
              content: {
                approved: true,
              },
            }),
          );
          yield* acp.handleExtRequest(
            "x/typed_request",
            Schema.Struct({ message: Schema.String }),
            () => Effect.succeed({ ok: true }),
          );

          yield* acp.agent.initialize({
            protocolVersion: 1,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
            clientInfo: {
              name: "effect-acp-test",
              version: "0.0.0",
            },
          });

          yield* acp.agent.authenticate({ methodId: "cursor_login" });

          const session = yield* acp.agent.createSession({
            cwd: process.cwd(),
            mcpServers: [],
          });

          return yield* Effect.exit(
            acp.agent.prompt({
              sessionId: session.sessionId,
              prompt: [{ type: "text", text: "hello" }],
            }),
          );
        }).pipe(Effect.provide(context), Effect.ensuring(Scope.close(scope, Exit.void)));

        if (result._tag !== "Failure") {
          assert.fail("Expected prompt to fail for invalid typed extension payload");
        }
        const rendered = Cause.pretty(result.cause);
        assert.include(rendered, "Invalid x/typed_request payload:");
        assert.include(rendered, "Expected string");
      }),
  );

  it.effect("replays buffered notifications to handlers registered after they arrive", () =>
    Effect.gen(function* () {
      const updates = yield* Ref.make<Array<unknown>>([]);
      const elicitationCompletions = yield* Ref.make<Array<unknown>>([]);
      const typedRequests = yield* Ref.make<Array<unknown>>([]);
      const typedNotifications = yield* Ref.make<Array<unknown>>([]);
      const handle = yield* makeHandle();
      const scope = yield* Scope.make();
      const acpLayer = AcpClient.layerChildProcess(handle);
      const context = yield* Layer.buildWithScope(acpLayer, scope);

      yield* Effect.gen(function* () {
        const acp = yield* AcpClient.AcpClient;

        yield* acp.handleRequestPermission(() =>
          Effect.succeed({
            outcome: {
              outcome: "selected",
              optionId: "allow",
            },
          }),
        );
        yield* acp.handleElicitation(() =>
          Effect.succeed({
            action: "accept" as const,
            content: {
              approved: true,
            },
          }),
        );
        yield* acp.handleExtRequest(
          "x/typed_request",
          Schema.Struct({ message: Schema.String }),
          (payload) =>
            Ref.update(typedRequests, (current) => [...current, payload]).pipe(
              Effect.as({
                ok: true,
                echoedMessage: payload.message,
              }),
            ),
        );
        yield* acp.handleExtNotification(
          "x/typed_notification",
          Schema.Struct({ count: Schema.Number }),
          (payload) => Ref.update(typedNotifications, (current) => [...current, payload]),
        );

        yield* acp.agent.initialize({
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: {
            name: "effect-acp-test",
            version: "0.0.0",
          },
        });
        yield* acp.agent.authenticate({ methodId: "cursor_login" });

        const session = yield* acp.agent.createSession({
          cwd: process.cwd(),
          mcpServers: [],
        });
        yield* acp.agent.prompt({
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "hello" }],
        });

        yield* acp.handleSessionUpdate((notification) =>
          Ref.update(updates, (current) => [...current, notification]),
        );
        yield* acp.handleElicitationComplete((notification) =>
          Ref.update(elicitationCompletions, (current) => [...current, notification]),
        );

        assert.equal((yield* Ref.get(updates)).length, 1);
        assert.equal((yield* Ref.get(elicitationCompletions)).length, 1);
        assert.deepEqual(yield* Ref.get(typedRequests), [{ message: "hello from typed request" }]);
        assert.deepEqual(yield* Ref.get(typedNotifications), [{ count: 2 }]);
      }).pipe(Effect.provide(context), Effect.ensuring(Scope.close(scope, Exit.void)));
    }),
  );

  it.effect("continues dispatching session updates after one handler fails", () =>
    Effect.gen(function* () {
      const successfulHandlers = yield* Ref.make(0);
      const handle = yield* makeHandle();
      const scope = yield* Scope.make();
      const acpLayer = AcpClient.layerChildProcess(handle);
      const context = yield* Layer.buildWithScope(acpLayer, scope);

      yield* Effect.gen(function* () {
        const acp = yield* AcpClient.AcpClient;

        yield* acp.handleRequestPermission(() =>
          Effect.succeed({
            outcome: {
              outcome: "selected",
              optionId: "allow",
            },
          }),
        );
        yield* acp.handleElicitation(() =>
          Effect.succeed({
            action: "accept" as const,
            content: {
              approved: true,
            },
          }),
        );
        yield* acp.handleExtRequest(
          "x/typed_request",
          Schema.Struct({ message: Schema.String }),
          () => Effect.succeed({ ok: true }),
        );
        yield* acp.handleExtNotification(
          "x/typed_notification",
          Schema.Struct({ count: Schema.Number }),
          () => Effect.void,
        );
        yield* acp.handleSessionUpdate(() =>
          Effect.fail(AcpError.AcpRequestError.internalError("session update handler failed")),
        );
        yield* acp.handleSessionUpdate(() => Ref.update(successfulHandlers, (count) => count + 1));

        yield* acp.agent.initialize({
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: {
            name: "effect-acp-test",
            version: "0.0.0",
          },
        });
        yield* acp.agent.authenticate({ methodId: "cursor_login" });

        const session = yield* acp.agent.createSession({
          cwd: process.cwd(),
          mcpServers: [],
        });
        yield* acp.agent.prompt({
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "hello" }],
        });

        assert.equal(yield* Ref.get(successfulHandlers), 1);
      }).pipe(Effect.provide(context), Effect.ensuring(Scope.close(scope, Exit.void)));
    }),
  );

  it.effect("stops a prompt with a bare session/cancel and never sends RPC control messages", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const scope = yield* Scope.make();
      const acp = yield* AcpClient.make(stdio).pipe(Effect.provideService(Scope.Scope, scope));
      const decodePromptRequest = Schema.decodeEffect(Schema.fromJsonString(PromptRequest));
      const startPrompt = Effect.gen(function* () {
        const fiber = yield* acp.agent
          .prompt({ sessionId: "session-1", prompt: [{ type: "text", text: "hello" }] })
          .pipe(Effect.forkScoped);
        const request = yield* decodePromptRequest(yield* Queue.take(output));
        return { fiber, id: request.id };
      });
      const cancelFrame =
        '{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"session-1"}}\n';

      // Stop: the prompt stays pending while session/cancel goes out with no
      // `id` (agents answer an `id` with "Method not found" and keep running),
      // and the agent's cancelled answer ends it.
      const first = yield* startPrompt;
      yield* acp.agent.cancel({ sessionId: "session-1" });
      assert.equal(yield* Queue.take(output), cancelFrame);
      yield* Queue.offer(
        input,
        yield* encodeJsonl(PromptResponse, {
          jsonrpc: "2.0",
          id: first.id,
          result: { stopReason: "cancelled" },
        }),
      );
      assert.equal((yield* Fiber.join(first.fiber)).stopReason, "cancelled");

      // An abandoned prompt (a session torn down mid-turn) must not put the
      // RPC client's `@effect/rpc/Interrupt` on the wire.
      const second = yield* startPrompt;
      yield* Fiber.interrupt(second.fiber);
      yield* acp.agent.cancel({ sessionId: "session-1" });
      assert.equal(yield* Queue.take(output), cancelFrame);
      assert.equal(yield* Queue.size(output), 0);
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("uses distinct ids for RPC calls and extension requests", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const scope = yield* Scope.make();
      const acp = yield* AcpClient.make(stdio).pipe(Effect.provideService(Scope.Scope, scope));

      const initializeFiber = yield* acp.agent
        .initialize({
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: {
            name: "effect-acp-test",
            version: "0.0.0",
          },
        })
        .pipe(Effect.forkScoped);
      const extFiber = yield* acp.raw.request("x/test", { hello: "world" }).pipe(Effect.forkScoped);

      const firstOutbound = yield* Queue.take(output);
      const secondOutbound = yield* Queue.take(output);

      const decodedInitialize = Schema.decodeEffect(Schema.fromJsonString(InitializeRequest));
      const decodedExt = Schema.decodeEffect(Schema.fromJsonString(ExtRequest));
      const firstIsInitialize = yield* decodedInitialize(firstOutbound).pipe(
        Effect.match({
          onFailure: () => false,
          onSuccess: () => true,
        }),
      );

      const initializeRequest = firstIsInitialize
        ? yield* decodedInitialize(firstOutbound)
        : yield* decodedInitialize(secondOutbound);
      const extRequest = firstIsInitialize
        ? yield* decodedExt(secondOutbound)
        : yield* decodedExt(firstOutbound);

      assert.notEqual(initializeRequest.id, extRequest.id);

      yield* Queue.offer(
        input,
        yield* encodeJsonl(InitializeResponse, {
          jsonrpc: "2.0",
          id: initializeRequest.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: {},
            agentInfo: {
              name: "mock-agent",
              version: "0.0.0",
            },
          },
        }),
      );
      yield* Queue.offer(
        input,
        yield* encodeJsonl(ExtResponse, {
          jsonrpc: "2.0",
          id: extRequest.id,
          result: { ok: true },
        }),
      );

      yield* Fiber.join(initializeFiber);
      assert.deepEqual(yield* Fiber.join(extFiber), { ok: true });
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect(
    "reads the error of an agent that isn't built on this library, code and data included",
    () =>
      Effect.gen(function* () {
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const scope = yield* Scope.make();
        const acp = yield* AcpClient.make(stdio).pipe(Effect.provideService(Scope.Scope, scope));

        const answer = (error: unknown) =>
          Effect.gen(function* () {
            const fiber = yield* acp.agent
              .createSession({ cwd: "/tmp", mcpServers: [] })
              .pipe(Effect.flip, Effect.forkScoped);
            const request = JSON.parse(yield* Queue.take(output)) as {
              readonly id: number | string;
            };
            // A bare JSON-RPC error object, as any other implementation sends it.
            yield* Queue.offer(
              input,
              new TextEncoder().encode(
                `${JSON.stringify({ jsonrpc: "2.0", id: request.id, error })}\n`,
              ),
            );
            return yield* Fiber.join(fiber);
          });

        // "Sign in first": callers tell it from every other failure by its code.
        const signedOut = yield* answer({
          code: -32000,
          message: "Authentication required",
          data: "authentication required",
        });
        assert.instanceOf(signedOut, AcpError.AcpRequestError);
        assert.deepInclude(signedOut, {
          code: -32000,
          errorMessage: "Authentication required",
          data: "authentication required",
        });

        const withoutData = yield* answer({ code: -32601, message: "Method not found" });
        assert.instanceOf(withoutData, AcpError.AcpRequestError);
        assert.deepInclude(withoutData, { code: -32601, errorMessage: "Method not found" });
        yield* Scope.close(scope, Exit.void);
      }),
  );

  it.effect(
    "decodes sessionCapabilities.additionalDirectories and sends additionalDirectories on session setup",
    () =>
      Effect.gen(function* () {
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const scope = yield* Scope.make();
        const acp = yield* AcpClient.make(stdio).pipe(Effect.provideService(Scope.Scope, scope));

        const initFiber = yield* acp.agent
          .initialize({
            protocolVersion: 1,
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
          })
          .pipe(Effect.forkScoped);
        const initReq = JSON.parse(yield* Queue.take(output)) as { readonly id: number };
        yield* Queue.offer(
          input,
          yield* encodeJsonl(InitializeResponse, {
            jsonrpc: "2.0",
            id: initReq.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: {
                sessionCapabilities: {
                  resume: {},
                  additionalDirectories: {},
                },
                _meta: {
                  antigravity: { systemPrompt: { append: true } },
                },
              },
            },
          }),
        );
        const initialized = yield* Fiber.join(initFiber);
        assert.deepEqual(
          initialized.agentCapabilities?.sessionCapabilities?.additionalDirectories,
          {},
        );
        assert.deepEqual(initialized.agentCapabilities?._meta, {
          antigravity: { systemPrompt: { append: true } },
        });

        const expectAdditionalDirs = <A>(
          requestEffect: Effect.Effect<A, AcpError.AcpError>,
          method: string,
          result: Record<string, unknown>,
        ) =>
          Effect.gen(function* () {
            const fiber = yield* requestEffect.pipe(Effect.forkScoped);
            const raw = JSON.parse(yield* Queue.take(output)) as {
              readonly id: number;
              readonly method: string;
              readonly params: Record<string, unknown>;
            };
            assert.equal(raw.method, method);
            assert.deepEqual(raw.params.additionalDirectories, ["/tmp/page-assets/thread-1"]);
            yield* Queue.offer(
              input,
              new TextEncoder().encode(
                `${JSON.stringify({ jsonrpc: "2.0", id: raw.id, result })}\n`,
              ),
            );
            return yield* Fiber.join(fiber);
          });

        yield* expectAdditionalDirs(
          acp.agent.createSession({
            cwd: "/tmp/repo",
            mcpServers: [],
            additionalDirectories: ["/tmp/page-assets/thread-1"],
          }),
          "session/new",
          { sessionId: "s-1" },
        );
        yield* expectAdditionalDirs(
          acp.agent.loadSession({
            sessionId: "s-1",
            cwd: "/tmp/repo",
            mcpServers: [],
            additionalDirectories: ["/tmp/page-assets/thread-1"],
          }),
          "session/load",
          {},
        );
        yield* expectAdditionalDirs(
          acp.agent.resumeSession({
            sessionId: "s-1",
            cwd: "/tmp/repo",
            mcpServers: [],
            additionalDirectories: ["/tmp/page-assets/thread-1"],
          }),
          "session/resume",
          {},
        );

        yield* Scope.close(scope, Exit.void);
      }),
  );

  it.effect("surfaces signal and stderr when the ACP child process crashes before responding", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const script =
        process.platform === "win32"
          ? 'process.stderr.write("fatal startup error\\n"); process.exit(1);'
          : 'process.stderr.write("fatal startup error\\n"); process.kill(process.pid, "SIGABRT");';
      const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, ["-e", script]));
      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(AcpClient.layerChildProcess(handle), scope);

      const exit = yield* Effect.gen(function* () {
        const acp = yield* AcpClient.AcpClient;
        return yield* acp.agent.initialize({
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: {
            name: "effect-acp-test",
            version: "0.0.0",
          },
        });
      }).pipe(Effect.exit, Effect.provide(context), Effect.ensuring(Scope.close(scope, Exit.void)));

      assert.equal(Exit.isFailure(exit), true);
      const failure = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : undefined;
      assert.equal(failure?._tag, "Some");
      if (failure && failure._tag === "Some") {
        assert.instanceOf(failure.value, AcpError.AcpTransportError);
        assert.include(failure.value.message, "fatal startup error");
        if (process.platform !== "win32") {
          assert.include(failure.value.message, "ACP process exited with signal SIGABRT");
        }
      }
    }),
  );
});
