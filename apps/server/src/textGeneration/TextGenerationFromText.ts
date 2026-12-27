/**
 * TextGenerationFromText — commit messages, PR text, branch names and thread
 * titles for a provider that can answer one prompt with plain text.
 *
 * The provider supplies `generateText` (one prompt in, the model's reply
 * out); this builds the four operations on it: the shared prompts, the JSON
 * the reply must hold, and the shared clean-up of each field. Used by the
 * providers without a structured-output API of their own (OpenCode, Muse
 * Code, Pi).
 *
 * @module textGeneration/TextGenerationFromText
 */
import { TextGenerationError } from "@threadlines/contracts";
import { sanitizeBranchFragment, sanitizeFeatureBranchName } from "@threadlines/shared/git";
import { extractJsonObject } from "@threadlines/shared/schemaJson";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  buildBranchNamePrompt,
  buildCommitMessagePrompt,
  buildPrContentPrompt,
  buildThreadTitlePrompt,
} from "./TextGenerationPrompts.ts";
import type { TextGenerationShape } from "./TextGeneration.ts";
import {
  sanitizeCommitSubject,
  sanitizePrTitle,
  sanitizeThreadTitle,
} from "./TextGenerationUtils.ts";

// Reviews have the same budget as the room's other side turns.
export const REVIEW_GENERATION_TIMEOUT_MS = 30 * 60 * 1000;

export type TextGenerationOperation =
  | "review"
  | "generateCommitMessage"
  | "generatePrContent"
  | "generateBranchName"
  | "generateThreadTitle";

export interface TextGenerationRequest {
  readonly operation: TextGenerationOperation;
  readonly cwd: string;
  readonly prompt: string;
  readonly modelSelection: { readonly model: string; readonly options?: unknown };
}

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

export function makeTextGenerationFromText(input: {
  /** The provider's name, for messages ("OpenCode returned empty output."). */
  readonly label: string;
  readonly generateText: (
    request: TextGenerationRequest,
  ) => Effect.Effect<string, TextGenerationError>;
}): TextGenerationShape & { readonly generateReview: typeof input.generateText } {
  const generateJson = <S extends Schema.Top>(
    request: TextGenerationRequest & { readonly outputSchema: S },
  ) =>
    Effect.gen(function* () {
      const readReply = (text: string) =>
        text.trim()
          ? decodeJson(extractJsonObject(text)).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(request.outputSchema)),
              Effect.mapError(
                (cause) =>
                  new TextGenerationError({
                    operation: request.operation,
                    detail: `${input.label} returned invalid structured output.`,
                    cause,
                  }),
              ),
            )
          : Effect.fail(
              new TextGenerationError({
                operation: request.operation,
                detail: `${input.label} returned empty output.`,
              }),
            );
      const ask = input.generateText(request);
      return yield* readReply(yield* ask).pipe(
        // A model can ramble instead of answering. Asked again, it usually answers.
        Effect.catch(() => Effect.flatMap(ask, readReply)),
      );
    });

  return {
    generateReview: input.generateText,
    generateCommitMessage: (request) =>
      Effect.gen(function* () {
        const { prompt, outputSchema } = buildCommitMessagePrompt({
          branch: request.branch,
          stagedSummary: request.stagedSummary,
          stagedPatch: request.stagedPatch,
          includeBranch: request.includeBranch === true,
          policy: request.policy,
        });
        const generated = yield* generateJson({
          operation: "generateCommitMessage",
          cwd: request.cwd,
          prompt,
          outputSchema,
          modelSelection: request.modelSelection,
        });
        return {
          subject: sanitizeCommitSubject(generated.subject),
          body: generated.body.trim(),
          ...("branch" in generated && typeof generated.branch === "string"
            ? { branch: sanitizeFeatureBranchName(generated.branch) }
            : {}),
        };
      }),
    generatePrContent: (request) =>
      Effect.gen(function* () {
        const { prompt, outputSchema } = buildPrContentPrompt({
          baseBranch: request.baseBranch,
          headBranch: request.headBranch,
          commitSummary: request.commitSummary,
          diffSummary: request.diffSummary,
          diffPatch: request.diffPatch,
          policy: request.policy,
          prTemplate: request.prTemplate,
        });
        const generated = yield* generateJson({
          operation: "generatePrContent",
          cwd: request.cwd,
          prompt,
          outputSchema,
          modelSelection: request.modelSelection,
        });
        return { title: sanitizePrTitle(generated.title), body: generated.body.trim() };
      }),
    generateBranchName: (request) =>
      Effect.gen(function* () {
        const { prompt, outputSchema } = buildBranchNamePrompt({
          message: request.message,
          attachments: request.attachments,
          policy: request.policy,
        });
        const generated = yield* generateJson({
          operation: "generateBranchName",
          cwd: request.cwd,
          prompt,
          outputSchema,
          modelSelection: request.modelSelection,
        });
        return { branch: sanitizeBranchFragment(generated.branch) };
      }),
    generateThreadTitle: (request) =>
      Effect.gen(function* () {
        const wantsBranch = request.includeBranch === true;
        const { prompt, outputSchema } = buildThreadTitlePrompt({
          message: request.message,
          attachments: request.attachments,
          includeBranch: wantsBranch,
          policy: request.policy,
        });
        // Text-returning providers may omit `branch` in a combined reply;
        // accept a title-only JSON object instead of discarding the title so
        // the caller can fall back to standalone branch generation.
        const decodedSchema = wantsBranch
          ? Schema.Struct({
              title: Schema.String,
              branch: Schema.optional(Schema.String),
            })
          : outputSchema;
        const generated = yield* generateJson({
          operation: "generateThreadTitle",
          cwd: request.cwd,
          prompt,
          outputSchema: decodedSchema,
          modelSelection: request.modelSelection,
        });
        return {
          title: sanitizeThreadTitle(generated.title),
          ...("branch" in generated &&
          typeof generated.branch === "string" &&
          generated.branch.trim().length > 0
            ? { branch: sanitizeBranchFragment(generated.branch) }
            : {}),
        };
      }),
  };
}
