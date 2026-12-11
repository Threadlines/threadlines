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
import { TextGenerationError } from "@threadlines/contracts";
import { getModelSelectionStringOptionValue } from "@threadlines/shared/model";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  type OpenCodeClient,
  OpenCodeError,
  openCodeErrorClientReason,
  openCodeErrorStatus,
  openCodeErrorTag,
  parseOpenCodeModelSlug,
  runOpenCode,
} from "../provider/opencode/OpenCodeClient.ts";
import type { OpenCodeServerManagerShape } from "../provider/opencode/OpenCodeServerManager.ts";
import {
  makeTextGenerationFromText,
  REVIEW_GENERATION_TIMEOUT_MS,
  type TextGenerationRequest,
} from "./TextGenerationFromText.ts";

const OPENCODE_TEXT_GENERATION_TIMEOUT_MS = 180_000;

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
              Effect.map((result) => (typeof result?.text === "string" ? result.text : undefined)),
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
