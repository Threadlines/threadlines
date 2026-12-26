import {
  type ClaudeSettings,
  LEGACY_RUNTIME_MODES,
  type ModelCapabilities,
  type ModelSelection,
  type ProviderOptionDescriptor,
  ProviderDriverKind,
  RUNTIME_MODES,
  type ServerProvider,
  type ServerProviderAccountTokenUsage,
  type ServerProviderAccountUsage,
  type ServerProviderAuthCapabilities,
  type ServerProviderModel,
  type ServerProviderSignInEnds,
  type ServerProviderSlashCommand,
} from "@threadlines/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { hideWindowsConsole, makeCommandWithShell } from "@threadlines/shared/childProcess";
import { withUsualCommandLookup } from "@threadlines/shared/windowsCommandLookup";
import { planCliSpawn } from "../../cliSpawn.ts";
import { deleteEnvVars, readEnvVar } from "../ProviderInstanceEnvironment.ts";
import {
  createModelCapabilities,
  getProviderOptionCurrentValue,
  getProviderOptionDescriptors,
  normalizeModelSlug,
} from "@threadlines/shared/model";
import { compareSemverVersions } from "@threadlines/shared/semver";
import {
  type Query as ClaudeQuery,
  query as claudeQuery,
  type SettingSource as ClaudeSettingSource,
  type SlashCommand as ClaudeSlashCommand,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";

import {
  buildBooleanOptionDescriptor,
  buildSelectOptionDescriptor,
  buildServerProvider,
  detailFromResult,
  extractAuthBoolean,
  isCommandMissingCause,
  parseGenericCliVersion,
  providerModelsFromSettings,
  spawnAndCollect,
  type ServerProviderDraft,
} from "../providerSnapshot.ts";
import { detectProviderBinary } from "../providerDetection.ts";
import {
  claudeSdkExecutable,
  makeClaudeEnvironment,
  resolveClaudeConfigDir,
  resolveClaudeHomePath,
} from "../Drivers/ClaudeHome.ts";
import { claudeGoalMaxConditionChars, supportsClaudeGoals } from "../Drivers/ClaudeGoals.ts";
import { type ClaudeReportedModel, withClaudeModelDefaults } from "./ClaudeModelDefaults.ts";
import {
  carryClaudeAccountUsageForward,
  CLAUDE_CODE_OAUTH_TOKEN_ENV,
  type ClaudeGetUsageAnswer,
  type ClaudeStoredSignIn,
  type ClaudeUsageCheck,
  type ClaudeUsageUnavailableReason,
  checkClaudeSignInRenewalDue,
  claudeUsageCheckFromGetUsage,
  claudeUsageUnavailable,
  hasClaudeChatOnlyToken,
  preferNewerClaudeUsageReadings,
} from "./ClaudeUsage.ts";

const DEFAULT_CLAUDE_MODEL_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [],
});

const PROVIDER = ProviderDriverKind.make("claudeAgent");
const CLAUDE_GOAL_CAPABILITIES = {
  pause: false,
  tokenBudget: false,
  progress: "checks",
} as const;

const CLAUDE_PRESENTATION = {
  displayName: "Claude",
  showInteractionModeToggle: true,
  supportedRuntimeModes: RUNTIME_MODES,
  goalCapabilities: CLAUDE_GOAL_CAPABILITIES,
} as const;

function claudeGoalCapabilitiesForVersion(version: string | null | undefined) {
  return supportsClaudeGoals(version)
    ? { ...CLAUDE_GOAL_CAPABILITIES, maxObjectiveChars: claudeGoalMaxConditionChars(version) }
    : null;
}
/**
 * Models that predate the auto permission mode classifier. Auto mode needs
 * Opus 4.6+ or Sonnet 4.6-class models; the adapter clamps these to
 * acceptEdits and the UI hides the Auto option for them.
 * https://code.claude.com/docs/en/permission-modes#eliminate-prompts-with-auto-mode
 */
const CLAUDE_AUTO_MODE_UNSUPPORTED_SLUGS: ReadonlySet<string> = new Set([
  "claude-opus-4-5",
  "claude-haiku-4-5",
]);

export function claudeModelSupportsAutoRuntimeMode(modelSlug: string | null | undefined): boolean {
  return modelSlug ? !CLAUDE_AUTO_MODE_UNSUPPORTED_SLUGS.has(modelSlug) : true;
}
// Claude Code 2.1.284 made Ultracode its own setting that works at any effort
// level. Older CLIs only know it as an effort level that forces Extra High.
const MINIMUM_CLAUDE_ULTRACODE_SWITCH_VERSION = "2.1.284";
/**
 * The Claude Code version that first shipped each hand-written model, oldest
 * first. Below it the hand-written entry is left out of the fallback list. A
 * model Claude Code itself reports is listed whatever the version: the
 * account has it. Models without a row need no version.
 *
 * New models need no row here. Claude Code reports them, and that is enough.
 */
const CLAUDE_MODEL_MINIMUM_VERSIONS: ReadonlyArray<readonly [slug: string, version: string]> = [
  ["claude-opus-4-7", "2.1.111"],
  ["claude-opus-4-8", "2.1.154"],
  ["claude-fable-5", "2.1.170"],
  ["claude-sonnet-5", "2.1.197"],
  ["claude-opus-5", "2.1.219"],
  ["claude-fable-5-1", "2.1.257"],
  ["claude-opus-5-5", "2.1.280"],
  ["claude-sonnet-5-5", "2.1.284"],
  ["claude-haiku-5-5", "2.1.293"],
  ["claude-fable-5-2", "2.1.321"],
];
const CLAUDE_FABLE_5_DESCRIPTION = "Most capable for the hardest and longest-running tasks.";
const CLAUDE_ULTRACODE_DESCRIPTION =
  "Runs big tasks as workflows of many agents. Uses more of your limit.";
const CLAUDE_FAST_MODE_DESCRIPTION =
  "Faster responses, higher cost. Usage credits, not subscription usage.";

const CLAUDE_EFFORT_OPTIONS = {
  // Claude Code runs Fable 5.2 at medium effort unless told otherwise.
  fable52: [
    { value: "low", label: "Low" },
    { value: "medium", label: "Medium", isDefault: true },
    { value: "high", label: "High" },
    { value: "xhigh", label: "Extra High" },
    { value: "max", label: "Max" },
  ],
  fable51: [
    { value: "low", label: "Low" },
    { value: "medium", label: "Medium" },
    { value: "high", label: "High", isDefault: true },
    { value: "xhigh", label: "Extra High" },
    { value: "max", label: "Max" },
  ],
  fable5: [
    { value: "low", label: "Low" },
    { value: "medium", label: "Medium" },
    { value: "high", label: "High", isDefault: true },
    { value: "xhigh", label: "Extra High" },
    { value: "max", label: "Max" },
  ],
  // Claude Code runs Sonnet 5.5 at medium effort unless told otherwise.
  sonnet55: [
    { value: "low", label: "Low" },
    { value: "medium", label: "Medium", isDefault: true },
    { value: "high", label: "High" },
    { value: "xhigh", label: "Extra High" },
    { value: "max", label: "Max" },
  ],
  // Claude Code runs Haiku 5.5 at medium effort unless told otherwise.
  haiku55: [
    { value: "low", label: "Low" },
    { value: "medium", label: "Medium", isDefault: true },
    { value: "high", label: "High" },
    { value: "xhigh", label: "Extra High" },
    { value: "max", label: "Max" },
  ],
  sonnet5: [
    { value: "low", label: "Low" },
    { value: "medium", label: "Medium" },
    { value: "high", label: "High", isDefault: true },
    { value: "xhigh", label: "Extra High" },
    { value: "max", label: "Max" },
  ],
  // Claude Code runs Opus 5.5 at medium effort unless told otherwise.
  opus55: [
    { value: "low", label: "Low" },
    { value: "medium", label: "Medium", isDefault: true },
    { value: "high", label: "High" },
    { value: "xhigh", label: "Extra High" },
    { value: "max", label: "Max" },
  ],
  opus5: [
    { value: "low", label: "Low" },
    { value: "medium", label: "Medium" },
    { value: "high", label: "High", isDefault: true },
    { value: "xhigh", label: "Extra High" },
    { value: "max", label: "Max" },
  ],
  opus48: [
    { value: "low", label: "Low" },
    { value: "medium", label: "Medium" },
    { value: "high", label: "High", isDefault: true },
    { value: "xhigh", label: "Extra High" },
    { value: "max", label: "Max" },
  ],
  opus47: [
    { value: "low", label: "Low" },
    { value: "medium", label: "Medium" },
    { value: "high", label: "High" },
    { value: "xhigh", label: "Extra High", isDefault: true },
    { value: "max", label: "Max" },
  ],
  opus46: [
    { value: "low", label: "Low" },
    { value: "medium", label: "Medium" },
    { value: "high", label: "High", isDefault: true },
    { value: "max", label: "Max" },
  ],
  opus45: [
    { value: "low", label: "Low" },
    { value: "medium", label: "Medium" },
    { value: "high", label: "High", isDefault: true },
    { value: "max", label: "Max" },
  ],
  sonnet46: [
    { value: "low", label: "Low" },
    { value: "medium", label: "Medium" },
    { value: "high", label: "High", isDefault: true },
    { value: "max", label: "Max" },
  ],
} as const;

const CLAUDE_FAST_MODE_OPTION = buildBooleanOptionDescriptor({
  id: "fastMode",
  label: "Fast Mode",
  description: CLAUDE_FAST_MODE_DESCRIPTION,
});

// Ultracode runs on any model with Extra High effort; Claude Code reports it
// unavailable elsewhere.
const CLAUDE_ULTRACODE_OPTION = buildBooleanOptionDescriptor({
  id: "ultracode",
  label: "Ultracode",
  description: CLAUDE_ULTRACODE_DESCRIPTION,
});

const BUILT_IN_MODEL_DEFINITIONS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: "claude-fable-5-2",
    name: "Claude Fable 5.2",
    description: CLAUDE_FABLE_5_DESCRIPTION,
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        buildSelectOptionDescriptor({
          id: "effort",
          label: "Reasoning",
          options: CLAUDE_EFFORT_OPTIONS.fable52,
        }),
        CLAUDE_ULTRACODE_OPTION,
        buildBooleanOptionDescriptor({
          id: "fastMode",
          label: "Fast Mode",
          description: CLAUDE_FAST_MODE_DESCRIPTION,
        }),
      ],
    }),
  },
  {
    slug: "claude-fable-5-1",
    name: "Claude Fable 5.1",
    description: CLAUDE_FABLE_5_DESCRIPTION,
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        buildSelectOptionDescriptor({
          id: "effort",
          label: "Reasoning",
          options: CLAUDE_EFFORT_OPTIONS.fable51,
        }),
        CLAUDE_ULTRACODE_OPTION,
      ],
    }),
  },
  {
    slug: "claude-fable-5",
    name: "Claude Fable 5",
    description: CLAUDE_FABLE_5_DESCRIPTION,
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        buildSelectOptionDescriptor({
          id: "effort",
          label: "Reasoning",
          options: CLAUDE_EFFORT_OPTIONS.fable5,
        }),
        CLAUDE_ULTRACODE_OPTION,
      ],
    }),
  },
  {
    slug: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        buildSelectOptionDescriptor({
          id: "effort",
          label: "Reasoning",
          options: CLAUDE_EFFORT_OPTIONS.sonnet55,
        }),
        CLAUDE_ULTRACODE_OPTION,
      ],
    }),
  },
  {
    slug: "claude-sonnet-5",
    name: "Claude Sonnet 5",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        buildSelectOptionDescriptor({
          id: "effort",
          label: "Reasoning",
          options: CLAUDE_EFFORT_OPTIONS.sonnet5,
        }),
        CLAUDE_ULTRACODE_OPTION,
      ],
    }),
  },
  {
    slug: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        buildSelectOptionDescriptor({
          id: "effort",
          label: "Reasoning",
          options: CLAUDE_EFFORT_OPTIONS.opus55,
        }),
        CLAUDE_ULTRACODE_OPTION,
        buildBooleanOptionDescriptor({
          id: "fastMode",
          label: "Fast Mode",
          description: CLAUDE_FAST_MODE_DESCRIPTION,
        }),
      ],
    }),
  },
  {
    slug: "claude-opus-5",
    name: "Claude Opus 5",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        buildSelectOptionDescriptor({
          id: "effort",
          label: "Reasoning",
          options: CLAUDE_EFFORT_OPTIONS.opus5,
        }),
        CLAUDE_ULTRACODE_OPTION,
        buildBooleanOptionDescriptor({
          id: "fastMode",
          label: "Fast Mode",
          description: CLAUDE_FAST_MODE_DESCRIPTION,
        }),
      ],
    }),
  },
  {
    slug: "claude-opus-4-8",
    name: "Claude Opus 4.8",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        buildSelectOptionDescriptor({
          id: "effort",
          label: "Reasoning",
          options: CLAUDE_EFFORT_OPTIONS.opus48,
        }),
        CLAUDE_ULTRACODE_OPTION,
        // No Fast Mode: Anthropic retired it on Opus 4.8 on Nov 30 2026, after
        // which a fast request errors instead of running at normal speed.
        // Without the option a saved Fast Mode choice is no longer sent.
        buildSelectOptionDescriptor({
          id: "contextWindow",
          label: "Context Window",
          options: [
            { value: "1m", label: "1M", isDefault: true },
            { value: "200k", label: "200k" },
          ],
        }),
      ],
    }),
  },
  {
    slug: "claude-opus-4-7",
    name: "Claude Opus 4.7",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        buildSelectOptionDescriptor({
          id: "effort",
          label: "Reasoning",
          options: CLAUDE_EFFORT_OPTIONS.opus47,
        }),
        CLAUDE_ULTRACODE_OPTION,
        buildBooleanOptionDescriptor({
          id: "fastMode",
          label: "Fast Mode",
          description: CLAUDE_FAST_MODE_DESCRIPTION,
        }),
        buildSelectOptionDescriptor({
          id: "contextWindow",
          label: "Context Window",
          options: [
            { value: "200k", label: "200k", isDefault: true },
            { value: "1m", label: "1M" },
          ],
        }),
      ],
    }),
  },
  {
    slug: "claude-opus-4-6",
    name: "Claude Opus 4.6",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        buildSelectOptionDescriptor({
          id: "effort",
          label: "Reasoning",
          options: CLAUDE_EFFORT_OPTIONS.opus46,
        }),
        buildBooleanOptionDescriptor({
          id: "fastMode",
          label: "Fast Mode",
          description: CLAUDE_FAST_MODE_DESCRIPTION,
        }),
        buildSelectOptionDescriptor({
          id: "contextWindow",
          label: "Context Window",
          options: [
            { value: "200k", label: "200k", isDefault: true },
            { value: "1m", label: "1M" },
          ],
        }),
      ],
    }),
  },
  {
    slug: "claude-opus-4-5",
    name: "Claude Opus 4.5",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        buildSelectOptionDescriptor({
          id: "effort",
          label: "Reasoning",
          options: CLAUDE_EFFORT_OPTIONS.opus45,
        }),
      ],
    }),
  },
  {
    slug: "claude-sonnet-4-6",
    name: "Claude Sonnet 4.6",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        buildSelectOptionDescriptor({
          id: "effort",
          label: "Reasoning",
          options: CLAUDE_EFFORT_OPTIONS.sonnet46,
        }),
        buildSelectOptionDescriptor({
          id: "contextWindow",
          label: "Context Window",
          options: [
            { value: "200k", label: "200k", isDefault: true },
            { value: "1m", label: "1M" },
          ],
        }),
      ],
    }),
  },
  {
    slug: "claude-haiku-5-5",
    name: "Claude Haiku 5.5",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        buildSelectOptionDescriptor({
          id: "effort",
          label: "Reasoning",
          options: CLAUDE_EFFORT_OPTIONS.haiku55,
        }),
        CLAUDE_ULTRACODE_OPTION,
      ],
    }),
  },
  {
    slug: "claude-haiku-4-5",
    name: "Claude Haiku 4.5",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        buildBooleanOptionDescriptor({
          id: "thinking",
          label: "Thinking",
        }),
      ],
    }),
  },
];

const BUILT_IN_MODELS: ReadonlyArray<ServerProviderModel> = BUILT_IN_MODEL_DEFINITIONS.map(
  (model) =>
    claudeModelSupportsAutoRuntimeMode(model.slug)
      ? model
      : { ...model, supportedRuntimeModes: LEGACY_RUNTIME_MODES },
);

function claudeCodeIsAtLeast(version: string | null | undefined, minimum: string): boolean {
  return version ? compareSemverVersions(version, minimum) >= 0 : false;
}

// Claude Code 2.1.219 removed Claude Opus 4.7 from fast mode; older CLIs
// still honor the toggle, so the descriptor is dropped per version instead
// of removed from the model card.
const CLAUDE_OPUS_4_7_FAST_MODE_REMOVED_VERSION = "2.1.219";

function claudeOpus47SupportsFastMode(version: string | null | undefined): boolean {
  return version
    ? compareSemverVersions(version, CLAUDE_OPUS_4_7_FAST_MODE_REMOVED_VERSION) < 0
    : false;
}

function withoutFastModeDescriptor(model: ServerProviderModel): ServerProviderModel {
  const capabilities = model.capabilities;
  if (!capabilities?.optionDescriptors) {
    return model;
  }
  return {
    ...model,
    capabilities: {
      ...capabilities,
      optionDescriptors: capabilities.optionDescriptors.filter(
        (descriptor) => descriptor.id !== "fastMode",
      ),
    },
  };
}

function supportsClaudeUltracodeSwitch(version: string | null | undefined): boolean {
  return version
    ? compareSemverVersions(version, MINIMUM_CLAUDE_ULTRACODE_SWITCH_VERSION) >= 0
    : false;
}

/**
 * The Ultracode switch as an older CLI understands it: the last effort level,
 * which runs Extra High with Ultracode on. Saved selections move between the
 * two shapes in `getProviderOptionDescriptors`.
 */
function ultracodeCapabilitiesForVersion(
  capabilities: ModelCapabilities,
  version: string | null | undefined,
): ModelCapabilities {
  const descriptors = capabilities.optionDescriptors;
  if (
    supportsClaudeUltracodeSwitch(version) ||
    !descriptors?.some((descriptor) => descriptor.id === "ultracode")
  ) {
    return capabilities;
  }
  return {
    ...capabilities,
    optionDescriptors: descriptors.flatMap((descriptor) => {
      if (descriptor.id === "ultracode") {
        return [];
      }
      if (descriptor.type === "select" && descriptor.id === "effort") {
        return [
          {
            ...descriptor,
            options: [...descriptor.options, { id: "ultracode", label: "Ultracode" }],
          },
        ];
      }
      return [descriptor];
    }),
  };
}

function withUltracodeShapeForVersion(
  model: ServerProviderModel,
  version: string | null | undefined,
): ServerProviderModel {
  return model.capabilities
    ? { ...model, capabilities: ultracodeCapabilitiesForVersion(model.capabilities, version) }
    : model;
}

function getBuiltInClaudeModelsForVersion(
  version: string | null | undefined,
): ReadonlyArray<ServerProviderModel> {
  const minimumVersions = new Map(CLAUDE_MODEL_MINIMUM_VERSIONS);
  return BUILT_IN_MODELS.filter((model) => {
    const minimum = minimumVersions.get(model.slug);
    return minimum === undefined || claudeCodeIsAtLeast(version, minimum);
  }).map((model) =>
    withUltracodeShapeForVersion(
      model.slug === "claude-opus-4-7" && !claudeOpus47SupportsFastMode(version)
        ? withoutFastModeDescriptor(model)
        : model,
      version,
    ),
  );
}

function formatClaudeModelUpgradeMessage(input: {
  readonly version: string | null;
  readonly modelName: string;
  readonly minimumVersion: string;
}): string {
  const { version, modelName, minimumVersion } = input;
  const versionLabel = version ? `v${version}` : "the installed version";
  return `Claude Code ${versionLabel} is too old for ${modelName}. Upgrade to v${minimumVersion} or newer to access it.`;
}

/**
 * The note for the oldest hand-written model this Claude Code is too old for.
 * A model Claude Code reported is skipped: it is listed, so nothing is missing.
 */
function formatClaudeUpgradeMessage(
  version: string | null,
  reportedSlugs: ReadonlySet<string> = new Set(),
): string | undefined {
  const missing = CLAUDE_MODEL_MINIMUM_VERSIONS.find(
    ([slug, minimum]) => !reportedSlugs.has(slug) && !claudeCodeIsAtLeast(version, minimum),
  );
  if (!missing) {
    return undefined;
  }
  const [slug, minimumVersion] = missing;
  return formatClaudeModelUpgradeMessage({
    version,
    modelName: BUILT_IN_MODELS.find((model) => model.slug === slug)?.name ?? slug,
    minimumVersion,
  });
}

export function getClaudeModelCapabilities(model: string | null | undefined): ModelCapabilities {
  const slug = model?.trim();
  return (
    BUILT_IN_MODELS.find((candidate) => candidate.slug === slug)?.capabilities ??
    DEFAULT_CLAUDE_MODEL_CAPABILITIES
  );
}

/**
 * The reasoning choice that names no level. Nothing is sent for it, so Claude
 * Code runs the model at the level it picks itself. A model starts on it when
 * its default is unknown: this build has no entry for it, and Claude Code did
 * not say which level it runs it at.
 */
export const CLAUDE_DEFAULT_EFFORT = "default";

/**
 * Normalize a resolved Claude effort value into one suitable for the Claude
 * CLI's `--effort` flag.
 *
 * `"ultracode"` is the effort level Claude Code before 2.1.284 offered for
 * Ultracode, which runs at `xhigh`. Returns `undefined` when no flag should
 * be passed, which is what the Default choice asks for.
 */
export function normalizeClaudeCliEffort(effort: string | null | undefined): string | undefined {
  if (!effort || effort === CLAUDE_DEFAULT_EFFORT) {
    return undefined;
  }
  if (effort === "ultracode") {
    return "xhigh";
  }
  return effort;
}

export function isClaudeUltracodeEffort(effort: string | null | undefined): boolean {
  return effort === "ultracode";
}

export function resolveClaudeApiModelId(
  modelSelection: ModelSelection,
  capabilities: ModelCapabilities = getClaudeModelCapabilities(modelSelection.model),
): string {
  const descriptors = getProviderOptionDescriptors({
    caps: capabilities,
    selections: modelSelection.options,
  });
  const contextWindowDescriptor = descriptors.find(
    (descriptor) => descriptor.id === "contextWindow",
  );
  switch (getProviderOptionCurrentValue(contextWindowDescriptor)) {
    case "1m":
      return `${modelSelection.model}[1m]`;
    default:
      return modelSelection.model;
  }
}

function toTitleCaseWords(value: string): string {
  return value
    .split(/[\s_-]+/g)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
}

function claudeSubscriptionLabel(subscriptionType: string | undefined): string | undefined {
  const normalized = subscriptionType?.toLowerCase().replace(/[\s_-]+/g, "");
  if (!normalized) return undefined;

  switch (normalized) {
    case "claudemaxsubscription":
      return "Max";
    case "claudemax5xsubscription":
      return "Max 5x";
    case "claudemax20xsubscription":
      return "Max 20x";
    case "claudeenterprisesubscription":
      return "Enterprise";
    case "claudeteamsubscription":
      return "Team";
    case "claudeprosubscription":
      return "Pro";
    case "claudefreesubscription":
      return "Free";
    case "max":
    case "maxplan":
      return "Max";
    case "max5":
      return "Max 5x";
    case "max20":
      return "Max 20x";
    case "enterprise":
      return "Enterprise";
    case "team":
      return "Team";
    case "pro":
      return "Pro";
    case "free":
      return "Free";
    default:
      return toTitleCaseWords(subscriptionType!);
  }
}

function presentCredentialString(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.toLowerCase() !== "none" ? trimmed : undefined;
}

function normalizeClaudeAuthMethod(authMethod: string | undefined): string | undefined {
  const normalized = authMethod?.toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (!normalized || normalized === "none") return undefined;
  if (
    normalized === "apikey" ||
    normalized === "anthropicapikey" ||
    normalized === "anthropicauthtoken" ||
    normalized === "apikeyhelper" ||
    normalized === "loginmanagedkey"
  ) {
    return "apiKey";
  }
  if (
    normalized === "oauthtoken" ||
    normalized === "claudecodeoauthtoken" ||
    normalized === "claudeoauthtoken"
  ) {
    return "longLivedOAuthToken";
  }
  return undefined;
}

function formatClaudeSubscriptionAuthLabel(subscriptionType: string): string {
  const subscriptionLabel =
    claudeSubscriptionLabel(subscriptionType) ?? toTitleCaseWords(subscriptionType);
  const normalized = subscriptionLabel.toLowerCase().replace(/[\s_-]+/g, "");

  if (normalized.startsWith("claude") && normalized.endsWith("subscription")) {
    return subscriptionLabel;
  }
  if (normalized.startsWith("claude")) {
    return `${subscriptionLabel} Subscription`;
  }
  if (normalized.endsWith("subscription")) {
    return `Claude ${subscriptionLabel}`;
  }
  return `Claude ${subscriptionLabel} Subscription`;
}

function claudeAuthMetadata(input: {
  readonly subscriptionType: string | undefined;
  readonly authMethod: string | undefined;
  readonly apiKeySource: string | undefined;
  readonly hasLongLivedOAuthToken: boolean;
  readonly hasApiKeyEnv: boolean;
}): { readonly type: string; readonly label: string } | undefined {
  const normalizedAuthMethod = normalizeClaudeAuthMethod(input.authMethod);
  const normalizedApiKeySource = normalizeClaudeAuthMethod(input.apiKeySource);
  if (normalizedAuthMethod === "apiKey" || normalizedApiKeySource === "apiKey") {
    return {
      type: "apiKey",
      label: "Claude API Key",
    };
  }

  if (normalizedAuthMethod === "longLivedOAuthToken") {
    return {
      type: "longLivedOAuthToken",
      label: "Chat-only token",
    };
  }

  if (input.hasApiKeyEnv) {
    return {
      type: "apiKey",
      label: "Claude API Key",
    };
  }

  if (input.hasLongLivedOAuthToken) {
    return {
      type: "longLivedOAuthToken",
      label: "Chat-only token",
    };
  }

  if (input.subscriptionType) {
    return {
      type: input.subscriptionType,
      label: formatClaudeSubscriptionAuthLabel(input.subscriptionType),
    };
  }

  return undefined;
}

/** What the Usage badge says for each reason a check produced no numbers. */
const CLAUDE_USAGE_UNAVAILABLE_DETAIL: Record<ClaudeUsageUnavailableReason, string> = {
  signed_out: "Claude is signed out. Sign in to check usage.",
  rate_limited: "Claude is limiting how often usage can be checked. Trying again soon.",
  unreachable: "Could not check usage just now. Trying again soon.",
};

export function claudeAuthCapabilities(input: {
  readonly isApiKeyAuth: boolean;
  readonly isLongLivedOAuthAuth: boolean;
  /** The usage check's outcome; `undefined` when no check ran. */
  readonly usageCheck: ClaudeUsageCheck | undefined;
}): ServerProviderAuthCapabilities {
  const chatDetail = input.isLongLivedOAuthAuth
    ? "Verified on the next chat."
    : "Sign-in found; verified on the next chat.";
  const usage: NonNullable<ServerProviderAuthCapabilities["usage"]> =
    input.usageCheck?._tag === "Fresh"
      ? { status: "verified", detail: "Usage verified." }
      : input.isApiKeyAuth
        ? { status: "unavailable", detail: "Subscription usage is unavailable with an API key." }
        : input.usageCheck === undefined
          ? { status: "unavailable", detail: "Usage was not checked." }
          : {
              status: "unavailable",
              reason: input.usageCheck.reason,
              detail:
                input.usageCheck.reason === "signed_out" && input.isLongLivedOAuthAuth
                  ? "Claude is signed out. Chat still works on your saved token. Sign in to check usage."
                  : CLAUDE_USAGE_UNAVAILABLE_DETAIL[input.usageCheck.reason],
            };
  return {
    chat: {
      status: "configured",
      detail: chatDetail,
    },
    usage,
  };
}

/** Compare account addresses consistently while keeping their original spelling for display. */
const claudeEmailKey = (email: string | undefined) => email?.trim().toLowerCase();

/** A chat-only token may read usage under a different stored sign-in. */
function claudeUsageAccountEmail(auth: ServerProvider["auth"]): string | undefined {
  return auth.usageEmail ?? auth.email;
}

/** Cached snapshots can name the same account twice with different capitalization. */
export function claudeChatAndUsageAccountsDiffer(auth: ServerProvider["auth"]): boolean {
  return (
    auth.email !== undefined &&
    auth.usageEmail !== undefined &&
    claudeEmailKey(auth.email) !== claudeEmailKey(auth.usageEmail)
  );
}

export interface ClaudeUsageCarryOptions {
  /**
   * Whether this instance reads a local token calendar. An account folder that
   * shares the main folder's history reads none (the main instance counts it),
   * so a calendar saved before it became one must not carry over.
   */
  readonly keepsTokenCalendar?: boolean;
}

const usageToCarry = (
  usage: ServerProviderAccountUsage | undefined,
  options: ClaudeUsageCarryOptions,
): ServerProviderAccountUsage | undefined => {
  if (!usage || options.keepsTokenCalendar !== false || !usage.tokenUsage) return usage;
  const { tokenUsage: _tokenUsage, ...withoutCalendar } = usage;
  return withoutCalendar;
};

/**
 * Folds the usage the previous snapshot knew into a freshly checked one, so
 * one failed check (a rate limit, a slow network, a signed-out normal
 * sign-in) does not blank the meters, and a check that did read usage does
 * not roll back a newer reading a chat reply published while it ran. The
 * check's own verdict stays on `auth.capabilities.usage`; only numbers move.
 *
 * Nothing is folded in once the numbers can no longer be this account's: the
 * provider is off, signed out of chat, on an API key, or on a different
 * account. A check that learned no account at all (a probe that timed out)
 * keeps the previous owner as `usageEmail`, so the numbers stay tied to the
 * account they were read for and a later account change is still seen.
 */
export function carryClaudeUsageAcrossChecks(
  previous: ServerProvider,
  next: ServerProvider,
  options: ClaudeUsageCarryOptions = {},
): ServerProvider {
  if (!next.enabled || next.auth.status === "unauthenticated" || next.auth.type === "apiKey") {
    return next;
  }
  const previousAccount = claudeUsageAccountEmail(previous.auth);
  const nextAccount = claudeUsageAccountEmail(next.auth);
  if (
    previousAccount &&
    nextAccount &&
    claudeEmailKey(previousAccount) !== claudeEmailKey(nextAccount)
  ) {
    return next;
  }
  const previousUsage = usageToCarry(previous.accountUsage, options);

  if (next.auth.capabilities?.usage?.status === "verified") {
    const preferred = preferNewerClaudeUsageReadings(previousUsage, next.accountUsage);
    // A check whose calendar read came back partial keeps the last calendar.
    const keptTokenUsage =
      preferred && !preferred.tokenUsage && previousUsage?.source === preferred.source
        ? previousUsage.tokenUsage
        : undefined;
    const accountUsage =
      preferred && keptTokenUsage ? { ...preferred, tokenUsage: keptTokenUsage } : preferred;
    return accountUsage === next.accountUsage || !accountUsage ? next : { ...next, accountUsage };
  }

  const checkedAtMs = Date.parse(next.checkedAt);
  const carried = carryClaudeAccountUsageForward(
    previousUsage,
    Number.isFinite(checkedAtMs) ? checkedAtMs : Date.now(),
  );
  if (!carried) return next;
  const { tokenUsage: carriedTokenUsage, ...carriedLimits } = carried;
  const tokenUsage = next.accountUsage?.tokenUsage ?? carriedTokenUsage;
  return {
    ...next,
    auth:
      nextAccount === undefined && previousAccount !== undefined
        ? { ...next.auth, usageEmail: previousAccount }
        : next.auth,
    accountUsage: { ...carriedLimits, ...(tokenUsage ? { tokenUsage } : {}) },
  };
}

/**
 * The pending snapshot an instance starts from, carrying the usage its last
 * run saved to the status cache so a restart does not blank the meters or
 * the token calendar before the first check lands. The cached account
 * identity comes along so `carryClaudeUsageAcrossChecks` can still tell a
 * changed account.
 */
export function seedClaudeProviderUsage(
  pending: ServerProvider,
  cached: ServerProvider | undefined,
  options: ClaudeUsageCarryOptions = {},
): ServerProvider {
  if (
    !cached ||
    !pending.enabled ||
    cached.instanceId !== pending.instanceId ||
    cached.driver !== pending.driver
  ) {
    return pending;
  }
  const savedUsage = usageToCarry(cached.accountUsage, options);
  if (cached.auth.type === "apiKey") {
    // An API key has no subscription meters, but it still reads the calendar.
    if (savedUsage?.source !== "claude-oauth-usage" || !savedUsage.tokenUsage) return pending;
    return {
      ...pending,
      accountUsage: {
        source: savedUsage.source,
        checkedAt: savedUsage.checkedAt,
        limits: [],
        tokenUsage: savedUsage.tokenUsage,
      },
    };
  }
  const carried = carryClaudeAccountUsageForward(savedUsage, Date.parse(pending.checkedAt));
  if (!carried) return pending;
  return {
    ...pending,
    auth: {
      ...pending.auth,
      ...(cached.auth.email ? { email: cached.auth.email } : {}),
      ...(cached.auth.usageEmail ? { usageEmail: cached.auth.usageEmail } : {}),
    },
    accountUsage: carried,
  };
}

/**
 * The models Claude Code last reported for one provider instance. A status
 * check that cannot ask Claude Code (its probe timed out) lists these again,
 * options included, so the picker, a chat and a title keep agreeing on a
 * model this build has no entry of its own for. A check that did get an
 * answer replaces them, and moves the ones it no longer lists to `dropped`.
 */
export interface ClaudeReportedModels {
  /** Claude Code's own rows, as its last answer listed them. */
  readonly models: ReadonlyArray<ServerProviderModel>;
  /**
   * Rows earlier answers listed and later ones did not, newest first: the
   * Fable before the current one, say. They stay for the threads and settings
   * already on them and are not offered for new picks.
   */
  readonly dropped: ReadonlyArray<ServerProviderModel>;
}

/** Where a status check reads and writes the last reported models. */
export interface ClaudeReportedModelsStore {
  readonly get: Effect.Effect<ClaudeReportedModels | undefined>;
  readonly set: (reported: ClaudeReportedModels | undefined) => Effect.Effect<void>;
}

/**
 * The last reported models as the previous run saved them, for a restart
 * whose first check cannot ask Claude Code. The last answer comes back only
 * from a snapshot that held one; the rows kept for existing picks come back
 * from any. The user's own entries come from settings.
 */
export function claudeReportedModelsFromCache(
  cached: ServerProvider | undefined,
  instance: Pick<ServerProvider, "instanceId" | "driver">,
): ClaudeReportedModels | undefined {
  if (!cached || cached.instanceId !== instance.instanceId || cached.driver !== instance.driver) {
    return undefined;
  }
  const rows = cached.models.filter((model) => !model.isCustom);
  const models =
    cached.modelCatalogSource === "live"
      ? rows.filter((model) => !model.keptForExistingPicks && !model.fallbackOnly)
      : [];
  const dropped = rows
    .filter((model) => model.keptForExistingPicks === true)
    .map(({ isHidden: _isHidden, keptForExistingPicks: _kept, ...model }) => model);
  return models.length > 0 || dropped.length > 0 ? { models, dropped } : undefined;
}

/** Claude's own id for a model, `claude-fable-5-2`, with no alias or suffix. */
const CANONICAL_CLAUDE_MODEL_SLUG = /^claude-(fable|mythos|opus|sonnet|haiku)-(\d+)(?:-(\d+))?$/i;

/**
 * The rows kept for existing picks once Claude Code has answered: those its
 * last answer listed and this list lacks, ahead of the ones kept before, less
 * any that are listed again. Only Claude's own model ids are kept (an alias
 * row or a gateway's id means whatever its source says it means today), and
 * all of them: a thread may sit on an old model for as long as it likes.
 */
function claudeModelsDroppedByAnswer(
  last: ClaudeReportedModels | undefined,
  listed: ReadonlyArray<ServerProviderModel>,
): ReadonlyArray<ServerProviderModel> {
  if (!last) {
    return [];
  }
  const listedSlugs = new Set(listed.map((model) => model.slug));
  const dropped = new Map<string, ServerProviderModel>();
  for (const model of [...last.models, ...last.dropped]) {
    if (
      listedSlugs.has(model.slug) ||
      dropped.has(model.slug) ||
      !CANONICAL_CLAUDE_MODEL_SLUG.test(model.slug.replace(/\[1m\]$/i, ""))
    ) {
      continue;
    }
    // What a pick written with an alias means is the current model's to say.
    const { aliases: _aliases, ...row } = model;
    dropped.set(model.slug, row);
  }
  return [...dropped.values()];
}

/**
 * The list with the kept rows at its end, hidden from new picks.
 *
 * A custom entry carries no options of its own. One that names a kept model
 * (added back by hand to pick it again) or one of Claude Code's own names for
 * a listed model (`opus`, passed to Claude Code as written) takes that
 * model's options, and stays the user's entry: listed, and not kept twice.
 */
function withClaudeModelsKeptForPicks(
  listed: ReadonlyArray<ServerProviderModel>,
  dropped: ReadonlyArray<ServerProviderModel>,
): ReadonlyArray<ServerProviderModel> {
  const known = new Map<string, ServerProviderModel>();
  for (const model of dropped) known.set(model.slug, model);
  for (const model of listed) {
    for (const alias of model.aliases ?? []) known.set(alias, model);
  }
  const models = listed.map((model) => {
    const named = model.isCustom ? known.get(model.slug) : undefined;
    return named
      ? {
          ...model,
          capabilities: named.capabilities,
          ...(named.supportedRuntimeModes
            ? { supportedRuntimeModes: named.supportedRuntimeModes }
            : {}),
        }
      : model;
  });
  const slugs = new Set(models.map((model) => model.slug));
  return [
    ...models,
    ...dropped
      .filter((model) => !slugs.has(model.slug))
      .map(({ isDefault: _isDefault, ...model }) => ({
        ...model,
        isHidden: true,
        keptForExistingPicks: true,
      })),
  ];
}

// ── SDK capability probe ────────────────────────────────────────────

// Claude's SDK initialization can be slow on a busy Windows machine even when
// the same CLI is already serving live turns.
const CAPABILITIES_PROBE_TIMEOUT_MS = 30_000;

function nonEmptyProbeString(value: string): string | undefined {
  const candidate = value.trim();
  return candidate ? candidate : undefined;
}

type ClaudeCapabilitiesProbe = {
  readonly email: string | undefined;
  readonly subscriptionType: string | undefined;
  readonly tokenSource: string | undefined;
  readonly apiKeySource?: string | undefined;
  readonly models: ReadonlyArray<ClaudeReportedModel>;
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  /**
   * The plan usage Claude Code reported in the same session. Absent when the
   * session runs on a token or key, which has no plan usage to read.
   */
  readonly usage?: ClaudeUsageCheck;
};

// Models whose 1M window is their only window. Older CLIs list them as
// `<slug>[1m]` and nothing else, so the suffix is dropped from the slug. New
// models need no entry: Claude Code writes their id without it when asked.
const CLAUDE_NATIVE_1M_MODEL_SLUGS: ReadonlySet<string> = new Set([
  "claude-fable-5-2",
  "claude-fable-5-1",
  "claude-fable-5",
  "claude-opus-5-5",
  "claude-opus-5",
  "claude-sonnet-5-5",
  "claude-sonnet-5",
  "claude-haiku-5-5",
]);

function canonicalClaudeDiscoveredModelSlug(model: ClaudeReportedModel): string | undefined {
  const resolvedModel = model.resolvedModel ? nonEmptyProbeString(model.resolvedModel) : undefined;
  const value = nonEmptyProbeString(model.value);
  const candidate = resolvedModel ?? (value !== "default" ? value : undefined);
  if (!candidate) {
    return undefined;
  }

  const withoutContextSuffix = candidate.replace(/\[1m\]$/i, "");
  const canonicalCandidate = CLAUDE_NATIVE_1M_MODEL_SLUGS.has(withoutContextSuffix)
    ? withoutContextSuffix
    : candidate;
  return normalizeModelSlug(canonicalCandidate, PROVIDER) ?? undefined;
}

/**
 * Human name for a discovered model. Canonical `claude-<family>-<major>[-<minor>]`
 * slugs are named from the slug, with a 1M marker when the slug keeps its
 * `[1m]` suffix. The CLI's display name is only a fallback for unfamiliar
 * slugs, and never for the `default` alias row: its label ("Default
 * (recommended)") describes the alias, not the model behind it.
 */
function claudeDiscoveredModelName(slug: string, model: ClaudeReportedModel): string {
  const has1mSuffix = /\[1m\]$/i.test(slug);
  const baseSlug = slug.replace(/\[1m\]$/i, "");
  const canonicalMatch = baseSlug.match(CANONICAL_CLAUDE_MODEL_SLUG);
  if (canonicalMatch) {
    const [, family, major, minor] = canonicalMatch;
    const familyName = `${family![0]!.toUpperCase()}${family!.slice(1).toLowerCase()}`;
    const version = `${major}${minor ? `.${minor}` : ""}`;
    return `Claude ${familyName} ${version}${has1mSuffix ? " (1M)" : ""}`;
  }
  const isDefaultAlias = model.value.trim() === "default";
  return (isDefaultAlias ? undefined : nonEmptyProbeString(model.displayName)) ?? slug;
}

/**
 * What a model offers, from Claude Code's own row for it. The levels start on
 * Default until `withReportedDefaultEffort` marks the one the model runs at.
 */
function claudeDiscoveredModelCapabilities(model: ClaudeReportedModel): ModelCapabilities {
  const optionDescriptors: Array<ProviderOptionDescriptor> = [];
  const effortLevels = model.supportsEffort ? (model.supportedEffortLevels ?? []) : [];

  if (effortLevels.length > 0) {
    optionDescriptors.push(
      buildSelectOptionDescriptor({
        id: "effort",
        label: "Reasoning",
        options: [
          { value: CLAUDE_DEFAULT_EFFORT, label: "Default", isDefault: true },
          ...effortLevels.map((value) => ({
            value,
            label: value === "xhigh" ? "Extra High" : toTitleCaseWords(value),
          })),
        ],
      }),
    );
  }
  if (effortLevels.includes("xhigh")) {
    optionDescriptors.push(CLAUDE_ULTRACODE_OPTION);
  }
  if (model.supportsFastMode === true) {
    optionDescriptors.push(CLAUDE_FAST_MODE_OPTION);
  }

  return createModelCapabilities({ optionDescriptors });
}

/**
 * `capabilities` with the level Claude Code says it runs the model at marked
 * as the default, in place of the Default choice or a hand-written mark.
 * Unchanged when it did not say, or named a level the model does not offer.
 */
function withReportedDefaultEffort(
  capabilities: ModelCapabilities,
  defaultEffort: string | undefined,
): ModelCapabilities {
  const descriptors = capabilities.optionDescriptors;
  if (!defaultEffort || !descriptors) {
    return capabilities;
  }
  return {
    ...capabilities,
    optionDescriptors: descriptors.map((descriptor) =>
      descriptor.type === "select" &&
      descriptor.id === "effort" &&
      descriptor.options.some((option) => option.id === defaultEffort)
        ? {
            ...descriptor,
            currentValue: defaultEffort,
            options: descriptor.options
              .filter((option) => option.id !== CLAUDE_DEFAULT_EFFORT)
              .map(({ isDefault: _isDefault, ...option }) =>
                option.id === defaultEffort ? { ...option, isDefault: true } : option,
              ),
          }
        : descriptor,
    ),
  };
}

/**
 * The model list for a Claude Code that reported its own: its rows first,
 * then the hand-written models it did not report (older ones, mostly).
 *
 * A reported model is always listed. One with a hand-written entry for this
 * Claude Code version takes that entry's options; any other (a model newer
 * than this build, or one whose entry asks for a newer Claude Code) takes the
 * options Claude Code reported for it. Either way the default reasoning level
 * is the one Claude Code says it runs the model at.
 */
function mergeClaudeDiscoveredModels(
  discoveredModels: ReadonlyArray<ClaudeReportedModel>,
  curatedModels: ReadonlyArray<ServerProviderModel>,
  version: string | null,
): {
  readonly models: ReadonlyArray<ServerProviderModel>;
  /** The models Claude Code reported, by slug. Empty when it reported none. */
  readonly reportedSlugs: ReadonlySet<string>;
} {
  const curatedBySlug = new Map(curatedModels.map((model) => [model.slug, model] as const));
  const discoveredBySlug = new Map<string, ServerProviderModel>();

  for (const discovered of discoveredModels) {
    const slug = canonicalClaudeDiscoveredModelSlug(discovered);
    if (!slug) {
      continue;
    }

    const existing = discoveredBySlug.get(slug);
    const curated = curatedBySlug.get(slug);
    const liveDescription = nonEmptyProbeString(discovered.description);
    // Claude Code's own name for the row (`opus`), which it may point at
    // another model tomorrow. A pick written with it resolves here today, as
    // does one saved with the `[1m]` id an earlier list had for the model.
    const aliases = [
      ...new Set([
        ...(existing?.aliases ?? []),
        ...[discovered.value, discovered.listedModel ?? ""].flatMap((name) => {
          const alias = nonEmptyProbeString(name);
          return alias && alias !== "default" && alias !== slug ? [alias] : [];
        }),
      ]),
    ];
    const isDefault = existing?.isDefault === true || discovered.value.trim() === "default";
    const capabilities = withReportedDefaultEffort(
      curated?.capabilities ??
        existing?.capabilities ??
        ultracodeCapabilitiesForVersion(claudeDiscoveredModelCapabilities(discovered), version),
      discovered.defaultEffort,
    );
    const supportedRuntimeModes =
      curated?.supportedRuntimeModes ??
      existing?.supportedRuntimeModes ??
      (discovered.supportsAutoMode === false ? LEGACY_RUNTIME_MODES : RUNTIME_MODES);

    discoveredBySlug.set(slug, {
      ...curated,
      ...existing,
      slug,
      name: curated?.name ?? existing?.name ?? claudeDiscoveredModelName(slug, discovered),
      ...(liveDescription ? { description: liveDescription } : {}),
      isCustom: false,
      ...(isDefault ? { isDefault: true } : {}),
      ...(aliases.length > 0 ? { aliases } : {}),
      capabilities,
      supportedRuntimeModes,
    });
  }

  return {
    models: [
      ...discoveredBySlug.values(),
      ...curatedModels.filter((model) => !discoveredBySlug.has(model.slug)),
    ],
    reportedSlugs: new Set(discoveredBySlug.keys()),
  };
}

/**
 * The list for a check that could not ask Claude Code: the models it last
 * reported, then the hand-written ones it did not. With no answer kept, the
 * hand-written list alone.
 *
 * The kept rows are listed as they were, even after Claude Code itself was
 * updated: a row shaped for the older version still runs, and dropping it
 * would leave a chat on that model without the options the picker shows.
 */
function withLastReportedClaudeModels(
  curatedModels: ReadonlyArray<ServerProviderModel>,
  last: ClaudeReportedModels | undefined,
): {
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly reportedSlugs: ReadonlySet<string>;
} {
  if (!last) {
    return { models: curatedModels, reportedSlugs: new Set() };
  }
  const reportedSlugs = new Set(last.models.map((model) => model.slug));
  return {
    models: [...last.models, ...curatedModels.filter((model) => !reportedSlugs.has(model.slug))],
    reportedSlugs,
  };
}

function parseClaudeInitializationCommands(
  commands: ReadonlyArray<ClaudeSlashCommand> | undefined,
): ReadonlyArray<ServerProviderSlashCommand> {
  return dedupeSlashCommands(
    (commands ?? []).flatMap((command) => {
      const name = nonEmptyProbeString(command.name);
      if (!name) {
        return [];
      }

      const description = nonEmptyProbeString(command.description);
      const argumentHint = nonEmptyProbeString(command.argumentHint);

      return [
        {
          name,
          ...(description ? { description } : {}),
          ...(argumentHint ? { input: { hint: argumentHint } } : {}),
        } satisfies ServerProviderSlashCommand,
      ];
    }),
  );
}

function dedupeSlashCommands(
  commands: ReadonlyArray<ServerProviderSlashCommand>,
): ReadonlyArray<ServerProviderSlashCommand> {
  const commandsByName = new Map<string, ServerProviderSlashCommand>();

  for (const command of commands) {
    const name = nonEmptyProbeString(command.name);
    if (!name) {
      continue;
    }

    const key = name.toLowerCase();
    const existing = commandsByName.get(key);
    if (!existing) {
      commandsByName.set(key, {
        ...command,
        name,
      });
      continue;
    }

    commandsByName.set(key, {
      ...existing,
      ...(existing.description
        ? {}
        : command.description
          ? { description: command.description }
          : {}),
      ...(existing.input?.hint
        ? {}
        : command.input?.hint
          ? { input: { hint: command.input.hint } }
          : {}),
    });
  }

  return [...commandsByName.values()];
}

function waitForAbortSignal(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/**
 * How long a status check waits in line for a renewal to land before it
 * hands the CLI to the background. Most renewals take well under a second,
 * and a manual recheck waits on this.
 */
const SIGN_IN_RENEWAL_SETTLE_WAIT = Duration.seconds(3);
/**
 * How long a CLI that may still be renewing is kept running in the
 * background. The CLI puts no limit of its own on a renewal request (one left
 * unanswered was still open after two minutes), so this is the point past
 * which an answer is not coming and an idle CLI is not worth keeping.
 */
const SIGN_IN_RENEWAL_KEEP_ALIVE = Duration.seconds(60);
const SIGN_IN_RENEWAL_POLL_INTERVAL = Duration.millis(500);

/**
 * Stops a short-lived CLI without cutting off a sign-in renewal it may have
 * started.
 *
 * A CLI started on a sign-in that is about to expire renews it during
 * startup, and the server rotates the refresh token as it does. Claude Code
 * 2.1.289 waits only two seconds for that renewal once it is told to stop,
 * then exits without saving the new token, which leaves the stored sign-in
 * dead. So while a renewal is due the CLI is left running until the store
 * shows the renewal landed (or the sign-in is gone): first in line for
 * `settleWait`, then in the background for up to `keepAlive`, so the caller
 * is never held up for long. With no renewal due it stops at once. A renewal
 * still unanswered after `keepAlive` is stopped all the same.
 */
export const stopClaudeCliAfterSignInRenewal = (input: {
  readonly renewalDue: boolean;
  /** Whether a CLI started now would still try to renew the stored sign-in. */
  readonly isRenewalDue: Effect.Effect<boolean>;
  readonly stop: Effect.Effect<void>;
  readonly settleWait?: Duration.Input;
  readonly keepAlive?: Duration.Input;
}): Effect.Effect<void> => {
  if (!input.renewalDue) return input.stop;
  const settled = Effect.gen(function* () {
    while (yield* input.isRenewalDue) {
      yield* Effect.sleep(SIGN_IN_RENEWAL_POLL_INTERVAL);
    }
  });
  return settled.pipe(
    Effect.timeoutOption(input.settleWait ?? SIGN_IN_RENEWAL_SETTLE_WAIT),
    Effect.flatMap((landed) =>
      Option.isSome(landed)
        ? input.stop
        : settled.pipe(
            Effect.timeoutOption(input.keepAlive ?? SIGN_IN_RENEWAL_KEEP_ALIVE),
            Effect.ensuring(input.stop),
            Effect.forkDetach,
            Effect.asVoid,
          ),
    ),
  );
};

/**
 * Start Claude without a conversation, ask it something over the SDK's
 * control channel, and stop it. The probes below are built on it.
 *
 * We pass a never-yielding AsyncIterable as the prompt so that no user
 * message is ever written to the subprocess stdin. This means the Claude
 * Code subprocess completes its local initialization IPC but never starts a
 * model request. We ask what we need and then stop the subprocess.
 *
 * Startup is not free of side effects, though: on a normal sign-in that is
 * about to expire the CLI renews it, and stopping the CLI mid-renewal loses
 * the new token. `readStoredSignIn` lets the session see that coming and
 * leave the CLI running until the renewal has landed (see
 * `stopClaudeCliAfterSignInRenewal`).
 *
 * The session loads no MCP servers. It is stopped as soon as it answers, so
 * a server it connected could be killed mid OAuth refresh: the server
 * rotates the refresh token, the new one dies with the process, and the user
 * has to sign in again.
 */
const withQuietClaudeSession = <A>(
  claudeSettings: ClaudeSettings,
  environment: NodeJS.ProcessEnv,
  options: {
    /** The instance's stored normal sign-in, for the renewal guard above. */
    readonly readStoredSignIn?: Effect.Effect<ClaudeStoredSignIn> | undefined;
    /** Settings files to load. Their hooks run at startup too. */
    readonly settingSources: ReadonlyArray<ClaudeSettingSource>;
    readonly timeoutMs: number;
  },
  ask: (query: ClaudeQuery) => Promise<A>,
) => {
  const abort = new AbortController();
  const stop = Effect.sync(() => {
    if (!abort.signal.aborted) abort.abort();
  });
  return Effect.gen(function* () {
    const claudeEnvironment = yield* makeClaudeEnvironment(claudeSettings, environment);
    const isRenewalDue = options.readStoredSignIn
      ? checkClaudeSignInRenewalDue({
          readStoredSignIn: options.readStoredSignIn,
          environment: claudeEnvironment,
        })
      : Effect.succeed(false);
    // Read before the CLI starts: this is the state it will act on.
    const renewalDue = yield* isRenewalDue;
    const stopAfterRenewal = stopClaudeCliAfterSignInRenewal({ renewalDue, isRenewalDue, stop });
    return yield* Effect.tryPromise(() => {
      const executable = claudeSdkExecutable(claudeSettings.binaryPath, claudeEnvironment);
      const q = claudeQuery({
        // Never yield: no prompt ever reaches the Anthropic API.
        // oxlint-disable-next-line require-yield
        prompt: (async function* (): AsyncGenerator<SDKUserMessage> {
          await waitForAbortSignal(abort.signal);
        })(),
        options: {
          persistSession: false,
          pathToClaudeCodeExecutable: executable,
          abortController: abort,
          settingSources: [...options.settingSources],
          mcpServers: {},
          mcpServersDelivery: "argv",
          strictMcpConfig: true,
          allowedTools: [],
          // Named so the session never picks up a settings `defaultMode` (the
          // SDK stopped filling in "default" in 0.3.286).
          permissionMode: "default",
          // The SDK starts Claude directly; it looks up commands as it would outside Threadlines.
          env: withUsualCommandLookup(claudeEnvironment),
          stderr: () => {},
        },
      });
      return ask(q);
    }).pipe(
      Effect.timeoutOption(options.timeoutMs),
      // Every way out goes through the renewal guard: a session that failed,
      // timed out or was interrupted may have started a renewal all the same.
      Effect.onExit(() => stopAfterRenewal),
    );
  }).pipe(
    Effect.result,
    Effect.map((result) => {
      if (Result.isFailure(result)) return undefined;
      return Option.isSome(result.success) ? result.success.value : undefined;
    }),
  );
};

// Claude Code fetches the plan usage over the network, renewing its sign-in
// first when that is due.
const PLAN_USAGE_REQUEST_TIMEOUT_MS = 15_000;
// Left between the deadline of an answer the session can do without and the
// session's own.
const OPTIONAL_ANSWER_SESSION_MARGIN_MS = 1_000;

// The CLI answers these from memory in a few milliseconds a model. They get
// at most half of what is left of the session, so a CLI that never answers
// still leaves time for the plan usage.
const MODEL_DEFAULTS_TIMEOUT_MS = 5_000;

/**
 * How long an answer the session can do without may take: at most `limitMs`,
 * within what is left of the session's own time limit, so a slow start never
 * costs the answers the session already has. Zero or less when none is left.
 */
function optionalAnswerTimeoutMs(
  session: { readonly startedAtMs: number; readonly timeoutMs: number },
  limitMs: number,
): number {
  return Math.min(
    limitMs,
    session.timeoutMs - (Date.now() - session.startedAtMs) - OPTIONAL_ANSWER_SESSION_MARGIN_MS,
  );
}

/**
 * Claude Code's own answer about the plan's usage, read with its own sign-in.
 * `skipBehaviors` leaves out the slow scan of local transcripts since only the
 * plan limits are needed. Undefined when there is no answer in time, or the
 * CLI does not know the request. Never rejects.
 */
async function askClaudePlanUsage(
  q: ClaudeQuery,
  session: { readonly startedAtMs: number; readonly timeoutMs: number },
): Promise<ClaudeGetUsageAnswer | undefined> {
  if (typeof q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET !== "function") {
    return undefined;
  }
  const timeoutMs = optionalAnswerTimeoutMs(session, PLAN_USAGE_REQUEST_TIMEOUT_MS);
  if (timeoutMs <= 0) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
  });
  try {
    return await Promise.race([
      q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }).then(
        (answer) => ({
          rate_limits_available: answer.rate_limits_available,
          rate_limits: answer.rate_limits,
        }),
        () => undefined,
      ),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Token and key variables that Claude uses before its own sign-in. */
const CLAUDE_API_KEY_ENV_NAMES = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"] as const;
const CLAUDE_TOKEN_AUTH_ENV_NAMES = [
  CLAUDE_CODE_OAUTH_TOKEN_ENV,
  ...CLAUDE_API_KEY_ENV_NAMES,
] as const;

/** Whether Claude would run on a per-use API key variable in `environment`. */
function hasClaudeApiKeyEnv(environment: NodeJS.ProcessEnv): boolean {
  return CLAUDE_API_KEY_ENV_NAMES.some(
    (name) => (readEnvVar(environment, name)?.trim() ?? "") !== "",
  );
}

/** Whether Claude would run on a token or key rather than its own sign-in. */
function usesClaudeTokenAuth(environment: NodeJS.ProcessEnv): boolean {
  return CLAUDE_TOKEN_AUTH_ENV_NAMES.some(
    (name) => (readEnvVar(environment, name)?.trim() ?? "") !== "",
  );
}

/**
 * Probe account information from a quiet Claude session's initialization
 * result. Init data doesn't depend on MCP (slash commands and skills come
 * from settings and plugins).
 *
 * The same session says which reasoning level each model runs at. On its own
 * sign-in it also asks Claude Code for the plan's usage, so the usage bars
 * need no extra process. A slow or missing answer to either never costs the
 * account information.
 */
const probeClaudeCapabilities = (
  claudeSettings: ClaudeSettings,
  environment: NodeJS.ProcessEnv = process.env,
  options?: {
    /** The instance's stored normal sign-in, for the renewal guard. */
    readonly readStoredSignIn?: Effect.Effect<ClaudeStoredSignIn>;
  },
) => {
  const readsPlanUsage = !usesClaudeTokenAuth(environment);
  return withQuietClaudeSession(
    claudeSettings,
    environment,
    {
      readStoredSignIn: options?.readStoredSignIn,
      settingSources: ["user", "project", "local"],
      timeoutMs: CAPABILITIES_PROBE_TIMEOUT_MS,
    },
    async (q) => {
      const session = { startedAtMs: Date.now(), timeoutMs: CAPABILITIES_PROBE_TIMEOUT_MS };
      const init = await q.initializationResult();
      // Before the usage request, whose answer can take seconds to arrive.
      const models = await withClaudeModelDefaults(
        q,
        init.models ?? [],
        Math.min(MODEL_DEFAULTS_TIMEOUT_MS, optionalAnswerTimeoutMs(session, Infinity) / 2),
      );
      const account = init.account as
        | {
            readonly email?: string;
            readonly subscriptionType?: string;
            readonly tokenSource?: string;
            readonly apiKeySource?: string;
          }
        | undefined;
      return {
        email: account?.email,
        subscriptionType: account?.subscriptionType,
        tokenSource: account?.tokenSource,
        apiKeySource: account?.apiKeySource,
        models,
        slashCommands: parseClaudeInitializationCommands(init.commands),
        planUsage: readsPlanUsage ? { answer: await askClaudePlanUsage(q, session) } : undefined,
      };
    },
  ).pipe(
    Effect.flatMap((reply) =>
      reply === undefined
        ? Effect.succeed(undefined)
        : Effect.map(DateTime.now, (now): ClaudeCapabilitiesProbe => {
            const { planUsage, ...probe } = reply;
            return planUsage
              ? {
                  ...probe,
                  usage: claudeUsageCheckFromGetUsage(planUsage.answer, DateTime.formatIso(now)),
                }
              : probe;
          }),
    ),
  );
};

// A whole quiet session for one usage answer: Claude's start, a renewal of
// its sign-in when due, and the request itself.
const NORMAL_SIGN_IN_USAGE_TIMEOUT_MS = 30_000;

/**
 * Plan usage for an instance that chats on a long-lived token, which cannot
 * read plan usage. A quiet session without the token asks Claude Code on the
 * normal sign-in instead, as `claude` in a terminal would. Starting there,
 * Claude renews that sign-in when it is due, behind the same renewal guard as
 * every quiet session. Signed out when the store holds no sign-in (no session
 * starts then) or Claude reports none.
 */
export const readClaudeNormalSignInUsage = (
  claudeSettings: ClaudeSettings,
  environment: NodeJS.ProcessEnv = process.env,
  options?: {
    /** The instance's stored normal sign-in, for the renewal guard. */
    readonly readStoredSignIn?: Effect.Effect<ClaudeStoredSignIn>;
  },
): Effect.Effect<ClaudeUsageCheck, never, Path.Path> =>
  Effect.gen(function* () {
    const stored = options?.readStoredSignIn ? yield* options.readStoredSignIn : undefined;
    if (stored?._tag === "Absent") return claudeUsageUnavailable("signed_out");
    const reply = yield* withQuietClaudeSession(
      claudeSettings,
      stripClaudeTokenAuth(environment),
      {
        readStoredSignIn: options?.readStoredSignIn,
        settingSources: [],
        timeoutMs: NORMAL_SIGN_IN_USAGE_TIMEOUT_MS,
      },
      async (q) => {
        const startedAtMs = Date.now();
        const init = await q.initializationResult();
        const account = init.account;
        if (account?.tokenSource === "none") return { signedOut: true } as const;
        const answer = await askClaudePlanUsage(q, {
          startedAtMs,
          timeoutMs: NORMAL_SIGN_IN_USAGE_TIMEOUT_MS,
        });
        return { signedOut: false, answer, email: account?.email } as const;
      },
    );
    if (reply?.signedOut) return claudeUsageUnavailable("signed_out");
    const check = claudeUsageCheckFromGetUsage(
      reply?.answer,
      DateTime.formatIso(yield* DateTime.now),
    );
    const ownerEmail = claudeEmailKey(reply?.email);
    return check._tag === "Fresh" && ownerEmail ? { ...check, ownerEmail } : check;
  });

const runClaudeCommand = Effect.fn("runClaudeCommand")(function* (
  claudeSettings: ClaudeSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv = process.env,
) {
  const claudeEnvironment = yield* makeClaudeEnvironment(claudeSettings, environment);
  const spawnPlan = planCliSpawn(claudeSettings.binaryPath, args, claudeEnvironment);
  const command = ChildProcess.make(
    spawnPlan.command,
    [...spawnPlan.args],
    hideWindowsConsole({
      env: claudeEnvironment,
      ...spawnPlan.options,
    }),
  );
  return yield* spawnAndCollect(claudeSettings.binaryPath, command);
});

/** `claude --version` answers in milliseconds; a session start waits no longer than this. */
const CLAUDE_LAUNCH_VERSION_TIMEOUT_MS = 5_000;

/** What the SDK is handed to start Claude: the executable, its folder, its environment. */
export interface ClaudeLaunchTarget {
  readonly executable: string;
  readonly cwd: string | undefined;
  readonly environment: NodeJS.ProcessEnv;
}

/**
 * The version of the Claude Code a session is about to start, asked of that
 * very launch target now: spawned directly, as the SDK spawns it, rather than
 * through the provider check's own command lookup. Undefined when it doesn't
 * answer in time or prints nothing readable. `--version` never touches the
 * sign-in, so stopping it is safe; one that ignores the stop is killed a
 * second later, so a session start never waits on it for long.
 */
export const readClaudeLaunchVersion = (launch: ClaudeLaunchTarget) => {
  const spawn = planCliSpawn(launch.executable, ["--version"], launch.environment);
  return spawnAndCollect(
    launch.executable,
    makeCommandWithShell(
      spawn.command,
      spawn.args,
      hideWindowsConsole({
        ...spawn.options,
        env: launch.environment,
        ...(launch.cwd !== undefined ? { cwd: launch.cwd } : {}),
        forceKillAfter: "1 second",
      }),
    ),
  ).pipe(
    Effect.timeoutOption(CLAUDE_LAUNCH_VERSION_TIMEOUT_MS),
    Effect.map((result) =>
      Option.isSome(result) && result.value.code === 0
        ? (parseGenericCliVersion(`${result.value.stdout}\n${result.value.stderr}`) ?? undefined)
        : undefined,
    ),
    Effect.orElseSucceed(() => undefined),
  );
};

/**
 * Copy of `environment` without any token/API-key overrides, so a spawned CLI
 * falls back to the normal Claude sign-in credential (macOS Keychain or
 * `~/.claude/.credentials.json`).
 */
function stripClaudeTokenAuth(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const normalAuthEnvironment = { ...environment };
  deleteEnvVars(normalAuthEnvironment, CLAUDE_TOKEN_AUTH_ENV_NAMES);
  return normalAuthEnvironment;
}

const ClaudeGlobalConfigAccount = Schema.fromJsonString(
  Schema.Struct({
    oauthAccount: Schema.optional(
      Schema.NullOr(Schema.Struct({ emailAddress: Schema.optional(Schema.NullOr(Schema.String)) })),
    ),
  }),
);
const decodeClaudeGlobalConfigAccount = Schema.decodeUnknownEffect(ClaudeGlobalConfigAccount);

/**
 * The email of the account behind an instance's normal Claude sign-in, read
 * from the account record Claude Code keeps in its own config file
 * (`.config.json` in the config folder on old installs, else `.claude.json`
 * in `CLAUDE_CONFIG_DIR` or the home folder).
 *
 * Read from the file rather than `claude auth status`: that command starts a
 * renewal of a sign-in that is about to expire and exits without waiting for
 * it, which can lose the renewed token. The record outlives a sign-out, so
 * callers only use this while a stored sign-in exists.
 */
export const readClaudeNormalAuthEmail = Effect.fn("readClaudeNormalAuthEmail")(function* (
  claudeSettings: ClaudeSettings,
  environment: NodeJS.ProcessEnv = process.env,
): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const claudeEnvironment = yield* makeClaudeEnvironment(claudeSettings, environment);
  const configDir = yield* resolveClaudeConfigDir(claudeSettings, claudeEnvironment);
  const explicitConfigDir = claudeEnvironment.CLAUDE_CONFIG_DIR?.trim() ?? "";
  const candidates = [
    path.join(configDir, ".config.json"),
    path.join(
      explicitConfigDir.length > 0 ? configDir : yield* resolveClaudeHomePath(claudeSettings),
      ".claude.json",
    ),
  ];
  for (const candidate of candidates) {
    const exists = yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false));
    if (!exists) continue;
    return yield* fileSystem.readFileString(candidate).pipe(
      Effect.flatMap((content) => decodeClaudeGlobalConfigAccount(content)),
      Effect.map((config) => nonEmptyProbeString(config.oauthAccount?.emailAddress ?? "")),
      Effect.orElseSucceed(() => undefined),
    );
  }
  return undefined;
});

/** How long `claude --version` and `claude auth status` may take each: a first start is slow. */
const CLAUDE_COMMAND_PROBE_TIMEOUT_MS = 30_000;

/**
 * The snapshot for a turned-off instance: no probe runs, only a filesystem
 * look for `claude` on the PATH its `--version` check would spawn with.
 */
function makeDisabledClaudeProvider(
  claudeSettings: ClaudeSettings,
  checkedAt: string,
  environment: NodeJS.ProcessEnv,
): ServerProviderDraft {
  return buildServerProvider({
    presentation: CLAUDE_PRESENTATION,
    enabled: false,
    checkedAt,
    modelCatalogSource: "fallback",
    models: providerModelsFromSettings(
      BUILT_IN_MODELS,
      PROVIDER,
      claudeSettings.customModels,
      DEFAULT_CLAUDE_MODEL_CAPABILITIES,
    ),
    probe: {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Claude is disabled in Threadlines settings.",
    },
    detection: detectProviderBinary({ binaryPath: claudeSettings.binaryPath, env: environment }),
  });
}

export const checkClaudeProviderStatus = Effect.fn("checkClaudeProviderStatus")(function* (
  claudeSettings: ClaudeSettings,
  resolveCapabilities?: (
    claudeSettings: ClaudeSettings,
  ) => Effect.Effect<ClaudeCapabilitiesProbe | undefined>,
  environment: NodeJS.ProcessEnv = process.env,
  resolveAccountUsage?: (claudeSettings: ClaudeSettings) => Effect.Effect<ClaudeUsageCheck>,
  resolveUsageAuthEmail?: (claudeSettings: ClaudeSettings) => Effect.Effect<string | undefined>,
  resolveTokenUsage?: (
    claudeSettings: ClaudeSettings,
  ) => Effect.Effect<ServerProviderAccountTokenUsage | undefined>,
  /**
   * Whether a CLI started now would try to renew the stored sign-in. The
   * `claude auth status` fallback below is skipped while it would: that
   * command starts the renewal and exits without waiting for it.
   */
  isSignInRenewalDue?: (claudeSettings: ClaudeSettings) => Effect.Effect<boolean>,
  /** The models Claude Code last reported, kept across checks by the caller. */
  lastReportedModels?: ClaudeReportedModelsStore,
): Effect.fn.Return<
  ServerProviderDraft,
  never,
  ChildProcessSpawner.ChildProcessSpawner | Path.Path
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const allModels = providerModelsFromSettings(
    BUILT_IN_MODELS,
    PROVIDER,
    claudeSettings.customModels,
    DEFAULT_CLAUDE_MODEL_CAPABILITIES,
  );

  if (!claudeSettings.enabled) {
    return makeDisabledClaudeProvider(claudeSettings, checkedAt, environment);
  }

  const versionProbe = yield* runClaudeCommand(claudeSettings, ["--version"], environment).pipe(
    Effect.timeoutOption(CLAUDE_COMMAND_PROBE_TIMEOUT_MS),
    Effect.result,
  );

  if (Result.isFailure(versionProbe)) {
    const error = versionProbe.failure;
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      modelCatalogSource: "fallback",
      models: allModels,
      probe: {
        installed: !isCommandMissingCause(error),
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: isCommandMissingCause(error)
          ? "Claude Agent CLI (`claude`) is not installed or not on PATH. Install Claude Code from https://claude.com/product/claude-code and run `claude` to sign in."
          : `Failed to execute Claude Agent CLI health check: ${error instanceof Error ? error.message : String(error)}.`,
      },
    });
  }

  if (Option.isNone(versionProbe.success)) {
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      modelCatalogSource: "fallback",
      models: allModels,
      probe: {
        installed: true,
        version: null,
        status: "warning",
        statusReason: "provider_probe_timeout",
        auth: { status: "unknown" },
        message:
          "Claude status check timed out after 30 seconds. Existing sessions may still work; Threadlines will retry in the background.",
      },
    });
  }

  const version = versionProbe.success.value;
  const parsedVersion = parseGenericCliVersion(`${version.stdout}\n${version.stderr}`);
  if (version.code !== 0) {
    const detail = detailFromResult(version);
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      modelCatalogSource: "fallback",
      models: allModels,
      probe: {
        installed: true,
        version: parsedVersion,
        status: "error",
        runnable: false,
        auth: { status: "unknown" },
        message: detail
          ? `Claude Agent CLI is installed but failed to run. ${detail}`
          : "Claude Agent CLI is installed but failed to run.",
      },
    });
  }

  const versionedBuiltInModels = getBuiltInClaudeModelsForVersion(parsedVersion);

  return yield* Effect.scoped(
    Effect.gen(function* () {
      // Overlap local token-history transcript scanning with the Claude
      // capabilities / auth / usage probes so disk I/O runs off the critical path.
      const tokenUsageFiber = resolveTokenUsage
        ? yield* resolveTokenUsage(claudeSettings).pipe(
            Effect.orElseSucceed(() => undefined),
            Effect.forkScoped,
          )
        : undefined;
      const tokenUsageEffect = tokenUsageFiber
        ? Fiber.join(tokenUsageFiber)
        : Effect.succeed(undefined);

      const capabilities = resolveCapabilities
        ? yield* resolveCapabilities(claudeSettings).pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
      const lastReported = lastReportedModels ? yield* lastReportedModels.get : undefined;
      const discoveredCatalog = capabilities
        ? mergeClaudeDiscoveredModels(capabilities.models, versionedBuiltInModels, parsedVersion)
        : withLastReportedClaudeModels(versionedBuiltInModels, lastReported);
      // What Claude Code listed once and no longer does stays, hidden from new
      // picks, for the threads and settings already on it.
      const droppedModels = capabilities
        ? claudeModelsDroppedByAnswer(lastReported, discoveredCatalog.models)
        : (lastReported?.dropped ?? []);
      if (capabilities && lastReportedModels) {
        // An answer replaces the last one, also when it lists no models.
        const reported = discoveredCatalog.models.filter((model) =>
          discoveredCatalog.reportedSlugs.has(model.slug),
        );
        yield* lastReportedModels.set(
          reported.length > 0 || droppedModels.length > 0
            ? { models: reported, dropped: droppedModels }
            : undefined,
        );
      }
      const upgradeMessage = formatClaudeUpgradeMessage(
        parsedVersion,
        discoveredCatalog.reportedSlugs,
      );
      const models = withClaudeModelsKeptForPicks(
        providerModelsFromSettings(
          discoveredCatalog.models,
          PROVIDER,
          claudeSettings.customModels,
          DEFAULT_CLAUDE_MODEL_CAPABILITIES,
        ),
        droppedModels,
      );
      // "live" is Claude Code's answer, now or as last kept, and replaces what
      // clients listed before, also when it names no models of its own. Only a
      // check with no answer to go on is a fallback, which keeps their last list.
      const modelCatalogSource = capabilities || lastReported ? "live" : "fallback";
      const slashCommands = capabilities?.slashCommands ?? [];
      const dedupedSlashCommands = dedupeSlashCommands(slashCommands);

      // SDK initialization also succeeds when signed out. Only account credential
      // fields establish configured auth; a model catalog alone does not.
      const credentialFields = [
        capabilities?.email,
        capabilities?.subscriptionType,
        capabilities?.tokenSource,
        capabilities?.apiKeySource,
        ...CLAUDE_TOKEN_AUTH_ENV_NAMES.map((name) => readEnvVar(environment, name)),
      ];
      let authenticated: boolean | undefined = credentialFields.some(
        (value) => presentCredentialString(value) !== undefined,
      )
        ? true
        : undefined;
      const renewalDue =
        authenticated === undefined && isSignInRenewalDue
          ? yield* isSignInRenewalDue(claudeSettings).pipe(Effect.orElseSucceed(() => true))
          : false;
      let authStatusMethod: string | undefined;
      let authStatusApiKeySource: string | undefined;
      let authStatusSubscriptionType: string | undefined;
      if (authenticated === undefined && !renewalDue) {
        const authProbe = yield* runClaudeCommand(
          claudeSettings,
          ["auth", "status"],
          environment,
        ).pipe(Effect.timeoutOption(CLAUDE_COMMAND_PROBE_TIMEOUT_MS), Effect.result);
        if (Result.isSuccess(authProbe) && Option.isSome(authProbe.success)) {
          try {
            // A signed-out CLI returns exit code 1 with a valid loggedIn:false result.
            const parsed: unknown = JSON.parse(authProbe.success.value.stdout);
            authenticated = extractAuthBoolean(parsed);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              const record = parsed as Record<string, unknown>;
              if (typeof record.authMethod === "string") {
                authStatusMethod = presentCredentialString(record.authMethod);
              }
              if (typeof record.apiKeySource === "string") {
                authStatusApiKeySource = presentCredentialString(record.apiKeySource);
              }
              if (typeof record.subscriptionType === "string") {
                authStatusSubscriptionType = presentCredentialString(record.subscriptionType);
              }
            }
          } catch {
            // Older CLIs and failed probes may not return structured auth status.
          }
        }
      }

      if (!capabilities || authenticated !== true) {
        const tokenUsage = yield* tokenUsageEffect;
        const localTokenAccountUsage = tokenUsage
          ? {
              source: "claude-oauth-usage" as const,
              checkedAt: tokenUsage.checkedAt,
              limits: [],
              tokenUsage,
            }
          : undefined;
        return buildServerProvider({
          presentation: CLAUDE_PRESENTATION,
          goalCapabilities: claudeGoalCapabilitiesForVersion(parsedVersion),
          enabled: claudeSettings.enabled,
          checkedAt,
          modelCatalogSource,
          models,
          slashCommands: dedupedSlashCommands,
          probe: {
            installed: true,
            version: parsedVersion,
            status: "warning",
            auth: { status: authenticated === false ? "unauthenticated" : "unknown" },
            ...(localTokenAccountUsage ? { accountUsage: localTokenAccountUsage } : {}),
            message:
              authenticated === false
                ? "Claude is not signed in. Run `claude auth login` to sign in."
                : "Could not verify Claude authentication status from initialization result.",
          },
        });
      }

      const authMetadata = claudeAuthMetadata({
        subscriptionType:
          presentCredentialString(capabilities.subscriptionType) ?? authStatusSubscriptionType,
        authMethod: presentCredentialString(capabilities.tokenSource) ?? authStatusMethod,
        apiKeySource: presentCredentialString(capabilities.apiKeySource) ?? authStatusApiKeySource,
        hasLongLivedOAuthToken: hasClaudeChatOnlyToken(environment),
        hasApiKeyEnv: hasClaudeApiKeyEnv(environment),
      });
      const isApiKeyAuth = authMetadata?.type === "apiKey";
      const isLongLivedOAuthAuth = authMetadata?.type === "longLivedOAuthToken";
      // Subscription usage comes from the Claude Code OAuth credential, which
      // does not exist for API-key auth — skip the lookup entirely there.
      const [usageCheck, tokenUsage] = yield* Effect.all(
        [
          resolveAccountUsage && !isApiKeyAuth
            ? resolveAccountUsage(claudeSettings).pipe(
                Effect.orElseSucceed((): ClaudeUsageCheck | undefined => undefined),
              )
            : Effect.succeed(undefined),
          tokenUsageEffect,
        ],
        { concurrency: "unbounded" },
      );
      // A check without numbers leaves them out here; the driver folds the last
      // reading back in when it publishes (`carryClaudeUsageAcrossChecks`).
      const accountUsage = usageCheck?._tag === "Fresh" ? usageCheck.usage : undefined;
      // The config file used for display can change independently of the quiet usage session.
      const matchesChatAccount =
        isLongLivedOAuthAuth &&
        usageCheck?._tag === "Fresh" &&
        usageCheck.ownerEmail &&
        usageCheck.ownerEmail === claudeEmailKey(capabilities.email);
      const localTokenAccountUsage = tokenUsage
        ? {
            source: "claude-oauth-usage" as const,
            checkedAt: tokenUsage.checkedAt,
            limits: [],
            tokenUsage,
          }
        : undefined;
      const combinedAccountUsage = accountUsage
        ? {
            ...accountUsage,
            ...(matchesChatAccount ? { matchesChatAccount: true as const } : {}),
            ...(tokenUsage ? { tokenUsage } : {}),
          }
        : localTokenAccountUsage;
      // The usage account only matters while a normal sign-in exists to read it for.
      const normalSignInGone =
        usageCheck?._tag === "Unavailable" && usageCheck.reason === "signed_out";
      const resolvedUsageEmail =
        resolveUsageAuthEmail && isLongLivedOAuthAuth && !normalSignInGone
          ? yield* resolveUsageAuthEmail(claudeSettings).pipe(Effect.orElseSucceed(() => undefined))
          : undefined;
      const usageEmail =
        resolvedUsageEmail &&
        claudeEmailKey(resolvedUsageEmail) !== claudeEmailKey(capabilities.email)
          ? resolvedUsageEmail
          : undefined;
      return buildServerProvider({
        presentation: CLAUDE_PRESENTATION,
        goalCapabilities: claudeGoalCapabilitiesForVersion(parsedVersion),
        enabled: claudeSettings.enabled,
        checkedAt,
        modelCatalogSource,
        // The picker also offers models the installed CLI understands.
        // Only the rows Claude returned can authorize an automatic switch.
        models: models.map((model) =>
          discoveredCatalog.reportedSlugs.has(model.slug) ||
          model.isCustom ||
          model.keptForExistingPicks
            ? model
            : { ...model, fallbackOnly: true as const },
        ),
        slashCommands: dedupedSlashCommands,
        probe: {
          installed: true,
          version: parsedVersion,
          status: "ready",
          auth: {
            status: "authenticated",
            ...(capabilities.email ? { email: capabilities.email } : {}),
            ...(authMetadata ? authMetadata : {}),
            ...(usageEmail ? { usageEmail } : {}),
            capabilities: claudeAuthCapabilities({
              isApiKeyAuth,
              isLongLivedOAuthAuth,
              usageCheck,
            }),
          },
          ...(combinedAccountUsage ? { accountUsage: combinedAccountUsage } : {}),
          ...(upgradeMessage ? { message: upgradeMessage } : {}),
        },
      });
    }),
  );
});

/**
 * Whether chat runs on the saved claude.ai sign-in: signed in on a Claude
 * plan, not on an API key or a long-lived token from `claude setup-token`.
 * Only then does that sign-in's end matter to chat.
 */
export function claudeChatUsesStoredSignIn(provider: Pick<ServerProviderDraft, "auth">): boolean {
  const { status, type } = provider.auth;
  return (
    status === "authenticated" &&
    type !== undefined &&
    type !== "apiKey" &&
    type !== "longLivedOAuthToken"
  );
}

/** The snapshot with its sign-in end, or without one when there is none to show. */
export function withClaudeSignInEnds<A extends Pick<ServerProviderDraft, "auth">>(
  provider: A,
  signInEnds: ServerProviderSignInEnds | undefined,
): A {
  const { signInEnds: _previous, ...auth } = provider.auth;
  return {
    ...provider,
    auth: signInEnds !== undefined ? { ...auth, signInEnds } : auth,
  };
}

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

export const makePendingClaudeProvider = (
  claudeSettings: ClaudeSettings,
  environment: NodeJS.ProcessEnv = process.env,
): Effect.Effect<ServerProviderDraft> =>
  Effect.gen(function* () {
    const checkedAt = yield* nowIso;
    const models = providerModelsFromSettings(
      BUILT_IN_MODELS,
      PROVIDER,
      claudeSettings.customModels,
      DEFAULT_CLAUDE_MODEL_CAPABILITIES,
    );

    if (!claudeSettings.enabled) {
      return makeDisabledClaudeProvider(claudeSettings, checkedAt, environment);
    }

    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: true,
      checkedAt,
      modelCatalogSource: "fallback",
      models,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        statusReason: "provider_probe_pending",
        auth: { status: "unknown" },
        message: "Claude provider status has not been checked in this session yet.",
      },
    });
  });

export { probeClaudeCapabilities };
