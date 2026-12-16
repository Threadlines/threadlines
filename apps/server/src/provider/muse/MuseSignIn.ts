import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type { ProviderInstanceAuthFlows } from "../ProviderDriver.ts";
import { museMethodUnavailable, type MuseHost, type MuseHostError } from "./MuseHost.ts";
import { supportsMuse15 } from "./MuseBinary.ts";
import type * as Scope from "effect/Scope";

export function museSignIn(options: {
  readonly binaryPath: () => string;
  readonly allowApiKeyBilling: boolean;
  readonly environment: NodeJS.ProcessEnv;
  readonly version: Effect.Effect<string | null | undefined>;
  readonly start: Effect.Effect<MuseHost, MuseHostError, Scope.Scope>;
  readonly refresh: Effect.Effect<void>;
}): ProviderInstanceAuthFlows {
  let unsupportedVersion: string | undefined;
  return {
    flows: ["login", "logout"],
    describe: (flow) => (flow === "logout" ? "Sign out of Muse Code" : "Sign in to Muse Code"),
    completeRedirect: () => Effect.fail({ message: "Muse Code does not use a redirect." }),
    terminalCommand: (flow, client) =>
      Effect.gen(function* () {
        const version = yield* options.version;
        if (
          supportsMuse15(version) &&
          version !== unsupportedVersion &&
          (flow === "logout" || client.questions)
        )
          return undefined;
        const action = flow === "logout" ? "logout" : "login";
        return {
          file: options.binaryPath(),
          args: [action],
          display: `muse ${action}`,
          env: options.environment,
          finished: () => options.refresh,
        };
      }),
    run: ({ flow, ask, showCode }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const type =
            flow === "logout"
              ? "logout"
              : !options.allowApiKeyBilling
                ? "deviceCode"
                : yield* ask({
                    kind: "choice",
                    message: "How do you want to sign in to Muse Code?",
                    options: [
                      { id: "deviceCode", label: "Meta account" },
                      { id: "apiKey", label: "API key", detail: "Meta bills API keys per use." },
                    ],
                  });
          if (flow !== "logout" && type !== "deviceCode" && type !== "apiKey")
            return yield* Effect.fail({ message: "Sign-in cancelled." });
          const key =
            type === "apiKey"
              ? (yield* ask({ kind: "secret", message: "Enter your Muse API key." }))?.trim()
              : undefined;
          if (type === "apiKey" && !key)
            return yield* Effect.fail({ message: "Sign-in cancelled." });
          const host = yield* options.start;
          const unavailable = Effect.gen(function* () {
            unsupportedVersion = (yield* options.version) ?? undefined;
            return yield* Effect.fail({
              message:
                "This Muse Code host does not support account changes. Try again to use the terminal.",
            });
          });
          if (!host.initialize.experimentalApi) return yield* unavailable;
          if (type === "logout") {
            yield* host
              .request("account/logout")
              .pipe(Effect.catchIf(museMethodUnavailable, () => unavailable));
            return;
          }
          const login = host
            .request("account/loginStart", { type, ...(key ? { apiKey: key } : {}) })
            .pipe(Effect.catchIf(museMethodUnavailable, () => unavailable));
          if (type === "apiKey") {
            // Never forward a host error that might quote the credential.
            yield* login.pipe(
              Effect.mapError((error) =>
                "_tag" in error ? { message: "Muse Code could not store the API key." } : error,
              ),
            );
            return;
          }
          let pending = true;
          yield* Effect.gen(function* () {
            const { verificationUrl, userCode } = yield* login;
            if (
              typeof verificationUrl !== "string" ||
              !/^https:\/\//iu.test(verificationUrl) ||
              typeof userCode !== "string" ||
              !userCode.trim()
            ) {
              return yield* Effect.fail({
                message: "Muse Code returned an invalid sign-in code or address.",
              });
            }
            yield* showCode({ url: verificationUrl, code: userCode, message: null });
            const result = yield* host.notifications.pipe(
              Stream.filter((n) => n.method === "account/loginCompleted"),
              Stream.runHead,
              Effect.raceFirst(host.exited.pipe(Effect.as(Option.none()))),
            );
            if (Option.isNone(result))
              return yield* Effect.fail({ message: "Muse Code closed during sign-in." });
            pending = false;
            const { outcome, message } = result.value.params;
            if (outcome !== "granted")
              return yield* Effect.fail({
                message: typeof message === "string" ? message : "Muse Code did not grant sign-in.",
              });
          }).pipe(
            Effect.ensuring(
              Effect.suspend(() =>
                pending
                  ? host
                      .request("account/loginCancel", {}, { timeout: Duration.seconds(2) })
                      .pipe(Effect.ignore)
                  : Effect.void,
              ),
            ),
          );
        }),
      ).pipe(Effect.tap(() => options.refresh)),
  };
}
