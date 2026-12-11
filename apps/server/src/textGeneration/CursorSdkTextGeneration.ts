/**
 * CursorSdkTextGeneration — commit messages, PR text, branch names, and thread
 * titles through the instance's warm `@cursor/sdk` worker.
 *
 * Each generation runs in a throwaway agent backed by `tempFs({})` and an
 * in-memory store with `settingSources: []` and `tools: []`, so it never reads
 * or writes the host workspace and reuses the already-booted Node worker.
 *
 * @module textGeneration/CursorSdkTextGeneration
 */
import { TextGenerationError } from "@threadlines/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import { resolveCursorSdkModelSelection } from "../provider/cursorSdk/CursorSdkModels.ts";
import type { CursorSdkModelListItem } from "../provider/cursorSdk/CursorSdkProtocol.ts";
import type { CursorSdkWorkerClientShape } from "../provider/cursorSdk/CursorSdkWorkerClient.ts";
import {
  makeTextGenerationFromText,
  REVIEW_GENERATION_TIMEOUT_MS,
  type TextGenerationRequest,
} from "./TextGenerationFromText.ts";

const GENERATION_TIMEOUT = Duration.seconds(120);

export interface CursorSdkTextGenerationOptions {
  readonly label: string;
  readonly worker: CursorSdkWorkerClientShape;
  readonly catalog: () => ReadonlyArray<CursorSdkModelListItem>;
}

export const makeCursorSdkTextGeneration = (options: CursorSdkTextGenerationOptions) =>
  Effect.succeed(
    makeTextGenerationFromText({
      label: options.label,
      generateText: (input: TextGenerationRequest) =>
        Effect.gen(function* () {
          const model = resolveCursorSdkModelSelection(
            {
              model: input.modelSelection.model,
              ...(Array.isArray(input.modelSelection.options)
                ? { options: input.modelSelection.options }
                : {}),
            },
            options.catalog(),
          );
          const response = yield* options.worker
            .request(
              "textgen.run",
              {
                prompt: input.prompt,
                model,
              },
              {
                timeout:
                  input.operation === "review"
                    ? Duration.millis(REVIEW_GENERATION_TIMEOUT_MS)
                    : GENERATION_TIMEOUT,
              },
            )
            .pipe(
              Effect.mapError(
                (error) =>
                  new TextGenerationError({
                    operation: input.operation,
                    detail: error.message,
                    cause: error,
                  }),
              ),
            );
          return response.text;
        }),
    }),
  );
