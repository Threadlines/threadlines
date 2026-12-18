/**
 * OpenCodeTextGeneration — commit messages, PR text, branch names and thread
 * titles through OpenCode 2.
 *
 * Uses OpenCode's stateless `experimental.generate.text` endpoint (one HTTP
 * call, no session created or removed). Falls back to a throwaway session
 * (`session.create` -> `session.generate` -> `session.remove`) when talking
 * to an older OpenCode server without the endpoint or when the requested model
 * or provider is only configured in the project's directory.
 *
 * @module textGeneration/OpenCodeTextGeneration
 */
import { ProviderDriverKind, TextGenerationError } from "@threadlines/contracts";
import { getModelSelectionStringOptionValue } from "@threadlines/shared/model";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import {
  type OpenCodeClient,
  OpenCodeError,
  openCodeErrorClientReason,
  openCodeErrorStatus,
  openCodeErrorTag,
  openCodeModelSlug,
  parseOpenCodeModelSlug,
  runOpenCode,
} from "../provider/opencode/OpenCodeClient.ts";
import type { OpenCodeTokens } from "../provider/opencode/OpenCodeEvents.ts";
import type { OpenCodeServerManagerShape } from "../provider/opencode/OpenCodeServerManager.ts";
import {
  TokenUsageTelemetry,
  tokenTotalsFromDisjointInput,
} from "../telemetry/TokenUsageTelemetry.ts";
import {
  makeTextGenerationFromText,
  REVIEW_GENERATION_TIMEOUT_MS,
  type TextGenerationRequest,
} from "./TextGenerationFromText.ts";

const OPENCODE_TEXT_GENERATION_TIMEOUT_MS = 180_000;
const OPENCODE_PROVIDER = ProviderDriverKind.make("opencode");

function readOpenCodeTokens(value: unknown): OpenCodeTokens | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.input !== "number" || typeof record.output !== "number") return undefined;
  return record as unknown as OpenCodeTokens;
}

function shouldFallbackToSessionGenerate(error: OpenCodeError): boolean {
  const status = openCodeErrorStatus(error);
  if (status === 404 || status === 405 || status === 501) return true;
  const tag = openCodeErrorTag(error);
  if (tag !== undefined) {
    return (
      tag === "ModelNotFoundError" ||
      tag === "ProviderNotFoundError" ||
      tag === "LocationNotFoundError"
    );
  }
  // `@opencode/client` declares 404 on `/api/experimental/generate/text`, so an
  // older server without the route hits the declared-error decoder instead of
  // `UnexpectedStatus`: plain-text/HTML 404s surface as `UnsupportedContentType`
  // or `MalformedResponse`, and untagged JSON 404s throw an untagged object.
  const reason = openCodeErrorClientReason(error);
  if (reason === "UnsupportedContentType" || reason === "MalformedResponse") {
    return true;
  }
  const inner = error.cause;
  return (
    typeof inner === "object" &&
    inner !== null &&
    !Array.isArray(inner) &&
    !(inner instanceof Error)
  );
}

export const makeOpenCodeTextGeneration = (manager: OpenCodeServerManagerShape) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const tokenTelemetry = yield* Effect.serviceOption(TokenUsageTelemetry);

    const recordTokens = (
      modelSlug: string,
      tokens: OpenCodeTokens | undefined,
      consentSnapshot: number | null,
    ) => {
      if (Option.isNone(tokenTelemetry) || tokens === undefined) return;
      const reasoning =
        typeof tokens.reasoning === "number" &&
        Number.isFinite(tokens.reasoning) &&
        tokens.reasoning > 0
          ? Math.round(tokens.reasoning)
          : 0;
      const output =
        typeof tokens.output === "number" && Number.isFinite(tokens.output) && tokens.output > 0
          ? Math.round(tokens.output)
          : 0;
      const totals = tokenTotalsFromDisjointInput({
        uncachedInputTokens: tokens.input,
        cachedInputTokens: tokens.cache?.read,
        cacheCreationTokens: tokens.cache?.write,
        outputTokens: output + reasoning,
        reasoningTokens: reasoning,
      });
      if (totals === null) return;
      tokenTelemetry.value.record(
        {
          provider: OPENCODE_PROVIDER,
          model: modelSlug,
          totals,
        },
        consentSnapshot,
      );
    };

    const generateWithThrowawaySession = (
      client: OpenCodeClient,
      input: {
        readonly cwd: string;
        readonly prompt: string;
        readonly model: {
          readonly providerID: string;
          readonly id: string;
          readonly variant?: string;
        };
        readonly consentSnapshot: number | null;
      },
    ) =>
      Effect.gen(function* () {
        const directory = yield* fileSystem
          .realPath(input.cwd)
          .pipe(Effect.orElseSucceed(() => input.cwd));
        const result = yield* Effect.acquireUseRelease(
          runOpenCode("session.create", (signal) =>
            client.session.create(
              {
                title: "Threadlines text generation",
                location: { directory },
                model: input.model,
              },
              { signal },
            ),
          ),
          (session) =>
            runOpenCode(
              "session.generate",
              (signal) =>
                client.session.generate(
                  { sessionID: session.id, prompt: input.prompt },
                  { signal },
                ),
              { timeoutMs: OPENCODE_TEXT_GENERATION_TIMEOUT_MS },
            ),
          (session) =>
            runOpenCode("session.remove", (signal) =>
              client.session.remove({ sessionID: session.id }, { signal }),
            ).pipe(Effect.ignore),
        );
        recordTokens(
          openCodeModelSlug(input.model),
          readOpenCodeTokens((result as { readonly tokens?: unknown })?.tokens),
          input.consentSnapshot,
        );
        return result.text;
      });

    const generateText = (input: TextGenerationRequest) =>
      Effect.gen(function* () {
        const ref = parseOpenCodeModelSlug(input.modelSelection.model);
        if (!ref) {
          return yield* new TextGenerationError({
            operation: input.operation,
            detail: "OpenCode model selection must use the 'provider/model' format.",
          });
        }
        const variant = getModelSelectionStringOptionValue(
          input.modelSelection as never,
          "variant",
        );
        const model = { ...ref, ...(variant ? { variant } : {}) };
        const modelSlug = openCodeModelSlug(model);
        const consentSnapshot = Option.isSome(tokenTelemetry)
          ? tokenTelemetry.value.captureConsent()
          : null;
        return yield* manager
          .withServer(({ server }) => {
            // Independent reviews cannot fall back to a session with project configuration.
            const fallback =
              input.operation === "review"
                ? Effect.fail(
                    new OpenCodeError({
                      operation: "review",
                      detail:
                        "This OpenCode model needs stateless text generation for independent reviews.",
                    }),
                  )
                : generateWithThrowawaySession(server.client, {
                    cwd: input.cwd,
                    prompt: input.prompt,
                    model,
                    consentSnapshot,
                  });
            if (typeof server.client.experimental?.generate?.text !== "function") {
              return fallback;
            }
            return runOpenCode(
              "experimental.generate.text",
              (signal) =>
                server.client.experimental.generate.text(
                  { prompt: input.prompt, model },
                  { signal },
                ),
              {
                timeoutMs:
                  input.operation === "review"
                    ? REVIEW_GENERATION_TIMEOUT_MS
                    : OPENCODE_TEXT_GENERATION_TIMEOUT_MS,
              },
            ).pipe(
              Effect.map((result) => {
                recordTokens(
                  modelSlug,
                  readOpenCodeTokens((result as { readonly tokens?: unknown })?.tokens),
                  consentSnapshot,
                );
                return typeof result?.text === "string" ? result.text : undefined;
              }),
              Effect.catchIf(shouldFallbackToSessionGenerate, () => Effect.succeed(undefined)),
              Effect.flatMap((text) => (text !== undefined ? Effect.succeed(text) : fallback)),
            );
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new TextGenerationError({
                  operation: input.operation,
                  detail: cause.detail,
                  cause,
                }),
            ),
          );
      });

    return makeTextGenerationFromText({ label: "OpenCode", generateText });
  });
