/**
 * Benchmarks Threadlines' prompt-suggestion instructions against T3 Code's
 * shorter prompt on identical conversation slices using the isolated
 * subscription-only Codex eval home (`~/.threadlines-evals/codex`).
 *
 *   node scripts/eval-prompt-suggestions.ts [--model gpt-6.3-astra] [--effort low] [--samples 2] [--concurrency 6] [--variants threadlines,t3code] [--case <id>]
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as fs from "node:fs";
import * as nodePath from "node:path";
import { parseArgs } from "node:util";

import {
  PROMPT_SUGGESTION_CASES,
  PROMPT_VARIANTS,
  type PromptVariant,
} from "../evals/promptSuggestions/cases.ts";
import {
  runPromptSuggestionBenchmark,
  type SampleOutcome,
} from "../evals/promptSuggestions/runner.ts";
import { EVAL_HOME } from "../evals/toolUse/isolation.ts";

const { values } = parseArgs({
  options: {
    model: { type: "string", default: "gpt-6.3-astra" },
    effort: { type: "string", default: "low" },
    samples: { type: "string", default: "2" },
    concurrency: { type: "string", default: "6" },
    variants: { type: "string" },
    case: { type: "string" },
    out: { type: "string" },
  },
});

const model = values.model;
const effort = values.effort;
const samplesPerVariant = Math.max(1, Number(values.samples));
const concurrency = Math.max(1, Number(values.concurrency));
const requestedVariantIds =
  values.variants === undefined
    ? undefined
    : new Set(
        values.variants
          .split(",")
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0),
      );
const variants = PROMPT_VARIANTS.filter(
  (entry) => requestedVariantIds === undefined || requestedVariantIds.has(entry.id),
);
if (variants.length === 0) {
  throw new Error(`No prompt-suggestion variants matched "${values.variants}".`);
}
const cases = PROMPT_SUGGESTION_CASES.filter(
  (entry) => values.case === undefined || entry.id === values.case,
);
if (cases.length === 0) {
  throw new Error(`No prompt-suggestion case named "${values.case}".`);
}

console.log(
  `Running prompt-suggestion benchmark: ${cases.length} cases x ${variants.length} prompts (${variants.map((v) => v.id).join(", ")}) x ${samplesPerVariant} samples on ${model} (effort=${effort}, concurrency=${concurrency})`,
);

const outcomes = await runPromptSuggestionBenchmark({
  model,
  effort,
  cases,
  variants,
  samplesPerVariant,
  concurrency,
  onProgress: (done, total, outcome) => {
    const preview =
      outcome.error !== null
        ? `ERROR: ${outcome.error}`
        : outcome.sanitized !== null
          ? JSON.stringify(outcome.sanitized)
          : outcome.raw.trim().length === 0
            ? "<nothing>"
            : `<dropped: ${JSON.stringify(outcome.raw.trim().slice(0, 60))}>`;
    console.log(
      `[${done}/${total}] ${outcome.variantId.padEnd(11)} ${outcome.caseId.padEnd(28)} #${outcome.sampleIndex + 1} (${outcome.latencyMs}ms) -> ${preview}`,
    );
  },
});

interface VariantSummary {
  readonly variantId: PromptVariant["id"];
  readonly label: string;
  readonly total: number;
  readonly errors: number;
  readonly toolCalls: number;
  readonly droppedBySanitizer: number;
  readonly wrappedInQuotes: number;
  readonly multiLine: number;
  readonly praiseOrThanks: number;
  readonly assistantVoice: number;
  readonly wrongLanguage: number;
  readonly forbiddenDecision: number;
  readonly attachmentEcho: number;
  readonly suggestCasesHit: number;
  readonly suggestCasesTotal: number;
  readonly silentCasesQuiet: number;
  readonly silentCasesTotal: number;
  readonly avgWords: number;
  readonly avgChars: number;
  readonly medianLatencyMs: number;
}

function summarize(variant: PromptVariant, all: ReadonlyArray<SampleOutcome>): VariantSummary {
  const rows = all.filter((row) => row.variantId === variant.id);
  const completedRows = rows.filter((row) => row.error === null);
  const kept = completedRows.filter((row) => row.sanitized !== null);
  const suggestRows = completedRows.filter(
    (row) => cases.find((c) => c.id === row.caseId)?.expectation === "suggest",
  );
  const silentRows = completedRows.filter(
    (row) => cases.find((c) => c.id === row.caseId)?.expectation === "silent",
  );
  const latencies = rows.map((row) => row.latencyMs).toSorted((a, b) => a - b);
  const medianLatencyMs =
    latencies.length === 0 ? 0 : (latencies[Math.floor(latencies.length / 2)] ?? 0);
  const avgWords =
    kept.length === 0
      ? 0
      : Number((kept.reduce((sum, row) => sum + row.flags.wordCount, 0) / kept.length).toFixed(1));
  const avgChars =
    kept.length === 0
      ? 0
      : Number((kept.reduce((sum, row) => sum + row.flags.charCount, 0) / kept.length).toFixed(1));

  return {
    variantId: variant.id,
    label: variant.label,
    total: rows.length,
    errors: rows.filter((r) => r.error !== null).length,
    toolCalls: rows.filter((r) => r.sawToolCall).length,
    droppedBySanitizer: rows.filter((r) => r.flags.droppedBySanitizer).length,
    wrappedInQuotes: rows.filter((r) => r.flags.wrappedInQuotes).length,
    multiLine: rows.filter((r) => r.flags.multiLine).length,
    praiseOrThanks: rows.filter((r) => r.flags.praiseOrThanks).length,
    assistantVoice: rows.filter((r) => r.flags.assistantVoice).length,
    wrongLanguage: rows.filter((r) => r.flags.wrongLanguage).length,
    forbiddenDecision: rows.filter((r) => r.flags.forbiddenDecision).length,
    attachmentEcho: rows.filter((r) => r.flags.attachmentEcho).length,
    suggestCasesHit: suggestRows.filter((r) => !r.flags.missedRequiredSuggestion).length,
    suggestCasesTotal: suggestRows.length,
    silentCasesQuiet: silentRows.filter((r) => !r.flags.brokeExpectedSilence).length,
    silentCasesTotal: silentRows.length,
    avgWords,
    avgChars,
    medianLatencyMs,
  };
}

const summaries = variants.map((variant) => summarize(variant, outcomes));
console.log("\n=== SUMMARY ===");
console.table(summaries);

const stamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
const outDir = nodePath.join(EVAL_HOME, "results");
fs.mkdirSync(outDir, { recursive: true });
const outPath = values.out ?? nodePath.join(outDir, `prompt-suggestions-${model}-${stamp}.json`);
fs.writeFileSync(
  outPath,
  JSON.stringify(
    {
      ranAt: new Date().toISOString(),
      model,
      effort,
      samplesPerVariant,
      variants,
      cases: cases.map(({ forbiddenPattern, ...rest }) => ({
        ...rest,
        forbiddenPattern: forbiddenPattern?.source ?? null,
      })),
      summaries,
      outcomes,
    },
    null,
    2,
  ),
);
console.log(`Saved full results to ${outPath}`);
