import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { ChatAttachment, ModelSelection } from "@threadlines/contracts";
import {
  DEFAULT_GIT_TEXT_GENERATION_MODEL,
  DEFAULT_GIT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  DEFAULT_GIT_TEXT_GENERATION_OPTIONS,
  ProviderInstanceId,
  TextGenerationError,
} from "@threadlines/contracts";
import { sameProviderOptionSelections } from "@threadlines/shared/model";
import type { TextGenerationPolicy } from "./TextGenerationPolicy.ts";

import {
  ProviderInstanceRegistry,
  type ProviderInstanceRegistryShape,
} from "../provider/Services/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "../provider/ProviderDriver.ts";
import { ServerSettingsService } from "../serverSettings.ts";

export type TextGenerationProvider =
  | "codex"
  | "claudeAgent"
  | "cursor"
  | "fx"
  | "opencode"
  | "antigravity"
  | "muse"
  | "grok"
  | "pi";

export interface CommitMessageGenerationInput {
  cwd: string;
  branch: string | null;
  stagedSummary: string;
  stagedPatch: string;
  /** When true, the model also returns a semantic branch name for the change. */
  includeBranch?: boolean;
  /** What model and provider to use for generation. */
  modelSelection: ModelSelection;
  /** Optional backup model on a different provider. Used only after the primary fails. */
  backupModelSelection?: ModelSelection | null;
  /** Writing style policy resolved from settings and the repository. */
  policy?: TextGenerationPolicy | undefined;
}

export interface CommitMessageGenerationResult {
  subject: string;
  body: string;
  /** Only present when `includeBranch` was set on the input. */
  branch?: string | undefined;
}

export interface PrContentGenerationInput {
  cwd: string;
  baseBranch: string;
  headBranch: string;
  commitSummary: string;
  diffSummary: string;
  diffPatch: string;
  /** What model and provider to use for generation. */
  modelSelection: ModelSelection;
  /** Optional backup model on a different provider. Used only after the primary fails. */
  backupModelSelection?: ModelSelection | null;
  /** Writing style policy resolved from settings and the repository. */
  policy?: TextGenerationPolicy | undefined;
  /** Repository pull request template, when one was detected and templates are on. */
  prTemplate?: string | undefined;
}

export interface PrContentGenerationResult {
  title: string;
  body: string;
}

export interface BranchNameGenerationInput {
  cwd: string;
  message: string;
  attachments?: ReadonlyArray<ChatAttachment> | undefined;
  /** What model and provider to use for generation. */
  modelSelection: ModelSelection;
  /** Optional backup model on a different provider. Used only after the primary fails. */
  backupModelSelection?: ModelSelection | null;
  /** Writing style policy resolved from settings and the repository. */
  policy?: TextGenerationPolicy | undefined;
}

export interface BranchNameGenerationResult {
  branch: string;
}

export interface ThreadTitleGenerationInput {
  cwd: string;
  message: string;
  attachments?: ReadonlyArray<ChatAttachment> | undefined;
  /** When true, the model also returns a semantic branch name fragment for the first turn. */
  includeBranch?: boolean;
  /** What model and provider to use for generation. */
  modelSelection: ModelSelection;
  /** Optional backup model on a different provider. Used only after the primary fails. */
  backupModelSelection?: ModelSelection | null;
  /** Writing style policy resolved from settings and the repository. */
  policy?: TextGenerationPolicy | undefined;
}

export interface ThreadTitleGenerationResult {
  title: string;
  /** Only present when `includeBranch` was set on the input. */
  branch?: string | undefined;
}

export interface TextGenerationService {
  generateCommitMessage(
    input: CommitMessageGenerationInput,
  ): Promise<CommitMessageGenerationResult>;
  generatePrContent(input: PrContentGenerationInput): Promise<PrContentGenerationResult>;
  generateBranchName(input: BranchNameGenerationInput): Promise<BranchNameGenerationResult>;
  generateThreadTitle(input: ThreadTitleGenerationInput): Promise<ThreadTitleGenerationResult>;
}

/**
 * TextGenerationShape - Service API for commit/PR text generation.
 */
export interface TextGenerationShape {
  /**
   * Generate a commit message from staged change context.
   */
  readonly generateCommitMessage: (
    input: CommitMessageGenerationInput,
  ) => Effect.Effect<CommitMessageGenerationResult, TextGenerationError>;

  /**
   * Generate pull request title/body from branch and diff context.
   */
  readonly generatePrContent: (
    input: PrContentGenerationInput,
  ) => Effect.Effect<PrContentGenerationResult, TextGenerationError>;

  /**
   * Generate a concise branch name from a user message.
   */
  readonly generateBranchName: (
    input: BranchNameGenerationInput,
  ) => Effect.Effect<BranchNameGenerationResult, TextGenerationError>;

  /**
   * Generate a concise thread title from a user's first message.
   */
  readonly generateThreadTitle: (
    input: ThreadTitleGenerationInput,
  ) => Effect.Effect<ThreadTitleGenerationResult, TextGenerationError>;
}

/**
 * TextGeneration - Service tag for commit and PR text generation.
 */
export class TextGeneration extends Context.Service<TextGeneration, TextGenerationShape>()(
  "threadlines/text-generation/TextGeneration",
) {}

type TextGenerationOp =
  | "generateCommitMessage"
  | "generatePrContent"
  | "generateBranchName"
  | "generateThreadTitle";

const resolveInstance = (
  registry: ProviderInstanceRegistryShape,
  operation: TextGenerationOp,
  instanceId: ProviderInstanceId,
): Effect.Effect<ProviderInstance, TextGenerationError> =>
  registry.getInstance(instanceId).pipe(
    Effect.flatMap((instance) =>
      instance
        ? Effect.succeed(instance)
        : Effect.fail(
            new TextGenerationError({
              operation,
              detail: `No provider instance registered for id '${instanceId}'.`,
            }),
          ),
    ),
  );

const sameSelection = (left: ModelSelection, right: ModelSelection): boolean =>
  left.instanceId === right.instanceId &&
  left.model === right.model &&
  sameProviderOptionSelections(left.options, right.options);

const BUILT_IN_SELECTION = {
  instanceId: ProviderInstanceId.make("codex"),
  model: DEFAULT_GIT_TEXT_GENERATION_MODEL,
  options: DEFAULT_GIT_TEXT_GENERATION_OPTIONS,
} satisfies ModelSelection;

/**
 * Nobody chose the built-in writing model, so an agent that can't write must
 * not keep it: installing Codex as a second agent, without signing in, would
 * end the commit messages and thread titles that worked until then. The first
 * signed-in agent writes instead. A model the user chose stays, and fails with
 * its own reason.
 */
const resolveWritingSelection = (
  registry: ProviderInstanceRegistryShape,
  automaticSelection: Effect.Effect<ModelSelection | null>,
  input: TextGenerationInput,
): Effect.Effect<ModelSelection> =>
  Effect.gen(function* () {
    const selection = input.modelSelection;
    // A backup is the user's own answer to a writer that fails.
    if (input.backupModelSelection) return selection;
    const automatic = yield* automaticSelection;
    if (automatic === null || !sameSelection(selection, automatic)) return selection;
    const picked = yield* registry.getInstance(selection.instanceId);
    if (picked !== undefined) {
      const { auth, installed, statusReason } = yield* picked.snapshot.getSnapshot;
      // An agent still being checked is not one that can't write.
      if (statusReason !== undefined || (installed && auth.status !== "unauthenticated")) {
        return selection;
      }
    }
    for (const instance of yield* registry.listInstances) {
      const model = DEFAULT_GIT_TEXT_GENERATION_MODEL_BY_PROVIDER[instance.driverKind];
      if (!instance.enabled || model === undefined) continue;
      const snapshot = yield* instance.snapshot.getSnapshot;
      if (snapshot.status === "ready" && snapshot.auth.status === "authenticated") {
        return { instanceId: instance.instanceId, model };
      }
    }
    return selection;
  });

type TextGenerationInput =
  | CommitMessageGenerationInput
  | PrContentGenerationInput
  | BranchNameGenerationInput
  | ThreadTitleGenerationInput;

type TextGenerationResult =
  | CommitMessageGenerationResult
  | PrContentGenerationResult
  | BranchNameGenerationResult
  | ThreadTitleGenerationResult;

const withBackupFallback = <Input extends TextGenerationInput, Output extends TextGenerationResult>(
  registry: ProviderInstanceRegistryShape,
  automaticSelection: Effect.Effect<ModelSelection | null>,
  operation: TextGenerationOp,
  input: Input,
  run: (
    textGeneration: ProviderInstance["textGeneration"],
    nextInput: Input,
  ) => Effect.Effect<Output, TextGenerationError>,
): Effect.Effect<Output, TextGenerationError> => {
  let primaryDriverKind: ProviderInstance["driverKind"] | undefined;
  return resolveWritingSelection(registry, automaticSelection, input).pipe(
    Effect.flatMap((modelSelection) =>
      resolveInstance(registry, operation, modelSelection.instanceId).pipe(
        Effect.flatMap((primaryInstance) => {
          primaryDriverKind = primaryInstance.driverKind;
          return run(primaryInstance.textGeneration, { ...input, modelSelection });
        }),
      ),
    ),
    Effect.catch((primaryError: TextGenerationError) => {
      const backupSelection = input.backupModelSelection;
      if (!backupSelection) {
        return Effect.fail(primaryError);
      }

      return resolveInstance(registry, operation, backupSelection.instanceId).pipe(
        Effect.catch(() => Effect.succeed(null as ProviderInstance | null)),
        Effect.flatMap((backupInstance) => {
          if (!backupInstance) {
            return Effect.fail(primaryError);
          }
          if (primaryDriverKind !== undefined && backupInstance.driverKind === primaryDriverKind) {
            return Effect.fail(primaryError);
          }

          const backupInput = {
            ...input,
            modelSelection: backupSelection,
            backupModelSelection: null,
          } as Input;

          return Effect.logWarning("text generation primary failed; retrying backup provider", {
            operation,
            primaryInstanceId: input.modelSelection.instanceId,
            backupInstanceId: backupInstance.instanceId,
            primaryDetail: primaryError.detail,
          }).pipe(
            Effect.andThen(run(backupInstance.textGeneration, backupInput)),
            Effect.catch((backupError: TextGenerationError) =>
              Effect.fail(
                new TextGenerationError({
                  operation,
                  detail: `Primary provider failed: ${primaryError.detail} Backup provider failed: ${backupError.detail}`,
                  cause: { primaryError, backupError },
                }),
              ),
            ),
          );
        }),
      );
    }),
  );
};

export const makeTextGenerationFromRegistry = (
  registry: ProviderInstanceRegistryShape,
  /** The writing model settings hand out while nobody has chosen one, or null once somebody has. */
  automaticSelection: Effect.Effect<ModelSelection | null>,
): TextGenerationShape => ({
  generateCommitMessage: (input) =>
    withBackupFallback(
      registry,
      automaticSelection,
      "generateCommitMessage",
      input,
      (textGeneration, nextInput) => textGeneration.generateCommitMessage(nextInput),
    ),
  generatePrContent: (input) =>
    withBackupFallback(
      registry,
      automaticSelection,
      "generatePrContent",
      input,
      (textGeneration, nextInput) => textGeneration.generatePrContent(nextInput),
    ),
  generateBranchName: (input) =>
    withBackupFallback(
      registry,
      automaticSelection,
      "generateBranchName",
      input,
      (textGeneration, nextInput) => textGeneration.generateBranchName(nextInput),
    ),
  generateThreadTitle: (input) =>
    withBackupFallback(
      registry,
      automaticSelection,
      "generateThreadTitle",
      input,
      (textGeneration, nextInput) => textGeneration.generateThreadTitle(nextInput),
    ),
});

export const layer = Layer.effect(
  TextGeneration,
  Effect.gen(function* () {
    const registry = yield* ProviderInstanceRegistry;
    const settings = yield* ServerSettingsService;
    // With the built-in agent turned off, settings hand out another one's model.
    const automaticSelection = Effect.gen(function* () {
      const stored = yield* settings.readStored;
      if (!sameSelection(stored.textGenerationModelSelection, BUILT_IN_SELECTION)) return null;
      const automatic = (yield* settings.getSettings).textGenerationModelSelection;
      // The same model picked for commits, here or for a project, is a choice.
      const writers = [
        stored.sourceControlWriterModelSelection,
        ...Object.values(stored.sourceControlProjectOverrides).map(
          (override) => override.writerModelSelection,
        ),
      ];
      return writers.some((writer) => writer && sameSelection(writer, automatic))
        ? null
        : automatic;
    }).pipe(Effect.orElseSucceed(() => null));
    return makeTextGenerationFromRegistry(registry, automaticSelection);
  }),
);
