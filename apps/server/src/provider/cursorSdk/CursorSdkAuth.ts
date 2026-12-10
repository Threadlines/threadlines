/**
 * Browser OAuth sign-in and sign-out flows for a Cursor SDK provider instance.
 *
 * Drives `Cursor.auth.login({ openBrowser: false, onLoginUrl })` and
 * `Cursor.auth.logout()` inside the instance's managed Node worker. Because
 * the login URL is delivered through `ProviderInstanceAuthFlows.requestPage`
 * and `report`, sign-in works cleanly from desktop, web, and phone clients
 * without spawning a terminal or CLI binary.
 *
 * @module provider/cursorSdk/CursorSdkAuth
 */
import { CursorSettings, type ProviderInstanceEnvironment } from "@threadlines/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { ProviderInstanceAuthFlows } from "../ProviderDriver.ts";
import { providerInstanceEnvironmentKey } from "../ProviderInstanceEnvironment.ts";
import type { CursorSdkWorkerClientShape } from "./CursorSdkWorkerClient.ts";

const SIGN_IN_TIMEOUT = Duration.minutes(10);
const SIGN_OUT_TIMEOUT = Duration.seconds(30);
const decodeCursorSettingsOption = Schema.decodeUnknownOption(CursorSettings);

const failure = (message: string) => ({ message });

const authConfigKey = (
  settings: CursorSettings,
  environment: ProviderInstanceEnvironment | undefined,
) => JSON.stringify([settings.apiEndpoint.trim(), providerInstanceEnvironmentKey(environment)]);

function friendlyLoginError(message: string): string {
  const lower = message.toLowerCase();
  if (lower.includes("abort") || lower.includes("cancel")) {
    return "Sign-in was cancelled.";
  }
  if (lower.includes("timed out") || lower.includes("timeout")) {
    return "Sign-in timed out after 10 minutes. Try again.";
  }
  return message || "Sign-in failed.";
}

export function makeCursorSdkAuthFlows(input: {
  readonly label: string;
  readonly settings: CursorSettings;
  readonly environment: ProviderInstanceEnvironment | undefined;
  readonly worker: CursorSdkWorkerClientShape;
  readonly onAuthChanged: Effect.Effect<void>;
}): ProviderInstanceAuthFlows {
  const builtKey = authConfigKey(input.settings, input.environment);

  return {
    flows: ["login", "logout"],
    describe: (flow) =>
      flow === "logout" ? `Sign out of ${input.label}` : `Sign in with ${input.label}`,
    builtFrom: (entry) => {
      const decoded = decodeCursorSettingsOption(entry.config ?? {});
      return Option.isSome(decoded) && authConfigKey(decoded.value, entry.environment) === builtKey;
    },
    completeRedirect: () => Effect.void,
    run: ({ flow, report, requestPage }) => {
      if (flow === "logout") {
        return Effect.gen(function* () {
          yield* report(`Signing out of ${input.label}…`);
          yield* input.worker
            .request("auth.logout", {}, { timeout: SIGN_OUT_TIMEOUT, keepWarm: false })
            .pipe(
              Effect.mapError((err) =>
                failure(err.message || `Could not sign out of ${input.label}.`),
              ),
            );
          yield* input.onAuthChanged;
          yield* report(`Signed out of ${input.label}.`);
        });
      }

      if (flow !== "login") {
        return Effect.fail(failure(`Unsupported sign-in flow '${flow}'.`));
      }

      return Effect.scoped(
        Effect.gen(function* () {
          yield* report(`Starting ${input.label} sign-in…`);
          const sub = yield* input.worker.subscribeEvents;
          let activeLoginRequestId: string | undefined;
          let handledUrl = false;

          const urlListener = yield* Stream.fromSubscription(sub).pipe(
            Stream.runForEach((event) =>
              Effect.gen(function* () {
                if (event.type !== "auth.login.url") return;
                if (activeLoginRequestId && event.loginRequestId !== activeLoginRequestId) return;
                if (handledUrl) return;
                handledUrl = true;
                yield* report(event.url);
                yield* report("Finish signing in in your browser to authorize Threadlines.");
                // Ask the client to open the URL; ignore cancel return here because
                // stopping the auth session interrupts this effect and cancels the worker login.
                yield* requestPage({
                  url: event.url,
                  message: `Open your browser to sign in to ${input.label}.`,
                }).pipe(Effect.ignore);
              }),
            ),
            Effect.forkScoped,
          );

          const loginEffect = input.worker
            .request(
              "auth.login",
              { apiKeyName: "Threadlines" },
              {
                timeout: SIGN_IN_TIMEOUT,
                onRequestId: (requestId) => {
                  activeLoginRequestId = requestId;
                },
              },
            )
            .pipe(
              Effect.onInterrupt(() =>
                activeLoginRequestId
                  ? input.worker
                      .request(
                        "auth.login.cancel",
                        { loginRequestId: activeLoginRequestId },
                        { timeout: Duration.seconds(5) },
                      )
                      .pipe(Effect.ignore)
                  : Effect.void,
              ),
              Effect.mapError((err) => failure(friendlyLoginError(err.message))),
            );

          const result = yield* loginEffect;
          yield* Fiber.interrupt(urlListener).pipe(Effect.ignore);
          yield* input.onAuthChanged;
          yield* report(result.email ? `Signed in as ${result.email}.` : "Signed in.");
        }),
      );
    },
  };
}
