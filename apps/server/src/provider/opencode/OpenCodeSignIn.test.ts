import { it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";

import type { ProviderAuthQuestion } from "../ProviderDriver.ts";
import type { OpenCodeClient } from "./OpenCodeClient.ts";
import type { OpenCodeServerManagerShape, OpenCodeServerSignal } from "./OpenCodeServerManager.ts";
import { extractOpenCodeDeviceCode, runOpenCodeSignIn } from "./OpenCodeSignIn.ts";

interface Call {
  readonly method: string;
  readonly input: unknown;
}

function makeManager(
  calls: Array<Call>,
  overrides: Record<string, (input: any) => unknown> = {},
): Effect.Effect<OpenCodeServerManagerShape> {
  return Effect.gen(function* () {
    const signals = yield* PubSub.unbounded<OpenCodeServerSignal>();
    const call =
      (method: string, fallback: (input: any) => unknown = () => undefined) =>
      async (input: unknown) => {
        calls.push({ method, input });
        return (overrides[method] ?? fallback)(input);
      };
    const client = {
      integration: {
        list: call("integration.list", () => ({ data: [] })),
        connect: {
          key: call("integration.connect.key"),
          external: call("integration.connect.external"),
        },
        oauth: {
          connect: call("integration.oauth.connect"),
          status: call("integration.oauth.status"),
          complete: call("integration.oauth.complete"),
          cancel: call("integration.oauth.cancel"),
        },
        command: {
          connect: call("integration.command.connect"),
          status: call("integration.command.status"),
          cancel: call("integration.command.cancel"),
        },
      },
    } as unknown as OpenCodeClient;
    const active = {
      generation: 1,
      server: {
        url: "http://127.0.0.1:4096",
        version: "2.3.2",
        external: false,
        pid: null,
        client,
        eventStream: () => Stream.empty,
        exited: Effect.never,
      },
      streamReady: Effect.void,
    };
    return {
      server: Effect.succeed(active),
      lease: Effect.void,
      retire: Effect.void,
      withServer: (use) => Effect.scoped(use(active)),
      signals: Stream.fromPubSub(signals),
      running: Effect.succeed(active.server),
    } satisfies OpenCodeServerManagerShape;
  });
}

describe("OpenCodeSignIn", () => {
  it("extracts device codes from OAuth instructions", () => {
    expect(extractOpenCodeDeviceCode("Enter code ABCD-1234 at github.com/login/device")).toBe(
      "ABCD-1234",
    );
    expect(extractOpenCodeDeviceCode("Verification code: `WXYZ-5678`")).toBe("WXYZ-5678");
    expect(extractOpenCodeDeviceCode("Open your browser to finish signing in.")).toBeUndefined();
  });

  it.live("connects an API key integration with featured ordering and form fields", () =>
    Effect.gen(function* () {
      const calls: Array<Call> = [];
      const reports: Array<string> = [];
      const asked: Array<ProviderAuthQuestion> = [];
      const answers = ["anthropic", "key:0", "https://api.example.com", "sk-ant-secret"];

      const manager = yield* makeManager(calls, {
        "integration.list": () => ({
          data: [
            {
              id: "zeta",
              name: "Zeta",
              methods: [{ type: "key", label: "API key" }],
              connections: [],
            },
            {
              id: "env-only",
              name: "Env Only",
              methods: [{ type: "env" }],
              connections: [],
            },
            {
              id: "anthropic",
              name: "Anthropic",
              methods: [
                {
                  type: "key",
                  label: "API key",
                  form: [
                    {
                      type: "string",
                      key: "baseUrl",
                      label: "Base URL",
                      optional: true,
                    },
                  ],
                },
                { type: "oauth", id: "oauth-1", label: "Claude Pro/Max" },
              ],
              connections: [{ id: "conn-1" }],
            },
          ],
        }),
      });

      yield* runOpenCodeSignIn({
        manager,
        cwd: "/tmp/project",
        report: (line) => Effect.sync(() => void reports.push(line)),
        ask: (question) =>
          Effect.sync(() => {
            asked.push(question);
            return answers.shift() ?? null;
          }),
        showCode: () => Effect.void,
        pollInterval: Duration.millis(5),
      });

      // Featured provider comes first, env-only integration is omitted.
      expect(asked[0]?.kind).toBe("choice");
      expect(asked[0]?.options?.map((option) => option.id)).toEqual(["anthropic", "zeta"]);
      expect(asked[0]?.options?.[0]?.configured).toBe(true);
      expect(asked[0]?.options?.[0]?.detail).toBe("API key or Sign in");
      // Method picker offers both key and oauth.
      expect(asked[1]?.kind).toBe("choice");
      // Form field prompt, then secret API key prompt.
      expect(asked[2]?.kind).toBe("text");
      expect(asked[3]?.kind).toBe("secret");

      const connectCall = calls.find((call) => call.method === "integration.connect.key");
      expect(connectCall?.input).toEqual({
        integrationID: "anthropic",
        location: { directory: "/tmp/project" },
        key: "sk-ant-secret",
        answer: { baseUrl: "https://api.example.com" },
      });
      expect(reports).toContain("Connected Anthropic.");
    }),
  );

  it.live("runs OAuth auto flow with device code display and polls until complete", () =>
    Effect.gen(function* () {
      const calls: Array<Call> = [];
      const shownCodes: Array<{ url: string; code: string; message: string | null }> = [];
      let polls = 0;

      const manager = yield* makeManager(calls, {
        "integration.list": () => ({
          data: [
            {
              id: "github-copilot",
              name: "GitHub Copilot",
              methods: [{ type: "oauth", id: "device", label: "GitHub device login" }],
              connections: [],
            },
          ],
        }),
        "integration.oauth.connect": () => ({
          data: {
            attemptID: "att_1",
            url: "https://github.com/login/device",
            instructions: "Enter code ABCD-1234 to authorize.",
            mode: "auto",
            time: { created: Date.now(), expires: Date.now() + 60_000 },
          },
        }),
        "integration.oauth.status": () => {
          polls += 1;
          return {
            data: polls >= 2 ? { status: "complete" } : { status: "pending" },
          };
        },
      });

      yield* runOpenCodeSignIn({
        manager,
        cwd: "/tmp/project",
        report: () => Effect.void,
        ask: () => Effect.succeed("github-copilot"),
        showCode: (request) => Effect.sync(() => void shownCodes.push(request)),
        pollInterval: Duration.millis(5),
      });

      expect(shownCodes).toEqual([
        {
          url: "https://github.com/login/device",
          code: "ABCD-1234",
          message: "Enter code ABCD-1234 to authorize.",
        },
      ]);
      expect(polls).toBe(2);
      expect(calls.some((call) => call.method === "integration.oauth.cancel")).toBe(false);
    }),
  );

  it.live("completes paste-code OAuth and cancels attempt if the user cancels the prompt", () =>
    Effect.gen(function* () {
      const calls: Array<Call> = [];
      const answers = ["openai", "code-xyz-999"];
      const manager = yield* makeManager(calls, {
        "integration.list": () => ({
          data: [
            {
              id: "openai",
              name: "OpenAI",
              methods: [{ type: "oauth", id: "pkce", label: "ChatGPT account" }],
              connections: [],
            },
          ],
        }),
        "integration.oauth.connect": () => ({
          data: {
            attemptID: "att_paste",
            url: "https://auth.openai.com/authorize",
            instructions: "Paste the code shown after signing in.",
            mode: "code",
            paste: true,
            time: { created: Date.now(), expires: Date.now() + 60_000 },
          },
        }),
      });

      yield* runOpenCodeSignIn({
        manager,
        cwd: "/tmp/project",
        report: () => Effect.void,
        ask: () => Effect.sync(() => answers.shift() ?? null),
        showCode: () => Effect.void,
        pollInterval: Duration.millis(5),
      });

      expect(calls.find((call) => call.method === "integration.oauth.complete")?.input).toEqual({
        integrationID: "openai",
        attemptID: "att_paste",
        location: { directory: "/tmp/project" },
        code: "code-xyz-999",
      });
      expect(calls.some((call) => call.method === "integration.oauth.cancel")).toBe(false);

      // Now cancel at the code prompt and confirm oauth.cancel runs.
      const cancelCalls: Array<Call> = [];
      const cancelAnswers: Array<string | null> = ["openai", null];
      const cancelManager = yield* makeManager(cancelCalls, {
        "integration.list": () => ({
          data: [
            {
              id: "openai",
              name: "OpenAI",
              methods: [{ type: "oauth", id: "pkce", label: "ChatGPT account" }],
              connections: [],
            },
          ],
        }),
        "integration.oauth.connect": () => ({
          data: {
            attemptID: "att_cancel",
            url: "https://auth.openai.com/authorize",
            instructions: "Paste code.",
            mode: "code",
            paste: true,
            time: { created: Date.now(), expires: Date.now() + 60_000 },
          },
        }),
      });

      const cancelResult = yield* runOpenCodeSignIn({
        manager: cancelManager,
        cwd: "/tmp/project",
        report: () => Effect.void,
        ask: () => Effect.sync(() => cancelAnswers.shift() ?? null),
        showCode: () => Effect.void,
        pollInterval: Duration.millis(5),
      }).pipe(Effect.result);

      expect(cancelResult._tag).toBe("Failure");
      expect(cancelCalls.find((call) => call.method === "integration.oauth.cancel")?.input).toEqual(
        {
          integrationID: "openai",
          attemptID: "att_cancel",
          location: { directory: "/tmp/project" },
        },
      );
    }),
  );

  it.live("cancels an in-flight OAuth poll when interrupted", () =>
    Effect.gen(function* () {
      const calls: Array<Call> = [];
      let statusChecked = false;
      const manager = yield* makeManager(calls, {
        "integration.list": () => ({
          data: [
            {
              id: "opencode",
              name: "OpenCode",
              methods: [{ type: "oauth", id: "go", label: "OpenCode Go" }],
              connections: [],
            },
          ],
        }),
        "integration.oauth.connect": () => ({
          data: {
            attemptID: "att_interrupt",
            url: "https://opencode.ai/auth",
            instructions: "Sign in in your browser.",
            mode: "auto",
            time: { created: Date.now(), expires: Date.now() + 60_000 },
          },
        }),
        "integration.oauth.status": () => {
          statusChecked = true;
          return { data: { status: "pending" } };
        },
      });

      const fiber = yield* Effect.forkChild(
        runOpenCodeSignIn({
          manager,
          cwd: "/tmp/project",
          report: () => Effect.void,
          ask: () => Effect.succeed("opencode"),
          showCode: () => Effect.void,
          pollInterval: Duration.millis(10),
        }),
      );

      while (!statusChecked) {
        yield* Effect.sleep(Duration.millis(5));
      }
      yield* Fiber.interrupt(fiber);

      expect(calls.find((call) => call.method === "integration.oauth.cancel")?.input).toEqual({
        integrationID: "opencode",
        attemptID: "att_interrupt",
        location: { directory: "/tmp/project" },
      });
    }),
  );

  it.live(
    "reports a clear error when the OpenCode server does not support integration sign-in",
    () =>
      Effect.gen(function* () {
        const calls: Array<Call> = [];
        const manager = yield* makeManager(calls, {
          "integration.list": () => {
            const error = new Error("Not Found") as Error & { cause: { status: number } };
            error.cause = { status: 404 };
            throw error;
          },
        });

        const result = yield* runOpenCodeSignIn({
          manager,
          cwd: "/tmp/project",
          report: () => Effect.void,
          ask: () => Effect.succeed(null),
          showCode: () => Effect.void,
        }).pipe(Effect.result);

        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(result.failure.message).toContain("does not support in-app sign-in");
        }
      }),
  );

  it.live("completes an auto+paste OAuth attempt when a loopback redirect URL is submitted", () =>
    Effect.gen(function* () {
      const calls: Array<Call> = [];
      let completed = false;
      let redirectCompleter:
        | ((url: string) => Effect.Effect<void, { readonly message: string }>)
        | undefined;
      const manager = yield* makeManager(calls, {
        "integration.list": () => ({
          data: [
            {
              id: "openai",
              name: "OpenAI",
              methods: [{ type: "oauth", id: "chatgpt", label: "ChatGPT" }],
              connections: [],
            },
          ],
        }),
        "integration.oauth.connect": () => ({
          data: {
            attemptID: "att_loopback",
            url: "https://auth.openai.com/oauth/authorize?redirect_uri=http://127.0.0.1:1455/callback",
            instructions: "Complete sign-in in your browser.",
            mode: "auto",
            paste: true,
            time: { created: Date.now(), expires: Date.now() + 60_000 },
          },
        }),
        "integration.oauth.complete": () => {
          completed = true;
        },
        "integration.oauth.status": () => ({
          data: completed ? { status: "complete" } : { status: "pending" },
        }),
      });

      const fiber = yield* Effect.forkChild(
        runOpenCodeSignIn({
          manager,
          cwd: "/tmp/project",
          report: () => Effect.void,
          ask: () => Effect.succeed("openai"),
          showCode: () => Effect.void,
          registerRedirectCompleter: (completer) => {
            redirectCompleter = completer;
          },
          pollInterval: Duration.millis(5),
        }),
      );

      while (!redirectCompleter) {
        yield* Effect.sleep(Duration.millis(5));
      }
      yield* redirectCompleter("http://127.0.0.1:1455/callback?code=abc&state=xyz");
      yield* Fiber.join(fiber);

      expect(calls.find((call) => call.method === "integration.oauth.complete")?.input).toEqual({
        integrationID: "openai",
        attemptID: "att_loopback",
        location: { directory: "/tmp/project" },
        code: "http://127.0.0.1:1455/callback?code=abc&state=xyz",
      });
      // Finalizer clears the completer once the flow ends.
      expect(redirectCompleter).toBeUndefined();
    }),
  );

  it.live(
    "evaluates SDK eq/neq form conditions, collects multi-item multiselect, and omits location for remote servers",
    () =>
      Effect.gen(function* () {
        const calls: Array<Call> = [];
        const asked: Array<ProviderAuthQuestion> = [];
        const answers = [
          "custom-cloud",
          "token",
          "scope-a",
          "scope-b",
          "__opencode_multiselect_done__",
          "secret-key-123",
        ];

        const manager = yield* makeManager(calls, {
          "integration.list": () => ({
            data: [
              {
                id: "custom-cloud",
                name: "Custom Cloud",
                methods: [
                  {
                    type: "key",
                    label: "API key",
                    form: [
                      {
                        type: "string",
                        key: "mode",
                        title: "Auth mode",
                        options: [
                          { value: "token", label: "Token" },
                          { value: "iam", label: "IAM" },
                        ],
                      },
                      {
                        type: "string",
                        key: "iamRole",
                        title: "IAM role",
                        required: true,
                        when: [{ key: "mode", op: "eq", value: "iam" }],
                      },
                      {
                        type: "multiselect",
                        key: "scopes",
                        title: "Scopes",
                        minItems: 2,
                        when: [{ key: "mode", op: "neq", value: "iam" }],
                        options: [
                          { value: "scope-a", label: "Scope A" },
                          { value: "scope-b", label: "Scope B" },
                          { value: "scope-c", label: "Scope C" },
                        ],
                      },
                    ],
                  },
                ],
                connections: [],
              },
            ],
          }),
        });

        yield* runOpenCodeSignIn({
          manager,
          report: () => Effect.void,
          ask: (question) =>
            Effect.sync(() => {
              asked.push(question);
              return answers.shift() ?? null;
            }),
          showCode: () => Effect.void,
        });

        // `iamRole` was skipped because `mode === "token"` failed `op: "eq", value: "iam"`.
        expect(asked.some((question) => question.message === "IAM role")).toBe(false);
        // Remote server (no `cwd`) omits `location` from integration calls.
        expect(calls.find((call) => call.method === "integration.list")?.input).toEqual({});
        expect(calls.find((call) => call.method === "integration.connect.key")?.input).toEqual({
          integrationID: "custom-cloud",
          key: "secret-key-123",
          answer: {
            mode: "token",
            scopes: ["scope-a", "scope-b"],
          },
        });
      }),
  );
});
