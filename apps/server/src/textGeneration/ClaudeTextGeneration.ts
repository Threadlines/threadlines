/**
 * ClaudeTextGeneration – Text generation layer using the Claude CLI.
 *
 * Implements the same TextGenerationShape contract as CodexTextGeneration but
 * delegates to the `claude` CLI (`claude -p`) with structured JSON output
 * instead of the `codex exec` CLI.
 *
 * @module ClaudeTextGeneration
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  type ClaudeSettings,
  type ModelCapabilities,
  type ModelSelection,
} from "@threadlines/contracts";
import { hideWindowsConsole } from "@threadlines/shared/childProcess";
import { sanitizeBranchFragment, sanitizeFeatureBranchName } from "@threadlines/shared/git";

import { TextGenerationError } from "@threadlines/contracts";
import { type TextGenerationShape } from "./TextGeneration.ts";
import {
  buildBranchNamePrompt,
  buildCommitMessagePrompt,
  buildPrContentPrompt,
  buildThreadTitlePrompt,
} from "./TextGenerationPrompts.ts";
import {
  formatCliExitStatusError,
  normalizeCliError,
  sanitizeCommitSubject,
  sanitizePrTitle,
  sanitizeThreadTitle,
  toJsonSchemaObject,
} from "./TextGenerationUtils.ts";
import {
  getProviderOptionCurrentValue,
  getProviderOptionDescriptors,
} from "@threadlines/shared/model";
import {
  getClaudeModelCapabilities,
  normalizeClaudeCliEffort,
  resolveClaudeApiModelId,
} from "../provider/Layers/ClaudeProvider.ts";
import { makeClaudeEnvironment } from "../provider/Drivers/ClaudeHome.ts";
import { readEnvVar } from "../provider/ProviderInstanceEnvironment.ts";
import { planCliSpawn } from "../cliSpawn.ts";
import {
  TokenUsageTelemetry,
  tokenTotalsFromDisjointInput,
} from "../telemetry/TokenUsageTelemetry.ts";

const CLAUDE_TIMEOUT_MS = 180_000;

/**
 * The whole system prompt of a text-generation run. The message that follows
 * carries the task and its rules (TextGenerationPrompts.ts); this only says
 * what kind of run it is. Commit messages and pull request text still load
 * instruction files; thread titles and branch names skip CLAUDE.md files.
 */
export const CLAUDE_TEXT_GENERATION_SYSTEM_PROMPT =
  "You write short pieces of text for a developer tool: thread titles, branch names, commit messages and pull request text. Follow the instructions in the message exactly. Answer in one step with only what they ask for: never ask a question, and never write anything before or after the answer.";

/**
 * Schema for the wrapper JSON returned by `claude -p --output-format json`.
 * `structured_output` holds the answer; `modelUsage` and `usage` carry token
 * counts when the CLI includes them.
 */
const ClaudeOutputEnvelope = Schema.Struct({
  structured_output: Schema.Unknown,
  usage: Schema.optional(Schema.Unknown),
  modelUsage: Schema.optional(Schema.Unknown),
});

function recordClaudeEnvelopeTokenUsage(
  envelope: typeof ClaudeOutputEnvelope.Type,
  fallbackModel: string,
  telemetry: typeof TokenUsageTelemetry.Service,
  consentSnapshot: number | null,
): void {
  let recordedFromModelUsage = false;
  if (
    envelope.modelUsage &&
    typeof envelope.modelUsage === "object" &&
    !Array.isArray(envelope.modelUsage)
  ) {
    for (const [model, raw] of Object.entries(envelope.modelUsage as Record<string, unknown>)) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const entry = raw as Record<string, unknown>;
      const totals = tokenTotalsFromDisjointInput({
        uncachedInputTokens: entry.inputTokens,
        cachedInputTokens: entry.cacheReadInputTokens,
        cacheCreationTokens: entry.cacheCreationInputTokens,
        outputTokens: entry.outputTokens,
        reasoningTokens: entry.thinkingTokens,
      });
      if (totals !== null) {
        telemetry.record({ provider: "claudeAgent", model, totals }, consentSnapshot);
        recordedFromModelUsage = true;
      }
    }
  }
  if (recordedFromModelUsage) return;
  if (envelope.usage && typeof envelope.usage === "object" && !Array.isArray(envelope.usage)) {
    const usage = envelope.usage as Record<string, unknown>;
    const totals = tokenTotalsFromDisjointInput({
      uncachedInputTokens: usage.input_tokens,
      cachedInputTokens: usage.cache_read_input_tokens,
      cacheCreationTokens: usage.cache_creation_input_tokens,
      outputTokens: usage.output_tokens,
    });
    if (totals !== null) {
      telemetry.record({ provider: "claudeAgent", model: fallbackModel, totals }, consentSnapshot);
    }
  }
}

const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeClaudeOutputEnvelope = Schema.decodeEffect(Schema.fromJsonString(ClaudeOutputEnvelope));

export const makeClaudeTextGeneration = Effect.fn("makeClaudeTextGeneration")(function* (
  claudeSettings: ClaudeSettings,
  environment: NodeJS.ProcessEnv = process.env,
  options?: {
    /**
     * What a model offers, as the provider lists it now. Lets a model known
     * only from Claude Code's own list keep the reasoning level chosen for
     * it; without an answer the hand-written list decides.
     */
    readonly resolveModelCapabilities?: (
      model: string,
    ) => Effect.Effect<ModelCapabilities | null | undefined>;
  },
) {
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const claudeEnvironment = yield* makeClaudeEnvironment(claudeSettings, environment);
  const tokenTelemetry = yield* Effect.serviceOption(TokenUsageTelemetry);

  const readStreamAsString = <E>(
    operation: string,
    stream: Stream.Stream<Uint8Array, E>,
  ): Effect.Effect<string, TextGenerationError> =>
    stream.pipe(
      Stream.decodeText(),
      Stream.runFold(
        () => "",
        (acc, chunk) => acc + chunk,
      ),
      Effect.mapError((cause) =>
        normalizeCliError("claude", operation, cause, "Failed to collect process output"),
      ),
    );

  const encodeJsonForOperation = (
    operation:
      | "generateCommitMessage"
      | "generatePrContent"
      | "generateBranchName"
      | "generateThreadTitle",
    value: unknown,
    detail: string,
  ): Effect.Effect<string, TextGenerationError> =>
    encodeJsonString(value).pipe(
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation,
            detail,
            cause,
          }),
      ),
    );

  /**
   * Spawn the Claude CLI with structured JSON output and return the parsed,
   * schema-validated result.
   */
  const runClaudeJson = Effect.fn("runClaudeJson")(function* <S extends Schema.Top>({
    operation,
    cwd,
    prompt,
    outputSchemaJson,
    modelSelection,
  }: {
    operation:
      | "generateCommitMessage"
      | "generatePrContent"
      | "generateBranchName"
      | "generateThreadTitle";
    cwd: string;
    prompt: string;
    outputSchemaJson: S;
    modelSelection: ModelSelection;
  }): Effect.fn.Return<S["Type"], TextGenerationError, S["DecodingServices"]> {
    const jsonSchemaStr = yield* encodeJsonForOperation(
      operation,
      toJsonSchemaObject(outputSchemaJson),
      "Failed to encode structured output schema.",
    );
    const listedCaps = options?.resolveModelCapabilities
      ? yield* options.resolveModelCapabilities(modelSelection.model)
      : undefined;
    const caps = listedCaps ?? getClaudeModelCapabilities(modelSelection.model);
    const descriptors = getProviderOptionDescriptors({
      caps,
      selections: modelSelection.options,
    });
    const findDescriptor = (id: string) => descriptors.find((descriptor) => descriptor.id === id);
    const resolvedEffort = getProviderOptionCurrentValue(findDescriptor("effort"));
    // Commit messages and titles never run Ultracode; a saved Ultracode
    // choice keeps only its Extra High effort here.
    const cliEffort = normalizeClaudeCliEffort(
      typeof resolvedEffort === "string" ? resolvedEffort : undefined,
    );
    const thinkingDescriptor = findDescriptor("thinking");
    const fastModeDescriptor = findDescriptor("fastMode");
    const thinking =
      thinkingDescriptor?.type === "boolean" ? thinkingDescriptor.currentValue : undefined;
    const fastMode =
      fastModeDescriptor?.type === "boolean" ? fastModeDescriptor.currentValue : undefined;
    const settings = {
      ...(typeof thinking === "boolean" ? { alwaysThinkingEnabled: thinking } : {}),
      ...(fastMode ? { fastMode: true } : {}),
      // The word "ultracode" in a prompt starts agent workflows, and these
      // prompts carry diffs and commit text that may contain it.
      workflowKeywordTriggerEnabled: false,
      // One-shot text generation runs in the background and should not fire
      // user or repository hooks.
      disableAllHooks: true,
    };
    const settingsJson = yield* encodeJsonForOperation(
      operation,
      settings,
      "Failed to encode Claude CLI settings.",
    );

    const runClaudeCommand = Effect.fn("runClaudeJson.runClaudeCommand")(function* () {
      const claudeBinary = claudeSettings.binaryPath || "claude";
      // Thread titles and branch names carry their own policy in the prompt.
      // Skipping CLAUDE.md and .claude/rules keeps agent coding instructions
      // off every new thread while keeping settings.json (auth, proxy, gateway)
      // intact. Commit messages and PR text keep instruction files loaded so
      // repository and user writing rules still apply.
      const skipClaudeMdFiles =
        operation === "generateThreadTitle" || operation === "generateBranchName";
      const runEnv: NodeJS.ProcessEnv = {
        ...claudeEnvironment,
        // One-shot text generation needs no auto-memory files loaded.
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
        ...(skipClaudeMdFiles &&
        readEnvVar(claudeEnvironment, "CLAUDE_CODE_DISABLE_CLAUDE_MDS") === undefined
          ? { CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" }
          : {}),
      };
      // `--json-schema` (and `--settings`) carry inline JSON that must reach
      // the CLI verbatim; planCliSpawn spawns native executables directly and
      // quotes a composed command line for batch shims that need cmd.exe.
      const spawnPlan = planCliSpawn(
        claudeBinary,
        [
          "-p",
          "--output-format",
          "json",
          "--json-schema",
          jsonSchemaStr,
          "--model",
          resolveClaudeApiModelId(modelSelection, caps),
          ...(cliEffort ? ["--effort", cliEffort] : []),
          "--settings",
          settingsJson,
          // In place of Claude Code's own system prompt, which is written for
          // an agent at work in a repository: about 7,000 tokens on each of
          // the two requests a structured answer takes, to write a title.
          "--system-prompt",
          CLAUDE_TEXT_GENERATION_SYSTEM_PROMPT,
          // No tools: the prompt quotes the user's message, and a writer that
          // could run Bash or Edit would carry out what it asks. The JSON
          // schema's own StructuredOutput tool survives this.
          "--tools",
          "",
          // No MCP servers: generation needs no tools, and a run that exits
          // mid OAuth refresh loses the server's rotated refresh token.
          "--strict-mcp-config",
          // Throwaway one-shot runs should not persist JSONL transcripts on disk.
          "--no-session-persistence",
          "--dangerously-skip-permissions",
        ],
        runEnv,
      );
      const command = ChildProcess.make(
        spawnPlan.command,
        [...spawnPlan.args],
        hideWindowsConsole({
          env: runEnv,
          cwd,
          ...spawnPlan.options,
          stdin: {
            stream: Stream.encodeText(Stream.make(prompt)),
          },
        }),
      );

      const child = yield* commandSpawner
        .spawn(command)
        .pipe(
          Effect.mapError((cause) =>
            normalizeCliError("claude", operation, cause, "Failed to spawn Claude CLI process"),
          ),
        );

      const [stdout, stderr, exitCodeResult] = yield* Effect.all(
        [
          readStreamAsString(operation, child.stdout),
          readStreamAsString(operation, child.stderr),
          Effect.result(child.exitCode),
        ],
        { concurrency: "unbounded" },
      );

      if (Result.isFailure(exitCodeResult)) {
        const stderrDetail = stderr.trim();
        const stdoutDetail = stdout.trim();
        return yield* formatCliExitStatusError({
          cliName: "claude",
          displayName: "Claude",
          operation,
          cause: exitCodeResult.failure,
          outputDetail: stderrDetail.length > 0 ? stderrDetail : stdoutDetail,
        });
      }

      const exitCode = Number(exitCodeResult.success);
      if (exitCode !== 0) {
        const stderrDetail = stderr.trim();
        const stdoutDetail = stdout.trim();
        const detail = stderrDetail.length > 0 ? stderrDetail : stdoutDetail;
        return yield* new TextGenerationError({
          operation,
          detail:
            detail.length > 0
              ? `Claude CLI command failed: ${detail}`
              : `Claude CLI command failed with code ${exitCode}.`,
        });
      }

      return stdout;
    });

    const consentSnapshot = Option.isSome(tokenTelemetry)
      ? tokenTelemetry.value.captureConsent()
      : null;

    const rawStdout = yield* runClaudeCommand().pipe(
      Effect.scoped,
      Effect.timeoutOption(CLAUDE_TIMEOUT_MS),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new TextGenerationError({ operation, detail: "Claude CLI request timed out." }),
            ),
          onSome: (value) => Effect.succeed(value),
        }),
      ),
    );

    const envelope = yield* decodeClaudeOutputEnvelope(rawStdout).pipe(
      Effect.catchTag("SchemaError", (cause) =>
        Effect.fail(
          new TextGenerationError({
            operation,
            detail: "Claude CLI returned unexpected output format.",
            cause,
          }),
        ),
      ),
    );

    if (Option.isSome(tokenTelemetry)) {
      recordClaudeEnvelopeTokenUsage(
        envelope,
        modelSelection.model,
        tokenTelemetry.value,
        consentSnapshot,
      );
    }

    const decodeOutput = Schema.decodeEffect(outputSchemaJson);
    return yield* decodeOutput(envelope.structured_output).pipe(
      Effect.catchTag("SchemaError", (cause) =>
        Effect.fail(
          new TextGenerationError({
            operation,
            detail: "Claude returned invalid structured output.",
            cause,
          }),
        ),
      ),
    );
  });

  // ---------------------------------------------------------------------------
  // TextGenerationShape methods
  // ---------------------------------------------------------------------------

  const generateCommitMessage: TextGenerationShape["generateCommitMessage"] = Effect.fn(
    "ClaudeTextGeneration.generateCommitMessage",
  )(function* (input) {
    const { prompt, outputSchema } = buildCommitMessagePrompt({
      branch: input.branch,
      stagedSummary: input.stagedSummary,
      stagedPatch: input.stagedPatch,
      includeBranch: input.includeBranch === true,
      policy: input.policy,
    });

    const generated = yield* runClaudeJson({
      operation: "generateCommitMessage",
      cwd: input.cwd,
      prompt,
      outputSchemaJson: outputSchema,
      modelSelection: input.modelSelection,
    });

    return {
      subject: sanitizeCommitSubject(generated.subject),
      body: generated.body.trim(),
      ...("branch" in generated && typeof generated.branch === "string"
        ? { branch: sanitizeFeatureBranchName(generated.branch) }
        : {}),
    };
  });

  const generatePrContent: TextGenerationShape["generatePrContent"] = Effect.fn(
    "ClaudeTextGeneration.generatePrContent",
  )(function* (input) {
    const { prompt, outputSchema } = buildPrContentPrompt({
      baseBranch: input.baseBranch,
      headBranch: input.headBranch,
      commitSummary: input.commitSummary,
      diffSummary: input.diffSummary,
      diffPatch: input.diffPatch,
      policy: input.policy,
      prTemplate: input.prTemplate,
    });

    const generated = yield* runClaudeJson({
      operation: "generatePrContent",
      cwd: input.cwd,
      prompt,
      outputSchemaJson: outputSchema,
      modelSelection: input.modelSelection,
    });

    return {
      title: sanitizePrTitle(generated.title),
      body: generated.body.trim(),
    };
  });

  const generateBranchName: TextGenerationShape["generateBranchName"] = Effect.fn(
    "ClaudeTextGeneration.generateBranchName",
  )(function* (input) {
    const { prompt, outputSchema } = buildBranchNamePrompt({
      message: input.message,
      attachments: input.attachments,
      policy: input.policy,
    });

    const generated = yield* runClaudeJson({
      operation: "generateBranchName",
      cwd: input.cwd,
      prompt,
      outputSchemaJson: outputSchema,
      modelSelection: input.modelSelection,
    });

    return {
      branch: sanitizeBranchFragment(generated.branch),
    };
  });

  const generateThreadTitle: TextGenerationShape["generateThreadTitle"] = Effect.fn(
    "ClaudeTextGeneration.generateThreadTitle",
  )(function* (input) {
    const { prompt, outputSchema } = buildThreadTitlePrompt({
      message: input.message,
      attachments: input.attachments,
      includeBranch: input.includeBranch === true,
      policy: input.policy,
    });

    const generated = yield* runClaudeJson({
      operation: "generateThreadTitle",
      cwd: input.cwd,
      prompt,
      outputSchemaJson: outputSchema,
      modelSelection: input.modelSelection,
    });

    return {
      title: sanitizeThreadTitle(generated.title),
      ...("branch" in generated && typeof generated.branch === "string"
        ? { branch: sanitizeBranchFragment(generated.branch) }
        : {}),
    };
  });

  return {
    generateCommitMessage,
    generatePrContent,
    generateBranchName,
    generateThreadTitle,
  } satisfies TextGenerationShape;
});
