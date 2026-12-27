/**
 * OpenCodeTextGeneration — commit messages, PR text, branch names and thread
 * titles through OpenCode 2.
 *
 * Uses OpenCode's stateless `experimental.generate.text` endpoint (one HTTP
 * call, no session created or removed). Falls back to a throwaway session
 * (`session.create` -> `session.generate` -> `session.remove`) when talking
 * to an older OpenCode server without the endpoint or when the requested model
 * or provider is only configured in the project's directory, and for OpenCode's
 * own free models, which the endpoint refuses.
 *
 * @module textGeneration/OpenCodeTextGeneration
 */
import {
  DEFAULT_GIT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  ProviderDriverKind,
  type ServerProviderModel,
  TextGenerationError,
} from "@threadlines/contracts";
import { getModelSelectionStringOptionValue } from "@threadlines/shared/model";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import {
  isFreeOpenCodeModel,
  isOpenCodeFreeLimitError,
  OPENCODE_FREE_LIMIT_MESSAGE,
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

/**
 * Said to a session, which is set up to work as an agent: without it a small
 * model sets out to look at the files and never gives the answer. Its tools
 * stay on, as in a chat: OpenCode refuses its free models without them.
 */
const ANSWER_ONLY =
  "Answer from the text below alone, in one reply. Do not use any tools. Reply with only the JSON object.";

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

/**
 * The model to write with. The built-in pick belongs to a provider the user may
 * not have connected: free OpenCode has none of its models. Then the model a
 * new chat starts with writes instead. A model the user chose is never swapped.
 */
export function openCodeWritingModel(
  picked: string,
  offered: ReadonlyArray<Pick<ServerProviderModel, "slug" | "isDefault">>,
): string {
  if (picked !== DEFAULT_GIT_TEXT_GENERATION_MODEL_BY_PROVIDER[OPENCODE_PROVIDER]) return picked;
  if (offered.length === 0 || offered.some((model) => model.slug === picked)) return picked;
  return (offered.find((model) => model.isDefault === true) ?? offered[0]!).slug;
}

export const makeOpenCodeTextGeneration = (
  manager: OpenCodeServerManagerShape,
  options: {
    /** The models this OpenCode can use now; empty while they aren't known. */
    readonly offeredModels?: Effect.Effect<ReadonlyArray<ServerProviderModel>>;
  } = {},
) =>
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
                  { sessionID: session.id, prompt: `${ANSWER_ONLY}\n\n${input.prompt}` },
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
        const picked = input.modelSelection.model;
        const offered =
          input.operation === "review" || options.offeredModels === undefined
            ? []
            : yield* options.offeredModels;
        const writingModel = openCodeWritingModel(picked, offered);
        const isFree = offered.some(
          (offer) => offer.slug === writingModel && isFreeOpenCodeModel(offer),
        );
        const ref = parseOpenCodeModelSlug(writingModel);
        if (!ref) {
          return yield* new TextGenerationError({
            operation: input.operation,
            detail: "OpenCode model selection must use the 'provider/model' format.",
          });
        }
        const variant =
          writingModel === picked
            ? getModelSelectionStringOptionValue(input.modelSelection as never, "variant")
            : undefined;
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
            // OpenCode turns its free models away outside a session.
            if (isFree || typeof server.client.experimental?.generate?.text !== "function") {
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
                  detail: isOpenCodeFreeLimitError(cause)
                    ? OPENCODE_FREE_LIMIT_MESSAGE
                    : cause.detail,
                  cause,
                }),
            ),
          );
      });

    return makeTextGenerationFromText({ label: "OpenCode", generateText });
  });
