/**
 * CursorAcpSupport — the Cursor Agent (`cursor-agent acp`) descriptor for the
 * generic ACP driver.
 *
 * Cursor-specific pieces: the `cursor-agent about` health probe with its
 * minimum-version gate for the parameterized model picker, the
 * per-model option mapping (reasoning / context / fast / thinking), bracket
 * traits on model ids, and the `cursor/*` extension methods.
 *
 * Public Docs: https://docs.grok.com/build/cli/headless-scripting#acp (cursor.com/docs/cli/acp redirects here)
 *
 * @module provider/acp/CursorAcpSupport
 */
import {
  CursorSettings,
  type ModelCapabilities,
  type ProviderOptionSelection,
  ProviderDriverKind,
  type ServerProviderAuth,
  type ServerProviderState,
  type ServerProviderWorkspace,
} from "@threadlines/contracts";
import { hideWindowsConsole } from "@threadlines/shared/childProcess";
import {
  getProviderOptionBooleanSelectionValue,
  getProviderOptionStringSelectionValue,
} from "@threadlines/shared/model";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/schema";
import { SessionConfigOption } from "effect-acp/schema";

import { planCliSpawn } from "../../cliSpawn.ts";
import { makeProviderMaintenanceCapabilities } from "../providerMaintenance.ts";
import {
  buildBooleanOptionDescriptor,
  buildSelectOptionDescriptor,
  isCommandMissingCause,
  readCliStartFailure,
  spawnAndCollect,
  withStartFailureReason,
  type CommandResult,
} from "../providerSnapshot.ts";
import type {
  AcpConfigUpdate,
  AcpModelOptionMapping,
  AcpModelOptions,
  AcpProviderDescriptor,
  AcpProviderProbeOutcome,
} from "./AcpProviderDescriptor.ts";
import {
  EMPTY_ACP_MODEL_CAPABILITIES,
  flattenSessionConfigSelectOptions,
  type AcpSelectChoice,
} from "./AcpProviderModels.ts";
import { createModelCapabilities } from "@threadlines/shared/model";
import type { AcpSessionRuntimeShape, AcpSpawnInput } from "./AcpSessionRuntime.ts";
import {
  CursorAskQuestionRequest,
  CursorCreatePlanRequest,
  CursorUpdateTodosRequest,
  extractAskQuestions,
  extractPlanMarkdown,
  extractTodosAsPlan,
} from "./CursorAcpExtension.ts";

const decodeCursorSettings = Schema.decodeSync(CursorSettings);

export const CURSOR_DRIVER_KIND = ProviderDriverKind.make("cursor");
const CURSOR_PARAMETERIZED_MODEL_PICKER_MIN_VERSION_DATE = 2026_04_08;
/** Timeout for `cursor-agent about` — it's slower than a simple `--version` probe. */
const ABOUT_TIMEOUT_MS = 8_000;
/** Timeout for `cursor-agent team list --format json` (fails soft when unavailable or slow). */
const TEAM_LIST_TIMEOUT_MS = 5_000;
const CURSOR_SHELL_INSTALL = {
  executable: "bash",
  args: ["-c", "curl https://cursor.com/install -fsS | bash"],
  lockKey: "cursor-agent",
  displayCommand: "curl https://cursor.com/install -fsS | bash",
} as const;

export const CURSOR_PARAMETERIZED_MODEL_PICKER_CAPABILITIES = {
  _meta: {
    parameterizedModelPicker: true,
  },
} satisfies NonNullable<EffectAcpSchema.InitializeRequest["clientCapabilities"]>;

type CursorSpawnSettings = Pick<CursorSettings, "apiEndpoint" | "binaryPath">;

export function buildCursorCliEndpointArgs(
  cursorSettings: Pick<CursorSettings, "apiEndpoint"> | null | undefined,
): ReadonlyArray<string> {
  const endpoint = cursorSettings?.apiEndpoint?.trim();
  return endpoint && endpoint.length > 0 ? ["-e", endpoint] : [];
}

export function buildCursorAcpSpawnInput(
  cursorSettings: CursorSpawnSettings | null | undefined,
  cwd: string,
  environment?: NodeJS.ProcessEnv,
): AcpSpawnInput {
  return {
    command: cursorSettings?.binaryPath || "cursor-agent",
    args: [...buildCursorCliEndpointArgs(cursorSettings), "acp"],
    cwd,
    ...(environment ? { env: environment } : {}),
  };
}

// ── Model option mapping ──────────────────────────────────────────────

function normalizeCursorReasoningValue(value: string | null | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase();
  switch (normalized) {
    case "none":
    case "minimal":
    case "low":
    case "medium":
    case "high":
    case "max":
      return normalized;
    case "xhigh":
    case "extra-high":
    case "extra high":
      return "xhigh";
    default:
      return undefined;
  }
}

function getCursorConfigOptionCategory(option: EffectAcpSchema.SessionConfigOption): string {
  return option.category?.trim().toLowerCase() ?? "";
}

function isCursorEffortConfigOption(option: EffectAcpSchema.SessionConfigOption): boolean {
  const id = option.id.trim().toLowerCase();
  const name = option.name.trim().toLowerCase();
  return (
    id === "effort" ||
    id === "reasoning" ||
    id === "reasoning_effort" ||
    name === "effort" ||
    name === "reasoning" ||
    name.includes("effort") ||
    name.includes("reasoning")
  );
}

function findCursorEffortConfigOption(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
): EffectAcpSchema.SessionConfigOption | undefined {
  const candidates = configOptions.filter(
    (option) => option.type === "select" && isCursorEffortConfigOption(option),
  );
  return (
    candidates.find((option) => getCursorConfigOptionCategory(option) === "model_option") ??
    candidates.find((option) => {
      const id = option.id.trim().toLowerCase();
      return id === "effort" || id === "reasoning_effort";
    }) ??
    candidates.find((option) => getCursorConfigOptionCategory(option) === "thought_level") ??
    candidates[0]
  );
}

function isCursorContextConfigOption(option: EffectAcpSchema.SessionConfigOption): boolean {
  const id = option.id.trim().toLowerCase();
  const name = option.name.trim().toLowerCase();
  return id === "context" || id === "context_size" || name.includes("context");
}

function isCursorFastConfigOption(option: EffectAcpSchema.SessionConfigOption): boolean {
  const id = option.id.trim().toLowerCase();
  const name = option.name.trim().toLowerCase();
  return id === "fast" || name === "fast" || name.includes("fast mode");
}

function isCursorThinkingConfigOption(option: EffectAcpSchema.SessionConfigOption): boolean {
  const id = option.id.trim().toLowerCase();
  const name = option.name.trim().toLowerCase();
  return id === "thinking" || name.includes("thinking");
}

function isBooleanLikeConfigOption(option: EffectAcpSchema.SessionConfigOption): boolean {
  if (option.type === "boolean") {
    return true;
  }
  if (option.type !== "select") {
    return false;
  }
  const values = new Set(
    flattenSessionConfigSelectOptions(option).map((entry) => entry.value.trim().toLowerCase()),
  );
  return values.has("true") && values.has("false");
}

function getBooleanCurrentValue(
  option: EffectAcpSchema.SessionConfigOption | undefined,
): boolean | undefined {
  if (!option) {
    return undefined;
  }
  if (option.type === "boolean") {
    return option.currentValue;
  }
  if (option.type !== "select") {
    return undefined;
  }
  const normalized = option.currentValue?.trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  return undefined;
}

function findModelConfigOptionByCategory(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
  matcher: (option: EffectAcpSchema.SessionConfigOption) => boolean,
): EffectAcpSchema.SessionConfigOption | undefined {
  return configOptions.find((option) => option.category === "model_config" && matcher(option));
}

function findCursorThinkingConfigOption(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
): EffectAcpSchema.SessionConfigOption | undefined {
  return (
    findModelConfigOptionByCategory(configOptions, isCursorThinkingConfigOption) ??
    configOptions.find(
      (option) =>
        getCursorConfigOptionCategory(option) === "thought_level" &&
        isCursorThinkingConfigOption(option) &&
        isBooleanLikeConfigOption(option),
    )
  );
}

export function buildCursorCapabilitiesFromConfigOptions(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
): ModelCapabilities {
  if (!configOptions || configOptions.length === 0) {
    return EMPTY_ACP_MODEL_CAPABILITIES;
  }

  const reasoningConfig = findCursorEffortConfigOption(configOptions);
  const reasoningEffortLevels =
    reasoningConfig?.type === "select"
      ? flattenSessionConfigSelectOptions(reasoningConfig).flatMap((entry) => {
          const normalizedValue = normalizeCursorReasoningValue(entry.value);
          if (!normalizedValue) {
            return [];
          }
          return [
            {
              value: normalizedValue,
              label: entry.name,
              ...(normalizeCursorReasoningValue(reasoningConfig.currentValue) === normalizedValue
                ? { isDefault: true }
                : {}),
            },
          ];
        })
      : [];

  const contextOption = findModelConfigOptionByCategory(configOptions, isCursorContextConfigOption);
  const contextWindowOptions =
    contextOption?.type === "select"
      ? flattenSessionConfigSelectOptions(contextOption).map((entry) =>
          contextOption.currentValue === entry.value
            ? { value: entry.value, label: entry.name, isDefault: true }
            : { value: entry.value, label: entry.name },
        )
      : [];

  const fastOption = findModelConfigOptionByCategory(configOptions, isCursorFastConfigOption);
  const thinkingOption = findCursorThinkingConfigOption(configOptions);
  const fastCurrentValue = getBooleanCurrentValue(fastOption);
  const thinkingCurrentValue = getBooleanCurrentValue(thinkingOption);
  const optionDescriptors = [
    ...(reasoningEffortLevels.length > 0
      ? [
          buildSelectOptionDescriptor({
            id: "reasoning",
            label: reasoningConfig?.name?.trim() || "Reasoning",
            options: reasoningEffortLevels,
          }),
        ]
      : []),
    ...(contextWindowOptions.length > 0
      ? [
          buildSelectOptionDescriptor({
            id: "contextWindow",
            label: contextOption?.name?.trim() || "Context Window",
            options: contextWindowOptions,
          }),
        ]
      : []),
    ...(fastOption && isBooleanLikeConfigOption(fastOption)
      ? [
          buildBooleanOptionDescriptor({
            id: "fastMode",
            label: fastOption.name?.trim() || "Fast Mode",
            ...(typeof fastCurrentValue === "boolean" ? { currentValue: fastCurrentValue } : {}),
          }),
        ]
      : []),
    ...(thinkingOption && isBooleanLikeConfigOption(thinkingOption)
      ? [
          buildBooleanOptionDescriptor({
            id: "thinking",
            label: thinkingOption.name?.trim() || "Thinking",
            ...(typeof thinkingCurrentValue === "boolean"
              ? { currentValue: thinkingCurrentValue }
              : {}),
          }),
        ]
      : []),
  ];

  return createModelCapabilities({ optionDescriptors });
}

function normalizeCursorConfigOptionToken(value: string | null | undefined): string {
  return (
    value
      ?.trim()
      .toLowerCase()
      .replace(/[\s_-]+/g, "-") ?? ""
  );
}

function findCursorSelectOptionValue(
  configOption: EffectAcpSchema.SessionConfigOption | undefined,
  matcher: (option: AcpSelectChoice) => boolean,
): string | undefined {
  return flattenSessionConfigSelectOptions(configOption).find(matcher)?.value;
}

function findCursorBooleanConfigValue(
  configOption: EffectAcpSchema.SessionConfigOption | undefined,
  requested: boolean,
): string | boolean | undefined {
  if (!configOption) {
    return undefined;
  }
  if (configOption.type === "boolean") {
    return requested;
  }
  return findCursorSelectOptionValue(
    configOption,
    (option) => normalizeCursorConfigOptionToken(option.value) === String(requested),
  );
}

/** Cursor model ids may carry bracket traits (`gpt-5.4[reasoning=high]`); ACP wants the base id. */
export function resolveCursorAcpBaseModelId(model: string | null | undefined): string {
  const trimmed = model?.trim();
  const base = trimmed && trimmed.length > 0 ? trimmed : "default";
  return base.includes("[") ? base.slice(0, base.indexOf("[")) : base;
}

export function resolveCursorAcpConfigUpdates(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): ReadonlyArray<AcpConfigUpdate> {
  if (!configOptions || configOptions.length === 0) {
    return [];
  }

  const updates: Array<AcpConfigUpdate> = [];

  const reasoningOption = findCursorEffortConfigOption(configOptions);
  const requestedReasoning = normalizeCursorReasoningValue(
    getProviderOptionStringSelectionValue(selections, "reasoning"),
  );
  if (reasoningOption && requestedReasoning) {
    const value = findCursorSelectOptionValue(reasoningOption, (option) => {
      const normalizedValue = normalizeCursorReasoningValue(option.value);
      const normalizedName = normalizeCursorReasoningValue(option.name);
      return normalizedValue === requestedReasoning || normalizedName === requestedReasoning;
    });
    if (value) {
      updates.push({ configId: reasoningOption.id, value });
    }
  }

  const contextOption = findModelConfigOptionByCategory(configOptions, isCursorContextConfigOption);
  const requestedContextWindow = getProviderOptionStringSelectionValue(selections, "contextWindow");
  if (contextOption && requestedContextWindow) {
    const value = findCursorSelectOptionValue(
      contextOption,
      (option) =>
        normalizeCursorConfigOptionToken(option.value) ===
          normalizeCursorConfigOptionToken(requestedContextWindow) ||
        normalizeCursorConfigOptionToken(option.name) ===
          normalizeCursorConfigOptionToken(requestedContextWindow),
    );
    if (value) {
      updates.push({ configId: contextOption.id, value });
    }
  }

  const fastOption = findModelConfigOptionByCategory(configOptions, isCursorFastConfigOption);
  const requestedFastMode = getProviderOptionBooleanSelectionValue(selections, "fastMode");
  if (fastOption && typeof requestedFastMode === "boolean") {
    const value = findCursorBooleanConfigValue(fastOption, requestedFastMode);
    if (value !== undefined) {
      updates.push({ configId: fastOption.id, value });
    }
  }

  const thinkingOption = findCursorThinkingConfigOption(configOptions);
  const requestedThinking = getProviderOptionBooleanSelectionValue(selections, "thinking");
  if (thinkingOption && typeof requestedThinking === "boolean") {
    const value = findCursorBooleanConfigValue(thinkingOption, requestedThinking);
    if (value !== undefined) {
      updates.push({ configId: thinkingOption.id, value });
    }
  }

  return updates;
}

const CursorAvailableModels = Schema.Struct({
  models: Schema.Array(
    Schema.Struct({
      value: Schema.String,
      configOptions: Schema.optional(Schema.Array(Schema.Unknown)),
    }),
  ),
});
const decodeCursorAvailableModels = Schema.decodeUnknownOption(CursorAvailableModels);
const decodeSessionConfigOption = Schema.decodeUnknownOption(SessionConfigOption);

/**
 * Cursor's whole catalog with each model's options, from its
 * `cursor/list_available_models` extension. Cursor's ACP mode keeps one model
 * per process and saves every switch as the user's CLI default model
 * (`~/.cursor/cli-config.json`), so reading options by switching models
 * would rewrite the user's default. An option this doesn't know is left out
 * rather than losing the model.
 */
export function listCursorModelOptions(
  acp: AcpSessionRuntimeShape,
): Effect.Effect<ReadonlyArray<AcpModelOptions> | undefined, EffectAcpErrors.AcpError> {
  return acp.request("cursor/list_available_models", {}).pipe(
    Effect.map((response) =>
      Option.match(decodeCursorAvailableModels(response), {
        onNone: () => undefined,
        onSome: ({ models }) =>
          models.map((model) => ({
            slug: model.value,
            configOptions: (model.configOptions ?? []).flatMap((option) =>
              Option.toArray(decodeSessionConfigOption(option)),
            ),
          })),
      }),
    ),
  );
}

export const CURSOR_MODEL_OPTION_MAPPING: AcpModelOptionMapping = {
  capabilitiesFromConfigOptions: buildCursorCapabilitiesFromConfigOptions,
  configUpdatesFromSelections: resolveCursorAcpConfigUpdates,
};

// ── `cursor-agent about` probe ───────────────────────────────────────────────

/** Strip ANSI CSI (including private modes like cursor hide) and OSC escape sequences. */
export function stripCursorAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
}

/**
 * Extract a value from `cursor-agent about` key-value output.
 * Lines look like: `CLI Version         2026.03.20-44cb435`
 */
function extractAboutField(plain: string, key: string): string | undefined {
  const regex = new RegExp(`^${key}\\s{2,}(.+)$`, "mi");
  const match = regex.exec(plain);
  return match?.[1]?.trim();
}

export interface CursorAboutResult {
  readonly version: string | null;
  readonly status: Exclude<ServerProviderState, "disabled">;
  readonly auth: ServerProviderAuth;
  readonly message?: string;
}

interface CursorAboutJsonPayload {
  readonly cliVersion?: unknown;
  readonly latestVersion?: unknown;
  readonly subscriptionTier?: unknown;
  readonly userEmail?: unknown;
}

/** Newest CLI release `cursor-agent about --format json` reports (its own update check). */
export function parseCursorAboutLatestVersion(stdout: string): string | undefined {
  const latest = parseCursorAboutJsonPayload(stdout)?.latestVersion;
  return typeof latest === "string" && latest.trim().length > 0 ? latest.trim() : undefined;
}

export function parseCursorVersionDate(version: string | null | undefined): number | undefined {
  const match = version?.trim().match(/^(\d{4})\.(\d{2})\.(\d{2})(?:\b|-|$)/);
  if (!match) {
    return undefined;
  }
  const [, year, month, day] = match;
  return Number(`${year}${month}${day}`);
}

function toTitleCaseWords(value: string): string {
  return value
    .split(/[\s_-]+/g)
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
}

function cursorSubscriptionLabel(subscriptionType: string | undefined): string | undefined {
  const normalized = subscriptionType?.toLowerCase().replace(/[\s_-]+/g, "");
  if (!normalized) return undefined;
  switch (normalized) {
    case "free":
      return "Free";
    case "plus":
      return "Plus";
    case "pro":
      return "Pro";
    case "proplus":
    case "pro+":
      return "Pro+";
    case "premium":
      return "Premium";
    case "super":
      return "Super";
    case "supergrok":
      return "SuperGrok";
    case "ultra":
      return "Ultra";
    case "team":
      return "Team";
    case "teams":
      return "Teams";
    case "business":
      return "Business";
    case "enterprise":
      return "Enterprise";
    default:
      return toTitleCaseWords(subscriptionType!);
  }
}

function cursorAuthMetadata(
  subscriptionType: string | undefined,
): Pick<ServerProviderAuth, "label" | "type"> | undefined {
  if (!subscriptionType) {
    return undefined;
  }
  const subscriptionLabel = cursorSubscriptionLabel(subscriptionType);
  return {
    type: subscriptionType,
    label: `Cursor ${subscriptionLabel ?? toTitleCaseWords(subscriptionType)} Subscription`,
  };
}

function parseCursorAboutJsonPayload(raw: string): CursorAboutJsonPayload | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    return parsed as CursorAboutJsonPayload;
  } catch {
    return undefined;
  }
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function isCursorAboutJsonFormatUnsupported(result: CommandResult): boolean {
  const lowerOutput = `${result.stdout}\n${result.stderr}`.toLowerCase();
  return (
    lowerOutput.includes("unknown option '--format'") ||
    lowerOutput.includes("unexpected argument '--format'") ||
    lowerOutput.includes("unrecognized option '--format'") ||
    lowerOutput.includes("unknown argument '--format'")
  );
}

const CURSOR_UNAUTHENTICATED_MESSAGE =
  "Cursor Agent isn't signed in. Use Sign in, or run `cursor-agent login` in a terminal.";

function isLoggedOutEmail(userEmail: string): boolean {
  const lowerEmail = userEmail.toLowerCase();
  return (
    lowerEmail === "not logged in" ||
    lowerEmail.includes("login required") ||
    lowerEmail.includes("authentication required")
  );
}

/**
 * Parse the output of `cursor-agent about` (JSON when supported, plain text
 * otherwise) to extract version and authentication status in one probe.
 */
export function parseCursorAboutOutput(result: CommandResult): CursorAboutResult {
  const jsonPayload = parseCursorAboutJsonPayload(result.stdout);
  if (jsonPayload) {
    const version =
      typeof jsonPayload.cliVersion === "string" ? jsonPayload.cliVersion.trim() : null;
    const hasUserEmailField = hasOwn(jsonPayload, "userEmail");
    const userEmail =
      typeof jsonPayload.userEmail === "string" ? jsonPayload.userEmail.trim() : undefined;
    const subscriptionType =
      typeof jsonPayload.subscriptionTier === "string"
        ? jsonPayload.subscriptionTier.trim()
        : undefined;
    const authMetadata = cursorAuthMetadata(subscriptionType);

    if (hasUserEmailField && jsonPayload.userEmail == null) {
      return {
        version,
        status: "error",
        auth: { status: "unauthenticated" },
        message: CURSOR_UNAUTHENTICATED_MESSAGE,
      };
    }

    if (!userEmail) {
      if (result.code === 0) {
        return { version, status: "ready", auth: { status: "unknown", ...authMetadata } };
      }
      return {
        version,
        status: "warning",
        auth: { status: "unknown" },
        message: "Could not verify Cursor Agent authentication status.",
      };
    }

    if (isLoggedOutEmail(userEmail)) {
      return {
        version,
        status: "error",
        auth: { status: "unauthenticated" },
        message: CURSOR_UNAUTHENTICATED_MESSAGE,
      };
    }

    return {
      version,
      status: "ready",
      auth: { status: "authenticated", email: userEmail, ...authMetadata },
    };
  }

  const combined = `${result.stdout}\n${result.stderr}`;
  const lowerOutput = combined.toLowerCase();

  // If the command itself isn't recognised, we're on an old CLI version.
  if (
    lowerOutput.includes("unknown command") ||
    lowerOutput.includes("unrecognized command") ||
    lowerOutput.includes("unexpected argument")
  ) {
    return {
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message:
        "The `cursor-agent about` command is unavailable in this version of the Cursor Agent CLI.",
    };
  }

  const plain = stripCursorAnsi(combined);
  const version = extractAboutField(plain, "CLI Version") ?? null;
  const userEmail = extractAboutField(plain, "User Email");

  if (userEmail === undefined) {
    if (result.code === 0) {
      return { version, status: "ready", auth: { status: "unknown" } };
    }
    return {
      version,
      status: "warning",
      auth: { status: "unknown" },
      message: "Could not verify Cursor Agent authentication status.",
    };
  }

  if (isLoggedOutEmail(userEmail)) {
    return {
      version,
      status: "error",
      auth: { status: "unauthenticated" },
      message: CURSOR_UNAUTHENTICATED_MESSAGE,
    };
  }

  return { version, status: "ready", auth: { status: "authenticated", email: userEmail } };
}

/**
 * Threadlines asks Cursor for its parameterized model picker (base model ids
 * plus per-model option lists). Builds older than 2026.04.08 lack it; newer
 * ones ship it on every release channel.
 */
export function getCursorParameterizedModelPickerUnsupportedMessage(input: {
  readonly version: string | null | undefined;
}): string | undefined {
  const versionDate = parseCursorVersionDate(input.version);
  if (
    versionDate === undefined ||
    versionDate >= CURSOR_PARAMETERIZED_MODEL_PICKER_MIN_VERSION_DATE
  ) {
    return undefined;
  }
  return `Cursor Agent CLI ${input.version} is too old for Threadlines. Run \`cursor-agent update\` to get 2026.04.08 or newer.`;
}

/**
 * Per-instance memory of Cursor teams so transient `team list` failures keep
 * showing the last known teams for the same account, and older CLIs without
 * `team` are not re-probed until the binary version changes.
 */
export interface CursorTeamMemory {
  last?:
    | {
        readonly email: string;
        readonly endpoint: string;
        readonly workspaces: ReadonlyArray<ServerProviderWorkspace>;
      }
    | undefined;
  unsupportedForVersion?: string | undefined;
  /** Incremented on team switches so an older in-flight probe cannot write stale teams back. */
  generation?: number | undefined;
}

export function invalidateCursorTeamMemory(memory: CursorTeamMemory): void {
  memory.last = undefined;
  memory.generation = (memory.generation ?? 0) + 1;
}

export type CursorTeamListResult =
  | { readonly kind: "ok"; readonly workspaces: ReadonlyArray<ServerProviderWorkspace> }
  | { readonly kind: "unsupported" }
  | { readonly kind: "error" };

function isCursorTeamCommandUnsupported(result: CommandResult): boolean {
  const lowerOutput = stripCursorAnsi(`${result.stdout}\n${result.stderr}`).toLowerCase();
  return (
    lowerOutput.includes("unknown command") ||
    lowerOutput.includes("unrecognized command") ||
    lowerOutput.includes("unexpected argument") ||
    lowerOutput.includes("unknown option '--format'") ||
    lowerOutput.includes("unrecognized option '--format'") ||
    lowerOutput.includes("unknown argument '--format'")
  );
}

/**
 * Parse `cursor-agent team list --format json`. Excludes non-selectable teams
 * unless one is currently active (so a user on an expired team can still switch
 * to a selectable one).
 */
export function parseCursorTeamListOutput(result: CommandResult): CursorTeamListResult {
  if (result.code !== 0) {
    return isCursorTeamCommandUnsupported(result) ? { kind: "unsupported" } : { kind: "error" };
  }

  const trimmed = stripCursorAnsi(result.stdout).trim();
  if (!trimmed.startsWith("{")) {
    return isCursorTeamCommandUnsupported(result) ? { kind: "unsupported" } : { kind: "error" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { kind: "error" };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "error" };
  }
  const rawTeams = (parsed as { readonly teams?: unknown }).teams;
  if (!Array.isArray(rawTeams)) {
    return { kind: "error" };
  }

  const seenIds = new Set<string>();
  const workspaces: Array<ServerProviderWorkspace> = [];
  for (const entry of rawTeams) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const record = entry as {
      readonly id?: unknown;
      readonly name?: unknown;
      readonly isActive?: unknown;
      readonly isSelectable?: unknown;
    };
    const id =
      typeof record.id === "number" && Number.isFinite(record.id)
        ? String(record.id)
        : typeof record.id === "string" && record.id.trim().length > 0
          ? record.id.trim()
          : undefined;
    if (!id || seenIds.has(id)) {
      continue;
    }
    const isActive = record.isActive === true;
    const isSelectable = record.isSelectable !== false;
    if (!isSelectable && !isActive) {
      continue;
    }
    seenIds.add(id);
    const name =
      typeof record.name === "string" && record.name.trim().length > 0
        ? record.name.trim()
        : undefined;
    workspaces.push({
      id,
      ...(name ? { name } : {}),
      kind: "team",
      current: isActive,
    });
  }

  return { kind: "ok", workspaces };
}

const runCursorCommand = (
  cursorSettings: CursorSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
) => {
  const plan = planCliSpawn(cursorSettings.binaryPath, args, environment);
  return spawnAndCollect(
    cursorSettings.binaryPath,
    ChildProcess.make(
      plan.command,
      [...plan.args],
      hideWindowsConsole({ ...plan.options, env: environment, stdin: "ignore" }),
    ),
  );
};

const runCursorAboutCommand = (cursorSettings: CursorSettings, environment: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const endpointArgs = buildCursorCliEndpointArgs(cursorSettings);
    const jsonResult = yield* runCursorCommand(
      cursorSettings,
      [...endpointArgs, "about", "--format", "json"],
      environment,
    );
    if (!isCursorAboutJsonFormatUnsupported(jsonResult)) {
      return jsonResult;
    }
    return yield* runCursorCommand(cursorSettings, [...endpointArgs, "about"], environment);
  });

const probeCursorTeams = Effect.fn("probeCursorTeams")(function* (
  cursorSettings: CursorSettings,
  environment: NodeJS.ProcessEnv,
  input: {
    readonly version: string | null;
    readonly email: string;
    readonly teamMemory?: CursorTeamMemory | undefined;
  },
): Effect.fn.Return<
  ReadonlyArray<ServerProviderWorkspace> | undefined,
  never,
  ChildProcessSpawner.ChildProcessSpawner
> {
  const { teamMemory } = input;
  const endpoint = cursorSettings.apiEndpoint?.trim() ?? "";
  const startGeneration = teamMemory?.generation ?? 0;
  const isCurrentGeneration = () => (teamMemory?.generation ?? 0) === startGeneration;

  if (input.version && teamMemory?.unsupportedForVersion === input.version) {
    teamMemory.last = undefined;
    return undefined;
  }

  const teamProbe = yield* runCursorCommand(
    cursorSettings,
    [...buildCursorCliEndpointArgs(cursorSettings), "team", "list", "--format", "json"],
    environment,
  ).pipe(Effect.timeoutOption(TEAM_LIST_TIMEOUT_MS), Effect.result);

  if (teamMemory && !isCurrentGeneration()) {
    // A team switch invalidated memory while this probe was in flight; discard stale output.
    return undefined;
  }

  if (Result.isSuccess(teamProbe) && Option.isSome(teamProbe.success)) {
    const parsedTeams = parseCursorTeamListOutput(teamProbe.success.value);
    if (parsedTeams.kind === "ok") {
      if (teamMemory) {
        teamMemory.unsupportedForVersion = undefined;
        teamMemory.last =
          parsedTeams.workspaces.length > 0
            ? { email: input.email, endpoint, workspaces: parsedTeams.workspaces }
            : undefined;
      }
      return parsedTeams.workspaces.length > 0 ? parsedTeams.workspaces : undefined;
    }
    if (parsedTeams.kind === "unsupported") {
      if (teamMemory) {
        teamMemory.last = undefined;
        if (input.version) {
          teamMemory.unsupportedForVersion = input.version;
        }
      }
      return undefined;
    }
  }

  if (
    teamMemory?.last &&
    teamMemory.last.email === input.email &&
    teamMemory.last.endpoint === endpoint
  ) {
    return teamMemory.last.workspaces;
  }
  if (teamMemory) {
    teamMemory.last = undefined;
  }
  return undefined;
});

/** Single `cursor-agent about` probe: version + auth, minimum-version gate, and teams. */
export const probeCursor = Effect.fn("probeCursor")(function* (
  cursorSettings: CursorSettings,
  environment: NodeJS.ProcessEnv,
  teamMemory?: CursorTeamMemory,
): Effect.fn.Return<AcpProviderProbeOutcome, never, ChildProcessSpawner.ChildProcessSpawner> {
  const aboutProbe = yield* runCursorAboutCommand(cursorSettings, environment).pipe(
    Effect.timeoutOption(ABOUT_TIMEOUT_MS),
    Effect.result,
  );

  if (Result.isFailure(aboutProbe)) {
    const error = aboutProbe.failure;
    return {
      installed: !isCommandMissingCause(error),
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: isCommandMissingCause(error)
        ? "Cursor Agent CLI (`cursor-agent`) is not installed or not on PATH."
        : `Failed to execute Cursor Agent CLI health check: ${error instanceof Error ? error.message : String(error)}.`,
    };
  }

  if (Option.isNone(aboutProbe.success)) {
    return {
      installed: true,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: "Cursor Agent CLI is installed but timed out while running `cursor-agent about`.",
    };
  }

  const parsed = parseCursorAboutOutput(aboutProbe.success.value);
  // `about` fails for many reasons; `--version` failing too means the CLI
  // itself cannot start.
  const startFailure =
    aboutProbe.success.value.code !== 0 && !parsed.version
      ? yield* readCliStartFailure({ binaryPath: cursorSettings.binaryPath, environment })
      : null;
  if (startFailure) {
    return {
      installed: true,
      version: null,
      status: "error",
      runnable: false,
      auth: { status: "unknown" },
      message: withStartFailureReason(
        "Cursor Agent CLI is installed but cannot start.",
        startFailure,
      ),
    };
  }
  const latestVersion = parseCursorAboutLatestVersion(aboutProbe.success.value.stdout);
  const unsupportedMessage = getCursorParameterizedModelPickerUnsupportedMessage({
    version: parsed.version,
  });
  if (unsupportedMessage) {
    if (teamMemory && parsed.auth.status === "unauthenticated") {
      teamMemory.last = undefined;
    }
    return {
      installed: true,
      version: parsed.version,
      status: "error",
      auth: parsed.auth,
      message:
        parsed.auth.status === "unauthenticated" && parsed.message
          ? `${unsupportedMessage} ${parsed.message}`
          : unsupportedMessage,
      skipModelDiscovery: true,
      ...(latestVersion ? { latestVersion } : {}),
    };
  }

  let auth = parsed.auth;
  if (parsed.auth.status === "authenticated") {
    const workspaces = yield* probeCursorTeams(cursorSettings, environment, {
      version: parsed.version,
      email: parsed.auth.email ?? "",
      teamMemory,
    });
    if (workspaces && workspaces.length > 0) {
      auth = { ...parsed.auth, workspaces };
    }
  } else if (teamMemory && parsed.auth.status === "unauthenticated") {
    teamMemory.last = undefined;
  }

  return {
    installed: true,
    version: parsed.version,
    status: parsed.status,
    auth,
    ...(parsed.message ? { message: parsed.message } : {}),
    ...(latestVersion ? { latestVersion } : {}),
  };
});

// ── Descriptor ────────────────────────────────────────────────────────

export function makeCursorAcpDescriptor(options?: {
  readonly teamMemory?: CursorTeamMemory;
}): AcpProviderDescriptor<CursorSettings> {
  return {
    driverKind: CURSOR_DRIVER_KIND,
    presentation: {
      displayName: "Cursor",
      planUpgradeUrl: "https://cursor.com/settings",
      showInteractionModeToggle: true,
    },
    settingsSchema: CursorSettings,
    defaultSettings: () => decodeCursorSettings({}),
    maintenance: makeProviderMaintenanceCapabilities({
      provider: CURSOR_DRIVER_KIND,
      packageName: null,
      updateExecutable: "cursor-agent",
      updateArgs: ["update"],
      updateLockKey: "cursor-agent",
    }),
    // https://docs.grok.com/build/overview#install (cursor.com/docs/cli/installation redirects here; cursor.com/install still installs cursor-agent)
    install: {
      darwin: CURSOR_SHELL_INSTALL,
      linux: CURSOR_SHELL_INSTALL,
      win32: {
        executable: "powershell.exe",
        args: ["-NoProfile", "-Command", "irm 'https://cursor.com/install?win32=true' | iex"],
        lockKey: "cursor-agent",
        displayCommand: "irm 'https://cursor.com/install?win32=true' | iex",
      },
    },
    // Cursor's installer links both names into ~/.local/bin (seen on macOS;
    // the Windows location is not known here).
    installerBinaries: (env, platform) =>
      platform === "win32" || !env.HOME
        ? []
        : ["cursor-agent", "agent"].map((name) => `${env.HOME}/.local/bin/${name}`),
    spawn: buildCursorAcpSpawnInput,
    authMethodId: "cursor_login",
    lazyAuthenticate: true,
    clientCapabilities: CURSOR_PARAMETERIZED_MODEL_PICKER_CAPABILITIES,
    notInstalledMessage: "Cursor Agent CLI (`cursor-agent`) is not installed or not on PATH.",
    probe: (settings, environment) => probeCursor(settings, environment, options?.teamMemory),
    modelOptions: CURSOR_MODEL_OPTION_MAPPING,
    modelCapabilitiesVaryByModel: true,
    listModelOptions: listCursorModelOptions,
    resolveModelId: resolveCursorAcpBaseModelId,
    // Run throwaway text generation in an empty directory so workspace rules,
    // hooks, and MCP configs stay out of title/branch/commit prompts.
    isolateTextGeneration: true,
    earlySessionStart: "supported",
    deferEarlyStartConfig: true,
    standbyWarmUp: true,
    standbyPoolScope: "cwd",
    extensions: {
      source: "acp.cursor.extension",
      register: (context) =>
        Effect.gen(function* () {
          yield* context.acp.handleExtRequest(
            "cursor/ask_question",
            CursorAskQuestionRequest,
            (params) =>
              Effect.gen(function* () {
                yield* context.logNative("cursor/ask_question", params);
                const answers = yield* context.requestUserInput({
                  method: "cursor/ask_question",
                  payload: params,
                  questions: extractAskQuestions(params),
                });
                return { answers };
              }),
          );
          yield* context.acp.handleExtRequest(
            "cursor/create_plan",
            CursorCreatePlanRequest,
            (params) =>
              Effect.gen(function* () {
                yield* context.logNative("cursor/create_plan", params);
                yield* context.emitProposedPlan({
                  method: "cursor/create_plan",
                  payload: params,
                  planMarkdown: extractPlanMarkdown(params),
                });
                return { accepted: true } as const;
              }),
          );
          yield* context.acp.handleExtNotification(
            "cursor/update_todos",
            CursorUpdateTodosRequest,
            (params) =>
              Effect.gen(function* () {
                yield* context.logNative("cursor/update_todos", params);
                yield* context.emitPlanUpdate({
                  method: "cursor/update_todos",
                  payload: params,
                  plan: extractTodosAsPlan(params),
                });
              }),
          );
        }),
    },
  };
}

export const CURSOR_ACP_DESCRIPTOR: AcpProviderDescriptor<CursorSettings> =
  makeCursorAcpDescriptor();
