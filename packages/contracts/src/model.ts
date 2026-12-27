import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind } from "./providerInstance.ts";

export const ProviderOptionDescriptorType = Schema.Literals(["select", "boolean"]);
export type ProviderOptionDescriptorType = typeof ProviderOptionDescriptorType.Type;

export const ProviderOptionChoice = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
  isDefault: Schema.optional(Schema.Boolean),
});
export type ProviderOptionChoice = typeof ProviderOptionChoice.Type;

const ProviderOptionDescriptorBase = {
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
} as const;

export const SelectProviderOptionDescriptor = Schema.Struct({
  ...ProviderOptionDescriptorBase,
  type: Schema.Literal("select"),
  options: Schema.Array(ProviderOptionChoice),
  currentValue: Schema.optional(TrimmedNonEmptyString),
});
export type SelectProviderOptionDescriptor = typeof SelectProviderOptionDescriptor.Type;

export const BooleanProviderOptionDescriptor = Schema.Struct({
  ...ProviderOptionDescriptorBase,
  type: Schema.Literal("boolean"),
  currentValue: Schema.optional(Schema.Boolean),
});
export type BooleanProviderOptionDescriptor = typeof BooleanProviderOptionDescriptor.Type;

export const ProviderOptionDescriptor = Schema.Union([
  SelectProviderOptionDescriptor,
  BooleanProviderOptionDescriptor,
]);
export type ProviderOptionDescriptor = typeof ProviderOptionDescriptor.Type;

export const ProviderOptionSelectionValue = Schema.Union([TrimmedNonEmptyString, Schema.Boolean]);
export type ProviderOptionSelectionValue = typeof ProviderOptionSelectionValue.Type;

export const ProviderOptionSelection = Schema.Struct({
  id: TrimmedNonEmptyString,
  value: ProviderOptionSelectionValue,
});
export type ProviderOptionSelection = typeof ProviderOptionSelection.Type;

export const ModelInputModality = Schema.Literals(["text", "image"]);
export type ModelInputModality = typeof ModelInputModality.Type;

export const ModelUpgradeInfo = Schema.Struct({
  model: TrimmedNonEmptyString,
  modelLink: Schema.optional(TrimmedNonEmptyString),
  upgradeCopy: Schema.optional(TrimmedNonEmptyString),
  migrationMarkdown: Schema.optional(TrimmedNonEmptyString),
  /** When the provider stops serving this model. */
  retiresAt: Schema.optional(IsoDateTime),
});
export type ModelUpgradeInfo = typeof ModelUpgradeInfo.Type;

/**
 * Legacy on-disk shape for provider option selections, kept readable by the
 * decoder so we can tolerate stored data written before the v3 array shape.
 *
 * Persisted historically as `{ effort: "max", fastMode: true, ... }` inside
 * `modelSelection.options`. Migration 026 rewrites stored rows to the
 * canonical array shape, but we still see the legacy form in:
 *   - `settings.json` files from older client builds,
 *   - SQLite databases that have not yet run migration 026,
 *   - any future regression that re-introduces the legacy shape.
 */
const LegacyProviderOptionSelectionsObject = Schema.Record(Schema.String, Schema.Unknown);

const ProviderOptionSelectionsFromLegacyObject = LegacyProviderOptionSelectionsObject.pipe(
  Schema.decodeTo(
    Schema.Array(ProviderOptionSelection),
    SchemaTransformation.transformEffect({
      decode: (record) => Effect.succeed(coerceLegacyOptionsObjectToArray(record)),
      encode: (selections) => Effect.succeed(canonicalSelectionsToLegacyObject(selections)),
    }),
  ),
);

/**
 * Schema for the `options` field of every `ModelSelection` variant.
 *
 * Accepts both:
 *   - the canonical array shape `Array<{ id, value }>` (preferred), and
 *   - the legacy object shape `Record<string, string | boolean | …>` from
 *     pre-migration data.
 *
 * Always normalizes to the canonical array on decode and re-encodes as the
 * canonical array, so any legacy storage gets cleaned up the next time the
 * containing record is written back.
 */
export const ProviderOptionSelections = Schema.Union([
  Schema.Array(ProviderOptionSelection),
  ProviderOptionSelectionsFromLegacyObject,
]);
export type ProviderOptionSelections = typeof ProviderOptionSelections.Type;

function coerceLegacyOptionsObjectToArray(
  record: Record<string, unknown>,
): ReadonlyArray<ProviderOptionSelection> {
  const entries: Array<ProviderOptionSelection> = [];
  for (const [rawKey, rawValue] of Object.entries(record)) {
    const id = typeof rawKey === "string" ? rawKey.trim() : "";
    if (id.length === 0) continue;
    if (typeof rawValue === "string") {
      const trimmed = rawValue.trim();
      if (trimmed.length > 0) entries.push({ id, value: trimmed });
    } else if (typeof rawValue === "boolean") {
      entries.push({ id, value: rawValue });
    }
    // Drop anything else (numbers, null, nested objects/arrays) to match the
    // permissive normalization performed by migration 026.
  }
  return entries;
}

function canonicalSelectionsToLegacyObject(
  selections: ReadonlyArray<ProviderOptionSelection>,
): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (const { id, value } of selections) {
    out[id] = value;
  }
  return out;
}

export const ModelCapabilities = Schema.Struct({
  optionDescriptors: Schema.optional(Schema.Array(ProviderOptionDescriptor)),
  inputModalities: Schema.optional(Schema.Array(ModelInputModality)),
  supportsPersonality: Schema.optional(Schema.Boolean),
});
export type ModelCapabilities = typeof ModelCapabilities.Type;

const CODEX_DRIVER_KIND = ProviderDriverKind.make("codex");
const CLAUDE_DRIVER_KIND = ProviderDriverKind.make("claudeAgent");
const CURSOR_DRIVER_KIND = ProviderDriverKind.make("cursor");
const OPENCODE_DRIVER_KIND = ProviderDriverKind.make("opencode");
const FX_DRIVER_KIND = ProviderDriverKind.make("fx");
const ANTIGRAVITY_DRIVER_KIND = ProviderDriverKind.make("antigravity");
const MUSE_DRIVER_KIND = ProviderDriverKind.make("muse");
const GROK_DRIVER_KIND = ProviderDriverKind.make("grok");
const PI_DRIVER_KIND = ProviderDriverKind.make("pi");
const ACP_REGISTRY_DRIVER_KIND = ProviderDriverKind.make("acpRegistry");

/**
 * Offline Antigravity fallback: the Gemini model family the live catalog
 * marks as current on a new account. Effort is a separate option.
 */
export const DEFAULT_ANTIGRAVITY_MODEL = "gemini-3.8-flash";

/**
 * Offline Muse Code fallback. The live `model/list` catalog (signed in)
 * replaces it, and its `isDefault` row wins over this one.
 */
export const DEFAULT_MUSE_MODEL = "muse-spark-1.3";

/**
 * Offline Grok fallback. The live catalog Grok lists at `initialize` (or in
 * the session) replaces it as soon as the provider probe succeeds.
 */
export const DEFAULT_GROK_MODEL = "grok-4.7";

/**
 * Pi's own default: whatever model the user chose in Pi. Pi's catalog is the
 * user's (`provider/id` slugs across every provider they signed in to), so
 * there is no single model to fall back to.
 */
export const DEFAULT_PI_MODEL = "default";

/**
 * Offline fx fallback. fx routes through Vercel AI Gateway by default; the
 * live ACP catalog replaces this as soon as the provider probe succeeds.
 */
export const DEFAULT_FX_MODEL = "moonshotai/kimi-k3";

/**
 * Offline Codex fallback used only when the provider has not reported a live
 * default model yet. Normal UI selection should prefer the model marked
 * `isDefault` by the active Codex instance.
 */
export const DEFAULT_MODEL = "gpt-6.3-astra";

/**
 * Default model for generated text (thread titles, branch names, commit
 * messages, PR copy). These are short, structured, latency-sensitive calls, so
 * the default is a small fast model rather than the agent default.
 */
export const DEFAULT_GIT_TEXT_GENERATION_MODEL = "gpt-5.6-luna";

/**
 * Reasoning effort applied to text generation when the selection carries no
 * explicit choice. Shared with the Codex text generation runner so the value
 * the settings UI shows is the value the CLI is invoked with.
 */
export const DEFAULT_GIT_TEXT_GENERATION_REASONING_EFFORT = "medium";

/** Default option selections paired with `DEFAULT_GIT_TEXT_GENERATION_MODEL`. */
export const DEFAULT_GIT_TEXT_GENERATION_OPTIONS: ReadonlyArray<ProviderOptionSelection> = [
  { id: "reasoningEffort", value: DEFAULT_GIT_TEXT_GENERATION_REASONING_EFFORT },
];

/** Used only while the provider hasn't said which model is its default. */
export const DEFAULT_MODEL_BY_PROVIDER: Partial<Record<ProviderDriverKind, string>> = {
  [CODEX_DRIVER_KIND]: DEFAULT_MODEL,
  [CLAUDE_DRIVER_KIND]: "claude-opus-5-5",
  [CURSOR_DRIVER_KIND]: "auto",
  [OPENCODE_DRIVER_KIND]: "openai/gpt-5",
  [FX_DRIVER_KIND]: DEFAULT_FX_MODEL,
  [ANTIGRAVITY_DRIVER_KIND]: DEFAULT_ANTIGRAVITY_MODEL,
  [MUSE_DRIVER_KIND]: DEFAULT_MUSE_MODEL,
  [GROK_DRIVER_KIND]: DEFAULT_GROK_MODEL,
  [PI_DRIVER_KIND]: DEFAULT_PI_MODEL,
};

/**
 * What to use when the provider doesn't list its `DEFAULT_MODEL_BY_PROVIDER`,
 * best first. An older Claude Code can't run Opus 5.5, and without these it
 * would get the first model in its list, a Fable.
 */
export const OLDER_DEFAULT_MODELS_BY_PROVIDER: Partial<
  Record<ProviderDriverKind, ReadonlyArray<string>>
> = {
  [CLAUDE_DRIVER_KIND]: ["claude-sonnet-5-5", "claude-sonnet-5"],
};

/** Per-provider text generation model defaults. */
export const DEFAULT_GIT_TEXT_GENERATION_MODEL_BY_PROVIDER: Partial<
  Record<ProviderDriverKind, string>
> = {
  [CODEX_DRIVER_KIND]: DEFAULT_GIT_TEXT_GENERATION_MODEL,
  [CLAUDE_DRIVER_KIND]: "claude-haiku-4-5",
  [CURSOR_DRIVER_KIND]: "composer-2",
  [OPENCODE_DRIVER_KIND]: "openai/gpt-5",
  [FX_DRIVER_KIND]: DEFAULT_FX_MODEL,
  [ANTIGRAVITY_DRIVER_KIND]: DEFAULT_ANTIGRAVITY_MODEL,
  [MUSE_DRIVER_KIND]: DEFAULT_MUSE_MODEL,
  [GROK_DRIVER_KIND]: DEFAULT_GROK_MODEL,
  [PI_DRIVER_KIND]: DEFAULT_PI_MODEL,
};

export const MODEL_SLUG_ALIASES_BY_PROVIDER: Partial<
  Record<ProviderDriverKind, Record<string, string>>
> = {
  [CODEX_DRIVER_KIND]: {
    "6.3": "gpt-6.3-astra",
    "gpt-6.3": "gpt-6.3-astra",
    astra: "gpt-6.3-astra",
    "6.3-astra": "gpt-6.3-astra",
    "5.6": "gpt-5.6-sol",
    "gpt-5.6": "gpt-5.6-sol",
    sol: "gpt-5.6-sol",
    "5.6-sol": "gpt-5.6-sol",
    terra: "gpt-5.6-terra",
    "5.6-terra": "gpt-5.6-terra",
    luna: "gpt-5.6-luna",
    "5.6-luna": "gpt-5.6-luna",
    "gpt-5-codex": "gpt-5.5",
    "5.5": "gpt-5.5",
    "gpt-5.5-codex": "gpt-5.5",
    "5.4": "gpt-5.4",
    "5.3": "gpt-5.3-codex",
    "gpt-5.3": "gpt-5.3-codex",
    "5.3-spark": "gpt-5.3-codex-spark",
    "gpt-5.3-spark": "gpt-5.3-codex-spark",
  },
  [CLAUDE_DRIVER_KIND]: {
    // Bare family names (`fable`, `opus`, `sonnet`, `haiku`, and their `[1m]`
    // forms) have no entry: Claude Code resolves them, per account and to the
    // newest model, so they are passed to it as written.
    "fable-5.2": "claude-fable-5-2",
    "claude-fable-5.2": "claude-fable-5-2",
    "claude-fable-5-2[1m]": "claude-fable-5-2",
    "fable-5.1": "claude-fable-5-1",
    "claude-fable-5.1": "claude-fable-5-1",
    "claude-fable-5-1[1m]": "claude-fable-5-1",
    "fable-5": "claude-fable-5",
    "claude-opus-5-6[1m]": "claude-opus-5-6",
    "opus-5.5": "claude-opus-5-5",
    "claude-opus-5.5": "claude-opus-5-5",
    "claude-opus-5-5[1m]": "claude-opus-5-5",
    "opus-5": "claude-opus-5",
    "claude-opus-5[1m]": "claude-opus-5",
    "opus-4.8": "claude-opus-4-8",
    "claude-opus-4.8": "claude-opus-4-8",
    "opus-4.7": "claude-opus-4-7",
    "claude-opus-4.7": "claude-opus-4-7",
    "opus-4.6": "claude-opus-4-6",
    "claude-opus-4.6": "claude-opus-4-6",
    "claude-opus-4-6-20251117": "claude-opus-4-6",
    "claude-sonnet-5-6[1m]": "claude-sonnet-5-6",
    "sonnet-5.5": "claude-sonnet-5-5",
    "claude-sonnet-5.5": "claude-sonnet-5-5",
    "claude-sonnet-5-5[1m]": "claude-sonnet-5-5",
    "sonnet-5": "claude-sonnet-5",
    "sonnet-4.6": "claude-sonnet-4-6",
    "claude-sonnet-4.6": "claude-sonnet-4-6",
    "claude-sonnet-4-6-20251117": "claude-sonnet-4-6",
    "haiku-5.5": "claude-haiku-5-5",
    "claude-haiku-5.5": "claude-haiku-5-5",
    "claude-haiku-5-5[1m]": "claude-haiku-5-5",
    "haiku-4.5": "claude-haiku-4-5",
    "claude-haiku-4.5": "claude-haiku-4-5",
    "claude-haiku-4-5-20251001": "claude-haiku-4-5",
  },
  [CURSOR_DRIVER_KIND]: {
    composer: "composer-2",
    "composer-1.5": "composer-1.5",
    "composer-1": "composer-1.5",
    "opus-4.6-thinking": "claude-opus-4-6",
    "opus-4.6": "claude-opus-4-6",
    "sonnet-4.6-thinking": "claude-sonnet-4-6",
    "sonnet-4.6": "claude-sonnet-4-6",
    "opus-4.5-thinking": "claude-opus-4-5",
    "opus-4.5": "claude-opus-4-5",
  },
  [OPENCODE_DRIVER_KIND]: {},
  [FX_DRIVER_KIND]: {},
  [ANTIGRAVITY_DRIVER_KIND]: {},
  [MUSE_DRIVER_KIND]: {},
  [GROK_DRIVER_KIND]: {},
  [PI_DRIVER_KIND]: {},
};

// ── Provider display names ────────────────────────────────────────────

export const PROVIDER_DISPLAY_NAMES: Partial<Record<ProviderDriverKind, string>> = {
  [CODEX_DRIVER_KIND]: "Codex",
  [CLAUDE_DRIVER_KIND]: "Claude",
  [CURSOR_DRIVER_KIND]: "Grok Build",
  [OPENCODE_DRIVER_KIND]: "OpenCode",
  [FX_DRIVER_KIND]: "fx",
  [ANTIGRAVITY_DRIVER_KIND]: "Antigravity",
  [MUSE_DRIVER_KIND]: "Muse Code",
  [GROK_DRIVER_KIND]: "Grok",
  [PI_DRIVER_KIND]: "Pi",
  // Each community agent shows under its own name; this names the kind.
  [ACP_REGISTRY_DRIVER_KIND]: "Community agent",
};
