/**
 * MuseTextGeneration — commit messages, PR text, branch names and thread
 * titles through Muse Code.
 *
 * Each request runs on a throwaway host that can do nothing but
 * answer: no session log (it never shows in the user's Muse history), no
 * shell, no file writes, and every approval denied. The host takes the
 * user's data-sharing choice like any other, since the prompt carries the
 * user's text.
 *
 * @module textGeneration/MuseTextGeneration
 */
import { TextGenerationError } from "@threadlines/contracts";
import { getModelSelectionStringOptionValue } from "@threadlines/shared/model";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import { museMethodUnavailable, startMuseHost, type MuseHost } from "../provider/muse/MuseHost.ts";
import {
  describeMuseBillingRefusal,
  museBillingRefusal,
  museHostProfile,
  museWorkspaceRoot,
} from "../provider/muse/MuseLaunch.ts";
import {
  MuseAccountState,
  MuseItemEvent,
  MuseSessionClosed,
  museSessionClosedMessage,
  MuseTokenUsageEvent,
  MuseTurnCompleted,
  museTurnSucceeded,
} from "../provider/muse/MuseProtocol.ts";
import {
  TokenUsageTelemetry,
  tokenTotalsFromInclusiveInput,
} from "../telemetry/TokenUsageTelemetry.ts";
import type { ProviderInstanceEnvironment } from "@threadlines/contracts";
import { museTurnErrorMessage } from "../provider/Layers/MuseAdapter.ts";
import {
  makeTextGenerationFromText,
  type TextGenerationRequest,
} from "./TextGenerationFromText.ts";

const GENERATION_TIMEOUT = Duration.seconds(180);
const decodeItemEvent = Schema.decodeUnknownOption(MuseItemEvent);
const decodeClosed = Schema.decodeUnknownOption(MuseSessionClosed);
const decodeCompleted = Schema.decodeUnknownOption(MuseTurnCompleted);
const decodeAccount = Schema.decodeUnknownOption(MuseAccountState);
const decodeTokenUsage = Schema.decodeUnknownOption(MuseTokenUsageEvent);

// The catalog default can differ from the configured startup model. Pin it
// on the utility host because model/complete has no model parameter.
export function museCompletionArgs(input: TextGenerationRequest, defaultModel: string | undefined) {
  if (
    !defaultModel ||
    input.modelSelection.model !== defaultModel ||
    (input.operation !== "generateBranchName" && input.operation !== "generateThreadTitle") ||
    getModelSelectionStringOptionValue(input.modelSelection as never, "reasoningEffort")
  )
    return undefined;
  return ["--provider", "meta", "--model", defaultModel];
}

export const museCompletion = (
  host: MuseHost,
  input: TextGenerationRequest,
  providedTelemetry?: Option.Option<typeof TokenUsageTelemetry.Service>,
) =>
  Effect.gen(function* () {
    const tokenTelemetry = providedTelemetry ?? (yield* Effect.serviceOption(TokenUsageTelemetry));
    const consentSnapshot = Option.isSome(tokenTelemetry)
      ? tokenTelemetry.value.captureConsent()
      : null;
    const commandId = host.mintCommandId();
    const failure = (detail: string) =>
      new TextGenerationError({ operation: input.operation, detail });
    const cancel = host
      .request("model/cancel", { commandId }, { timeout: Duration.seconds(2) })
      .pipe(Effect.ignore);
    return yield* Effect.gen(function* () {
      const ack = yield* host
        .command(
          "model/complete",
          { messages: [{ role: "user", text: input.prompt }], maxTokens: 1024 },
          { commandId, timeout: Duration.seconds(55) },
        )
        .pipe(
          Effect.tapError((error) => (error.kind === "timeout" ? cancel : Effect.void)),
          Effect.catchIf(museMethodUnavailable, () => Effect.succeed(undefined)),
          Effect.mapError((error) => failure(error.detail)),
        );
      if (!ack) return undefined;
      if (ack.status !== "accepted" || ack.commandId !== commandId)
        return yield* failure("Muse Code returned an invalid completion receipt.");
      const result = yield* host.notifications.pipe(
        Stream.filter((n) => n.method === "model/completed" && n.params.commandId === commandId),
        Stream.runHead,
        Effect.raceFirst(host.exited.pipe(Effect.as(Option.none()))),
      );
      if (Option.isNone(result))
        return yield* failure("Muse Code closed before completing the request.");
      const { outcome, text, message, modelId, usage } = result.value.params;
      if (
        outcome === "completed" &&
        Option.isSome(tokenTelemetry) &&
        usage &&
        typeof usage === "object" &&
        !Array.isArray(usage)
      ) {
        const raw = usage as Record<string, unknown>;
        const totals = tokenTotalsFromInclusiveInput({
          inputTokens: raw.inputTokens,
          cachedInputTokens: raw.cacheReadTokens ?? raw.cachedTokens,
          cacheCreationTokens: raw.cacheWriteTokens,
          outputTokens: raw.outputTokens,
          reasoningTokens: raw.reasoningTokens,
        });
        if (totals !== null) {
          tokenTelemetry.value.record(
            {
              provider: "muse",
              model:
                typeof modelId === "string" && modelId.length > 0
                  ? modelId
                  : input.modelSelection.model,
              totals,
            },
            consentSnapshot,
          );
        }
      }
      if (outcome === "completed" && typeof text === "string") return text;
      if (outcome === "failed" && message === "this host has no default model") return undefined;
      return yield* failure(
        typeof message === "string"
          ? message
          : `Muse Code completion ended with ${String(outcome)}.`,
      );
    }).pipe(
      Effect.onInterrupt(() => cancel),
      Effect.timeoutOrElse({
        duration: Duration.seconds(50),
        orElse: () => Effect.fail(failure("Muse Code did not answer in time.")),
      }),
    );
  });

export interface MuseTextGenerationOptions {
  readonly binaryPath: () => string;
  readonly completionModel: () => string | undefined;
  readonly environment: NodeJS.ProcessEnv;
  readonly instanceEnvironment: ProviderInstanceEnvironment | undefined;
  readonly allowApiKeyBilling: boolean;
  readonly readContributorMode: Effect.Effect<boolean | undefined>;
}

export const makeMuseTextGeneration = (options: MuseTextGenerationOptions) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const tokenTelemetry = yield* Effect.serviceOption(TokenUsageTelemetry);

    const generateText = (input: TextGenerationRequest) =>
      Effect.scoped(
        Effect.gen(function* () {
          const failure = (detail: string, cause?: unknown) =>
            new TextGenerationError({
              operation: input.operation,
              detail,
              ...(cause !== undefined ? { cause } : {}),
            });
          const directory = yield* fileSystem
            .realPath(input.cwd)
            .pipe(Effect.orElseSucceed(() => input.cwd));
          const profile = museHostProfile({
            purpose: "utility",
            runtimeMode: "approval-required",
            contributorMode: yield* options.readContributorMode,
            sandboxAvailable: undefined,
          });
          const completionArgs = museCompletionArgs(input, options.completionModel());
          const host = yield* startMuseHost({
            binaryPath: options.binaryPath(),
            args: [...profile.args, "--disable-request-user-input", ...(completionArgs ?? [])],
            environment: options.environment,
            cwd: directory,
            experimentalApi: true,
          }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.mapError((error) => failure(error.detail, error)),
          );
          if (!options.allowApiKeyBilling) {
            const accountState = host.initialize.experimentalApi
              ? yield* host.request("account/read", {}).pipe(
                  Effect.map((raw) => Option.getOrUndefined(decodeAccount(raw))?.state),
                  Effect.orElseSucceed(() => undefined),
                )
              : undefined;
            const refusal = museBillingRefusal({
              allowApiKeyBilling: options.allowApiKeyBilling,
              accountState,
              instanceEnvironment: options.instanceEnvironment,
            });
            if (refusal) return yield* failure(describeMuseBillingRefusal(refusal));
          }
          const completion = completionArgs
            ? yield* museCompletion(host, input, tokenTelemetry)
            : undefined;
          if (completion !== undefined) return completion;
          const started = yield* host
            .command("session/start", {
              workspaceRoot: museWorkspaceRoot(directory),
              providerId: "meta",
              approvalMode: profile.approvalMode,
              modelId: input.modelSelection.model,
            })
            .pipe(Effect.mapError((error) => failure(error.detail, error)));
          const session = started.session as { readonly sessionId?: unknown } | undefined;
          const sessionId = typeof session?.sessionId === "string" ? session.sessionId : undefined;
          if (!sessionId) return yield* failure("Muse Code did not open a session.");
          const turnId = host.mintCommandId();
          const consentSnapshot = Option.isSome(tokenTelemetry)
            ? tokenTelemetry.value.captureConsent()
            : null;
          const done = yield* Deferred.make<string, TextGenerationError>();
          let finalText = "";
          yield* host.notifications.pipe(
            Stream.runForEach((notification) =>
              Effect.gen(function* () {
                if (notification.params.sessionId !== sessionId) return;
                if (notification.method === "session/tokenUsage") {
                  const usage = decodeTokenUsage(notification.params);
                  if (Option.isSome(usage) && Option.isSome(tokenTelemetry)) {
                    const raw = usage.value.usage;
                    const prompt = Math.round(usage.value.promptTokens ?? raw.inputTokens ?? 0);
                    const totals = tokenTotalsFromInclusiveInput({
                      inputTokens: prompt,
                      cachedInputTokens: raw.cacheReadTokens ?? raw.cachedTokens,
                      cacheCreationTokens: raw.cacheWriteTokens,
                      outputTokens: raw.outputTokens,
                      reasoningTokens: raw.reasoningTokens,
                    });
                    if (totals !== null) {
                      tokenTelemetry.value.record(
                        {
                          provider: "muse",
                          model: usage.value.modelId ?? input.modelSelection.model,
                          totals,
                        },
                        consentSnapshot,
                      );
                    }
                  }
                } else if (notification.method === "item/completed") {
                  const event = decodeItemEvent(notification.params);
                  if (
                    Option.isSome(event) &&
                    event.value.item.kind === "agentMessage" &&
                    event.value.item.turnId === turnId &&
                    event.value.item.text?.trim()
                  ) {
                    finalText = event.value.item.text;
                  }
                } else if (notification.method === "session/closed") {
                  const closed = decodeClosed(notification.params);
                  if (Option.isSome(closed)) {
                    yield* Deferred.fail(
                      done,
                      failure(museSessionClosedMessage(closed.value.reason)),
                    );
                  }
                } else if (notification.method === "turn/completed") {
                  const completed = decodeCompleted(notification.params);
                  if (Option.isNone(completed) || completed.value.turnId !== turnId) return;
                  if (museTurnSucceeded(completed.value)) {
                    yield* Deferred.succeed(done, finalText);
                  } else {
                    yield* Deferred.fail(done, failure(museTurnErrorMessage(completed.value)));
                  }
                }
              }),
            ),
            Effect.forkScoped,
          );
          const effort =
            getModelSelectionStringOptionValue(input.modelSelection as never, "reasoningEffort") ??
            (input.operation === "generateThreadTitle" || input.operation === "generateBranchName"
              ? "low"
              : undefined);
          yield* host
            .command(
              "turn/start",
              {
                sessionId,
                input: [{ type: "text", text: input.prompt }],
                ...(effort ? { reasoningEffort: effort } : {}),
              },
              { commandId: turnId },
            )
            .pipe(Effect.mapError((error) => failure(error.detail, error)));
          const text = yield* Deferred.await(done).pipe(
            Effect.timeoutOption(GENERATION_TIMEOUT),
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.fail(failure("Muse Code did not answer in time.")),
                onSome: Effect.succeed,
              }),
            ),
          );
          return text;
        }),
      );

    return makeTextGenerationFromText({ label: "Muse Code", generateText });
  });
