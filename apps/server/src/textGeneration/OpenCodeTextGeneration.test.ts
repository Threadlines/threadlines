import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ProviderInstanceId } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";

import type { OpenCodeClient } from "../provider/opencode/OpenCodeClient.ts";
import type { OpenCodeServerManagerShape } from "../provider/opencode/OpenCodeServerManager.ts";
import { makeOpenCodeTextGeneration } from "./OpenCodeTextGeneration.ts";

const INSTANCE_ID = ProviderInstanceId.make("opencode");

describe("OpenCodeTextGeneration", () => {
  it.live("generates a thread title, passes a generous timeout, and removes the session", () =>
    Effect.gen(function* () {
      const cwd = realpathSync(mkdtempSync(join(tmpdir(), "opencode-textgen-")));
      const calls: Array<{ readonly method: string; readonly input: unknown }> = [];
      let generateSignalAborted = false;
      const client = {
        session: {
          create: async (input: unknown) => {
            calls.push({ method: "session.create", input });
            return { id: "ses_textgen" };
          },
          generate: async (input: unknown, options?: { readonly signal?: AbortSignal }) => {
            calls.push({ method: "session.generate", input });
            generateSignalAborted = options?.signal?.aborted ?? false;
            return { text: JSON.stringify({ title: "Fix OpenCode resume fallback" }) };
          },
          remove: async (input: unknown) => {
            calls.push({ method: "session.remove", input });
          },
        },
      } as unknown as OpenCodeClient;
      const active = {
        generation: 1,
        server: {
          url: "http://127.0.0.1:1",
          client,
          version: "2.3.2",
          external: false,
          exited: Effect.never,
          pid: null,
        },
        streamReady: Effect.void,
      };
      const manager: OpenCodeServerManagerShape = {
        server: Effect.succeed(active),
        lease: Effect.void,
        retire: Effect.void,
        withServer: (use) => Effect.scoped(use(active)),
        signals: Stream.empty,
        running: Effect.succeed(active.server),
      };

      const textGen = yield* makeOpenCodeTextGeneration(manager);
      // This older server only supports session generation. An independent
      // review must stop before creating a session.
      expect(
        yield* Effect.isFailure(
          textGen.generateReview({
            operation: "review",
            cwd,
            modelSelection: { model: "openai/gpt-5" },
            prompt: "Check the captured change.",
          }),
        ),
      ).toBe(true);
      expect(calls).toEqual([]);
      const result = yield* textGen.generateThreadTitle({
        cwd,
        message: "Audit our OpenCode integration",
        modelSelection: { instanceId: INSTANCE_ID, model: "openai/gpt-5" },
      });

      expect(result.title).toBe("Fix OpenCode resume fallback");
      expect(generateSignalAborted).toBe(false);
      expect(calls.map((c) => c.method)).toEqual([
        "session.create",
        "session.generate",
        "session.remove",
      ]);
      expect(calls[0]!.input).toMatchObject({
        location: { directory: cwd },
        model: { providerID: "openai", id: "gpt-5" },
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("cleans up the throwaway session when generation fails", () =>
    Effect.gen(function* () {
      const cwd = realpathSync(mkdtempSync(join(tmpdir(), "opencode-textgen-fail-")));
      const removed: Array<unknown> = [];
      const client = {
        session: {
          create: async () => ({ id: "ses_fail" }),
          generate: async () => Promise.reject(new Error("upstream overloaded")),
          remove: async (input: unknown) => {
            removed.push(input);
          },
        },
      } as unknown as OpenCodeClient;
      const active = {
        generation: 1,
        server: {
          url: "http://127.0.0.1:1",
          client,
          version: "2.3.2",
          external: false,
          exited: Effect.never,
          pid: null,
        },
        streamReady: Effect.void,
      };
      const manager: OpenCodeServerManagerShape = {
        server: Effect.succeed(active),
        lease: Effect.void,
        retire: Effect.void,
        withServer: (use) => Effect.scoped(use(active)),
        signals: Stream.empty,
        running: Effect.succeed(active.server),
      };

      const textGen = yield* makeOpenCodeTextGeneration(manager);
      const error = yield* textGen
        .generateThreadTitle({
          cwd,
          message: "Audit our OpenCode integration",
          modelSelection: { instanceId: INSTANCE_ID, model: "openai/gpt-5" },
        })
        .pipe(Effect.flip);

      expect(error.detail).toContain("upstream overloaded");
      expect(removed).toEqual([{ sessionID: "ses_fail" }]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "uses stateless experimental.generate.text without creating a session when available",
    () =>
      Effect.gen(function* () {
        const cwd = realpathSync(mkdtempSync(join(tmpdir(), "opencode-textgen-stateless-")));
        const calls: Array<{ readonly method: string; readonly input: unknown }> = [];
        const client = {
          experimental: {
            generate: {
              text: async (input: unknown) => {
                calls.push({ method: "experimental.generate.text", input });
                return { text: JSON.stringify({ title: "Stateless title" }) };
              },
            },
          },
          session: {
            create: async () => {
              calls.push({ method: "session.create", input: undefined });
              return { id: "ses_should_not_run" };
            },
          },
        } as unknown as OpenCodeClient;
        const active = {
          generation: 1,
          server: {
            url: "http://127.0.0.1:1",
            client,
            version: "2.4.4",
            external: false,
            exited: Effect.never,
            pid: null,
          },
          streamReady: Effect.void,
        };
        const manager: OpenCodeServerManagerShape = {
          server: Effect.succeed(active),
          lease: Effect.void,
          retire: Effect.void,
          withServer: (use) => Effect.scoped(use(active)),
          signals: Stream.empty,
          running: Effect.succeed(active.server),
        };

        const textGen = yield* makeOpenCodeTextGeneration(manager);
        const result = yield* textGen.generateThreadTitle({
          cwd,
          message: "Use stateless generate",
          modelSelection: {
            instanceId: INSTANCE_ID,
            model: "openai/gpt-5",
            options: [{ id: "variant", value: "low" }],
          },
        });

        expect(result.title).toBe("Stateless title");
        expect(calls.map((c) => c.method)).toEqual(["experimental.generate.text"]);
        expect(calls[0]!.input).toMatchObject({
          model: { providerID: "openai", id: "gpt-5", variant: "low" },
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "falls back to throwaway session when experimental.generate.text misses a project-local model, but not on upstream errors",
    () =>
      Effect.gen(function* () {
        const cwd = realpathSync(mkdtempSync(join(tmpdir(), "opencode-textgen-fallback-")));
        const calls: Array<string> = [];
        let statelessError: unknown = {
          _tag: "ModelNotFoundError",
          message: "Model not found: custom/local-model",
        };
        const client = {
          experimental: {
            generate: {
              text: async () => {
                calls.push("experimental.generate.text");
                return Promise.reject(statelessError);
              },
            },
          },
          session: {
            create: async () => {
              calls.push("session.create");
              return { id: "ses_fallback" };
            },
            generate: async () => {
              calls.push("session.generate");
              return { text: JSON.stringify({ title: "Fallback title" }) };
            },
            remove: async () => {
              calls.push("session.remove");
            },
          },
        } as unknown as OpenCodeClient;
        const active = {
          generation: 1,
          server: {
            url: "http://127.0.0.1:1",
            client,
            version: "2.4.4",
            external: false,
            exited: Effect.never,
            pid: null,
          },
          streamReady: Effect.void,
        };
        const manager: OpenCodeServerManagerShape = {
          server: Effect.succeed(active),
          lease: Effect.void,
          retire: Effect.void,
          withServer: (use) => Effect.scoped(use(active)),
          signals: Stream.empty,
          running: Effect.succeed(active.server),
        };

        const textGen = yield* makeOpenCodeTextGeneration(manager);
        const fallbackResult = yield* textGen.generateThreadTitle({
          cwd,
          message: "Project-local provider model",
          modelSelection: { instanceId: INSTANCE_ID, model: "custom/local-model" },
        });
        expect(fallbackResult.title).toBe("Fallback title");
        expect(calls).toEqual([
          "experimental.generate.text",
          "session.create",
          "session.generate",
          "session.remove",
        ]);

        // Plain-text/HTML 404 from an older server (`ClientError("UnsupportedContentType")`) falls back too.
        calls.length = 0;
        const unsupportedContentType = Object.assign(
          new Error("UnsupportedContentType: text/plain"),
          { name: "ClientError", reason: "UnsupportedContentType" },
        );
        statelessError = unsupportedContentType;
        const html404Fallback = yield* textGen.generateThreadTitle({
          cwd,
          message: "Older server plain-text 404",
          modelSelection: { instanceId: INSTANCE_ID, model: "openai/gpt-5" },
        });
        expect(html404Fallback.title).toBe("Fallback title");
        expect(calls).toEqual([
          "experimental.generate.text",
          "session.create",
          "session.generate",
          "session.remove",
        ]);

        // Untagged JSON 404 from an older server falls back too.
        calls.length = 0;
        statelessError = { error: "Not found" };
        const untaggedJsonFallback = yield* textGen.generateThreadTitle({
          cwd,
          message: "Older server untagged JSON 404",
          modelSelection: { instanceId: INSTANCE_ID, model: "openai/gpt-5" },
        });
        expect(untaggedJsonFallback.title).toBe("Fallback title");
        expect(calls).toEqual([
          "experimental.generate.text",
          "session.create",
          "session.generate",
          "session.remove",
        ]);

        // Upstream errors fail immediately without retrying a second session request.
        calls.length = 0;
        statelessError = { _tag: "ProviderRequestError", message: "rate limited" };
        const upstreamError = yield* textGen
          .generateThreadTitle({
            cwd,
            message: "Upstream error",
            modelSelection: { instanceId: INSTANCE_ID, model: "openai/gpt-5" },
          })
          .pipe(Effect.flip);
        expect(upstreamError.detail).toContain("rate limited");
        expect(calls).toEqual(["experimental.generate.text"]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "runs the throwaway-session fallback at most once when stateless returns non-string text",
    () =>
      Effect.gen(function* () {
        const cwd = realpathSync(mkdtempSync(join(tmpdir(), "opencode-textgen-once-")));
        const calls: Array<string> = [];
        const client = {
          experimental: {
            generate: {
              text: async () => {
                calls.push("experimental.generate.text");
                return {};
              },
            },
          },
          session: {
            create: async () => {
              calls.push("session.create");
              return { id: "ses_once" };
            },
            generate: async () => {
              calls.push("session.generate");
              return Promise.reject({ _tag: "ModelNotFoundError", message: "missing model" });
            },
            remove: async () => {
              calls.push("session.remove");
            },
          },
        } as unknown as OpenCodeClient;
        const active = {
          generation: 1,
          server: {
            url: "http://127.0.0.1:1",
            client,
            version: "2.4.4",
            external: false,
            exited: Effect.never,
            pid: null,
          },
          streamReady: Effect.void,
        };
        const manager: OpenCodeServerManagerShape = {
          server: Effect.succeed(active),
          lease: Effect.void,
          retire: Effect.void,
          withServer: (use) => Effect.scoped(use(active)),
          signals: Stream.empty,
          running: Effect.succeed(active.server),
        };

        const textGen = yield* makeOpenCodeTextGeneration(manager);
        const error = yield* textGen
          .generateThreadTitle({
            cwd,
            message: "Fallback once",
            modelSelection: { instanceId: INSTANCE_ID, model: "custom/missing" },
          })
          .pipe(Effect.flip);
        expect(error.detail).toContain("missing model");
        expect(calls).toEqual([
          "experimental.generate.text",
          "session.create",
          "session.generate",
          "session.remove",
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
