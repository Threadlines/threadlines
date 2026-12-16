import { it } from "@effect/vitest";
import { expect } from "vite-plus/test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Queue from "effect/Queue";
import { museCompletion, museCompletionArgs } from "../../textGeneration/MuseTextGeneration.ts";
import { museSignIn } from "./MuseSignIn.ts";
import { MuseHostError, type MuseHost, type MuseNotification } from "./MuseHost.ts";

const missing = new MuseHostError({ operation: "test", detail: "Method not found", code: -32601 });
const title = {
  operation: "generateThreadTitle",
  modelSelection: { model: "default" },
  cwd: "/",
  prompt: "title",
} as const;
const setup = (error?: MuseHostError, version = "1.5.0", allowApiKeyBilling = true) =>
  Effect.gen(function* () {
    const calls = yield* Queue.unbounded<{
      method: string;
      params: Record<string, unknown> | undefined;
    }>();
    const exit = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<MuseNotification>();
    const host: MuseHost = {
      initialize: {
        serverVersion: version,
        experimentalApi: true,
        grantedCapabilities: [],
        museHome: undefined,
        platformOs: undefined,
        sandboxAvailability: undefined,
        sessionDurability: undefined,
      },
      request: (method, params) =>
        Effect.gen(function* () {
          yield* Queue.offer(calls, { method, params });
          if (error) return yield* error;
          if (method === "account/loginStart" && params?.type === "deviceCode")
            return { verificationUrl: "https://example.com", userCode: "ABC" };
          return {};
        }),
      command: (method, params, opts) =>
        Effect.gen(function* () {
          yield* Queue.offer(calls, { method, params: { ...params, commandId: opts?.commandId } });
          if (error) return yield* error;
          return { status: "accepted", commandId: opts?.commandId };
        }),
      mintCommandId: () => "command",
      notifications: Stream.fromQueue(events),
      serverRequests: Stream.empty,
      exited: Deferred.await(exit).pipe(Effect.as({ kind: "clean" as const })),
      hasExited: Effect.succeed(false),
      stderrTail: () => "",
    };
    const questions: string[] = [];
    const auth = museSignIn({
      allowApiKeyBilling,
      binaryPath: () => "muse",
      environment: {},
      version: Effect.succeed(version),
      start: Effect.succeed(host),
      refresh: Effect.void,
    });
    const login = (type: "apiKey" | "deviceCode" | "logout") =>
      auth.run({
        flow: type === "logout" ? "logout" : "login",
        ask: (q) => {
          questions.push(q.kind);
          if (q.kind === "secret") return Effect.succeed("test-secret");
          return Effect.succeed(q.options?.find((option) => option.id === type)?.id ?? null);
        },
        requestPage: () => Effect.succeed(false),
        report: () => Effect.void,
        showCode: (params) =>
          Queue.offer(calls, { method: "showCode", params }).pipe(Effect.asVoid),
      });
    const notify = (method: string, params: Record<string, unknown>) =>
      Queue.offer(events, { method, params });
    return {
      exit: Deferred.succeed(exit, undefined),
      auth,
      questions,
      host,
      login,
      notify,
      next: Queue.take(calls),
    };
  });

it.effect("matches completion notifications by command id and never sends a model", () =>
  Effect.gen(function* () {
    const { host, notify, next } = yield* setup();
    yield* notify("model/completed", { commandId: "other", outcome: "failed" });
    yield* notify("model/completed", {
      commandId: "command",
      outcome: "completed",
      text: "answer",
    });
    expect(yield* museCompletion(host, title)).toBe("answer");
    expect(yield* next).toEqual({
      method: "model/complete",
      params: {
        commandId: "command",
        messages: [{ role: "user", text: "title" }],
        maxTokens: 1024,
      },
    });
  }),
);

it.effect(
  "leaves longer output, custom models, explicit effort and older hosts to session generation",
  () =>
    Effect.gen(function* () {
      expect(museCompletionArgs(title, "default")).toEqual([
        "--provider",
        "meta",
        "--model",
        "default",
      ]);
      expect(museCompletionArgs(title, undefined)).toBeUndefined();
      expect(
        museCompletionArgs({ ...title, operation: "generatePrContent" }, "default"),
      ).toBeUndefined();
      expect(museCompletionArgs(title, "different")).toBeUndefined();
      expect(
        museCompletionArgs(
          {
            ...title,
            modelSelection: {
              model: "default",
              options: [{ id: "reasoningEffort", value: "high" }],
            },
          },
          "default",
        ),
      ).toBeUndefined();
      expect(yield* museCompletion((yield* setup(missing)).host, title)).toBeUndefined();
    }),
);

it.effect("returns a failed completion without retrying it as a session", () =>
  Effect.gen(function* () {
    const { host, notify } = yield* setup();
    yield* notify("model/completed", {
      commandId: "command",
      outcome: "failed",
      message: "no quota",
    });
    expect(yield* Effect.flip(museCompletion(host, title))).toMatchObject({ detail: "no quota" });
  }),
);

it.effect("cancels the same completion on interruption and timeout", () =>
  Effect.gen(function* () {
    for (const timeout of [true, false]) {
      const { host, next } = yield* setup();
      const fiber = yield* Effect.forkChild(museCompletion(host, title));
      yield* next;
      if (timeout) {
        yield* TestClock.adjust("51 seconds");
        expect(yield* Effect.flip(Fiber.join(fiber))).toMatchObject({
          detail: expect.stringContaining("time"),
        });
      } else yield* Fiber.interrupt(fiber);
      expect(yield* next).toEqual({ method: "model/cancel", params: { commandId: "command" } });
    }
  }),
);

it.effect("starts device sign-in directly unless API key billing is enabled", () =>
  Effect.gen(function* () {
    for (const allowApiKeyBilling of [false, true]) {
      const { login, notify, next, questions } = yield* setup(
        undefined,
        "1.5.0",
        allowApiKeyBilling,
      );
      const fiber = yield* Effect.forkChild(login("apiKey"));
      expect(yield* next).toMatchObject({
        method: "account/loginStart",
        params: { type: allowApiKeyBilling ? "apiKey" : "deviceCode" },
      });
      expect(questions).toEqual(allowApiKeyBilling ? ["choice", "secret"] : []);
      if (!allowApiKeyBilling) {
        expect((yield* next).method).toBe("showCode");
        yield* notify("account/loginCompleted", { outcome: "granted" });
      }
      yield* Fiber.join(fiber);
    }
  }),
);

it.effect("shows the device code and waits for the terminal outcome", () =>
  Effect.gen(function* () {
    for (const outcome of ["granted", "denied", "expired", "cancelled"]) {
      const { login, notify, next } = yield* setup();
      const fiber = yield* Effect.forkChild(login("deviceCode"));
      expect(yield* next).toMatchObject({
        method: "account/loginStart",
        params: { type: "deviceCode" },
      });
      expect(yield* next).toMatchObject({
        method: "showCode",
        params: { url: "https://example.com", code: "ABC" },
      });
      yield* notify("account/changed", { state: "accountLogin" });
      yield* notify("account/loginCompleted", { outcome, message: "denied" });
      if (outcome === "granted") yield* Fiber.join(fiber);
      else expect(yield* Effect.flip(Fiber.join(fiber))).toEqual({ message: "denied" });
    }
  }),
);

it.effect("cancels a pending login on interruption", () =>
  Effect.gen(function* () {
    const { login, next } = yield* setup();
    const fiber = yield* Effect.forkChild(login("deviceCode"));
    yield* next;
    yield* next;
    yield* Fiber.interrupt(fiber);
    expect((yield* next).method).toBe("account/loginCancel");
  }),
);

it.effect("stores an API key synchronously, signs out and hides secret-bearing errors", () =>
  Effect.gen(function* () {
    const { login, next } = yield* setup();
    yield* login("apiKey");
    expect(yield* next).toEqual({
      method: "account/loginStart",
      params: { type: "apiKey", apiKey: "test-secret" },
    });
    yield* login("logout");
    expect((yield* next).method).toBe("account/logout");
    const failed = yield* setup(
      new MuseHostError({ operation: "account/loginStart", detail: "test-secret" }),
    );
    expect(JSON.stringify(yield* Effect.flip(failed.login("apiKey")))).not.toContain("test-secret");
  }),
);

it.effect("falls back to the terminal for old Muse, older clients and missing methods", () =>
  Effect.gen(function* () {
    const { auth, login } = yield* setup(missing);
    const command = (questions: boolean) => auth.terminalCommand!("login", { questions });
    expect(yield* command(true)).toBeUndefined();
    expect(yield* command(false)).toMatchObject({ args: ["login"] });
    yield* Effect.flip(login("deviceCode"));
    expect(yield* command(true)).toMatchObject({ args: ["login"] });
    const old = yield* setup(undefined, "1.4.28");
    expect(yield* old.auth.terminalCommand!("logout", { questions: true })).toMatchObject({
      args: ["logout"],
    });
  }),
);

it.effect("fails device sign-in if the host exits before completion", () =>
  Effect.gen(function* () {
    const { login, next, exit } = yield* setup();
    const fiber = yield* Effect.forkChild(login("deviceCode"));
    yield* next;
    yield* next;
    yield* exit;
    expect(yield* Effect.flip(Fiber.join(fiber))).toMatchObject({
      message: "Muse Code closed during sign-in.",
    });
  }),
);

it.effect("cancels an unacknowledged command on a host timeout", () =>
  Effect.gen(function* () {
    const { host, next } = yield* setup(
      new MuseHostError({ operation: "model/complete", kind: "timeout", detail: "timeout" }),
    );
    yield* Effect.flip(museCompletion(host, title));
    yield* next;
    expect((yield* next).method).toBe("model/cancel");
  }),
);
