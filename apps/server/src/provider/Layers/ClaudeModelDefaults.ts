/**
 * The reasoning level Claude Code runs each of its models at when none is
 * chosen, asked of Claude Code itself.
 *
 * Its model list names a model's levels but not the default among them. A
 * running session does know: switch it to the model, clear the level, and its
 * settings report the level the next message would run at. Both are answered
 * inside the CLI, with no request to Anthropic and nothing written to disk.
 */
import {
  type ModelInfo as ClaudeModelInfo,
  type Query as ClaudeQuery,
} from "@anthropic-ai/claude-agent-sdk";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** A row of Claude Code's model list, with what it said about running the model. */
export type ClaudeReportedModel = ClaudeModelInfo & {
  /** The level the model runs at when none is chosen. Absent when Claude Code did not say. */
  readonly defaultEffort?: string;
  /** The id the list gave the model, where Claude Code runs it under another. */
  readonly listedModel?: string;
};

/** The SDK has `getSettings` but leaves it out of its published types. */
type ClaudeSettingsQuery = Partial<Pick<ClaudeQuery, "applyFlagSettings">> & {
  readonly getSettings?: () => Promise<unknown>;
};

const ClaudeSettingsAnswer = Schema.Struct({
  applied: Schema.Struct({
    model: Schema.String,
    effort: Schema.optional(Schema.NullOr(Schema.String)),
  }),
});
type ClaudeAppliedModel = (typeof ClaudeSettingsAnswer.Type)["applied"];
const decodeSettingsAnswer = Schema.decodeUnknownOption(ClaudeSettingsAnswer);

const modelIdOf = (model: ClaudeModelInfo): string => (model.resolvedModel ?? model.value).trim();

const withoutContextSuffix = (modelId: string): string => modelId.replace(/\[1m\]$/i, "");
const hasContextSuffix = (modelId: string): boolean => withoutContextSuffix(modelId) !== modelId;

/**
 * `models` with each one's default level, and its id as Claude Code writes it:
 * it drops the `[1m]` suffix from a model whose 1M window is its only one, and
 * keeps it where the window is a choice.
 *
 * A row Claude Code gives no answer for comes back as it was, so a CLI without
 * these requests, or one slower than `timeoutMs`, still has its list. The
 * session is left on the last model asked about, so it must not be one that
 * goes on to chat. Never rejects.
 */
export async function withClaudeModelDefaults(
  session: ClaudeSettingsQuery,
  models: ReadonlyArray<ClaudeModelInfo>,
  timeoutMs: number,
): Promise<ReadonlyArray<ClaudeReportedModel>> {
  if (
    typeof session.applyFlagSettings !== "function" ||
    typeof session.getSettings !== "function" ||
    timeoutMs <= 0
  ) {
    return models;
  }

  const answers = new Map<string, ClaudeAppliedModel>();
  let expired = false;
  const askEach = async () => {
    // One at a time: each answer is about the model the session is on. The
    // `[1m]` ids go first, so a session still on a model's plain id never
    // passes for an answer about its 1M window.
    const ids = [...new Set(models.map(modelIdOf))].toSorted(
      (a, b) => Number(hasContextSuffix(b)) - Number(hasContextSuffix(a)),
    );
    for (const id of ids) {
      if (expired) return;
      try {
        await session.applyFlagSettings?.({ model: id, effortLevel: null });
        const answer = decodeSettingsAnswer(await session.getSettings?.());
        if (Option.isNone(answer)) continue;
        // A model the account's policy rules out leaves the session on the
        // one before it, without an error. That answer is not about this one.
        const { applied } = answer.value;
        if (applied.model === id || applied.model === withoutContextSuffix(id)) {
          answers.set(id, applied);
        }
      } catch {
        // No answer for this model. The next may have one.
      }
    }
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([askEach(), deadline]);
  } finally {
    expired = true;
    clearTimeout(timer);
  }

  return models.map((model) => {
    const answer = answers.get(modelIdOf(model));
    return answer
      ? {
          ...model,
          resolvedModel: answer.model,
          ...(answer.model === modelIdOf(model) ? {} : { listedModel: modelIdOf(model) }),
          ...(answer.effort ? { defaultEffort: answer.effort } : {}),
        }
      : model;
  });
}
