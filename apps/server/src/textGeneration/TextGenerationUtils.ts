import { TextGenerationError } from "@threadlines/contracts";
import { parseChildProcessExitSignal } from "@threadlines/shared/childProcess";
import * as Schema from "effect/Schema";

const isTextGenerationError = Schema.is(TextGenerationError);

/**
 * Convert an Effect Schema to a flat JSON Schema object, inlining `$defs` when
 * present. Objects are closed (`additionalProperties: false`), which strict
 * structured output requires; Effect leaves them open by default.
 */
export function toJsonSchemaObject(schema: Schema.Top): unknown {
  const document = Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" });
  if (document.definitions && Object.keys(document.definitions).length > 0) {
    return { ...document.schema, $defs: document.definitions };
  }
  return document.schema;
}

/** Truncate a text section to `maxChars`, appending a `[truncated]` marker when needed. */
export function limitSection(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const truncated = value.slice(0, maxChars);
  return `${truncated}\n\n[truncated]`;
}

/** Normalise a raw commit subject to imperative-mood, ≤72 chars, no trailing period. */
export function sanitizeCommitSubject(raw: string): string {
  const singleLine = raw.trim().split(/\r?\n/g)[0]?.trim() ?? "";
  const withoutTrailingPeriod = singleLine.replace(/[.]+$/g, "").trim();
  if (withoutTrailingPeriod.length === 0) {
    return "Update project files";
  }

  if (withoutTrailingPeriod.length <= 72) {
    return withoutTrailingPeriod;
  }
  return withoutTrailingPeriod.slice(0, 72).trimEnd();
}

/** Normalise a raw PR title to a single line with a sensible fallback. */
export function sanitizePrTitle(raw: string): string {
  const singleLine = raw.trim().split(/\r?\n/g)[0]?.trim() ?? "";
  if (singleLine.length > 0) {
    return singleLine;
  }
  return "Update project changes";
}

/** Normalise a raw thread title to a compact single-line sidebar-safe label. */
export function sanitizeThreadTitle(raw: string): string {
  const normalized = raw
    .trim()
    .split(/\r?\n/g)[0]
    ?.trim()
    .replace(/^['"`]+|['"`]+$/g, "")
    .trim()
    .replace(/\s+/g, " ");

  if (!normalized || normalized.trim().length === 0) {
    return "New thread";
  }

  if (normalized.length <= 50) {
    return normalized;
  }

  return `${normalized.slice(0, 47).trimEnd()}...`;
}

/** CLI name to human-readable label, e.g. "codex" → "Codex CLI (`codex`)" */
function cliLabel(cliName: string): string {
  const capitalized = cliName.charAt(0).toUpperCase() + cliName.slice(1);
  return `${capitalized} CLI (\`${cliName}\`)`;
}

/**
 * Normalize an unknown error from a CLI text generation process into a
 * typed `TextGenerationError`. Parameterized by CLI name so both Codex
 * and Claude (and future providers) can share the same logic.
 */
export function normalizeCliError(
  cliName: string,
  operation: string,
  error: unknown,
  fallback: string,
): TextGenerationError {
  if (isTextGenerationError(error)) {
    return error;
  }

  if (error instanceof Error) {
    const lower = error.message.toLowerCase();
    if (
      error.message.includes(`Command not found: ${cliName}`) ||
      lower.includes(`spawn ${cliName}`) ||
      lower.includes("enoent")
    ) {
      return new TextGenerationError({
        operation,
        detail: `${cliLabel(cliName)} is required but not available on PATH.`,
        cause: error,
      });
    }
    return new TextGenerationError({
      operation,
      detail: `${fallback}: ${error.message}`,
      cause: error,
    });
  }

  return new TextGenerationError({
    operation,
    detail: fallback,
    cause: error,
  });
}

/**
 * Formats a `TextGenerationError` when reading a CLI child's `exitCode` fails
 * (typically because the OS killed it with a signal like `SIGABRT` on a broken
 * dynamic library), preserving any stderr/stdout already collected.
 */
export function formatCliExitStatusError(input: {
  readonly cliName: string;
  readonly displayName: string;
  readonly operation: string;
  readonly cause: unknown;
  readonly outputDetail: string;
}): TextGenerationError {
  const signal = parseChildProcessExitSignal(input.cause);
  if (signal) {
    return new TextGenerationError({
      operation: input.operation,
      detail:
        input.outputDetail.length > 0
          ? `${input.displayName} CLI command exited with signal ${signal}: ${input.outputDetail}`
          : `${input.displayName} CLI command exited with signal ${signal}.`,
      cause: input.cause,
    });
  }
  const fallback = `Failed to read ${input.displayName} CLI exit code`;
  const normalized = normalizeCliError(input.cliName, input.operation, input.cause, fallback);
  if (input.outputDetail.length === 0) {
    return normalized;
  }
  return new TextGenerationError({
    operation: input.operation,
    detail: `${normalized.detail}: ${input.outputDetail}`,
    cause: input.cause,
  });
}
