/**
 * AntigravityAcpSupport — the Google Antigravity descriptor for the generic
 * ACP driver, built per provider instance (each instance has its own
 * profile and shares the managed runtime).
 *
 * Antigravity runs as Google's Antigravity CLI in ACP mode (`agy acp`),
 * which Threadlines downloads and verifies itself
 * (`antigravity/AntigravityRuntime`), or a custom `agy` the user names.
 * Either must be at least `ANTIGRAVITY_MIN_VERSION`. What differs from other
 * ACP agents:
 *
 * - Sign-in happens outside ACP (`antigravity/AntigravityAuth`); a session
 *   without one is refused, and the status says so.
 * - Modes `default` / `accept-edits` / `auto` (where the session offers it)
 *   map onto the runtime modes; full access runs in `default` and
 *   Threadlines answers each request.
 * - Questions arrive as permission requests (`interaction_*` ids).
 * - The reasoning level is its own `thought_level` option, listed for the
 *   selected model only, so each model's levels are remembered as they are
 *   seen. Older agents folded it into the model name ("Gemini 3.8 Flash
 *   (High)"); that is still read as a fallback.
 * - `/plan <task>` writes a plan file into the profile and stops for review:
 *   that is plan mode.
 * - The session lists its own `/` commands and skills, which the composer
 *   offers; a message starting with one goes as typed.
 * - It can't rewind its conversation, so a revert starts a new session
 *   seeded with the turns kept.
 * - Edits carry exact ACP `diff` content, and the agent writes the files
 *   itself, so no client file system is offered.
 *
 * @module provider/acp/AntigravityAcpSupport
 */
import {
  makeAntigravityReview,
  supportsAntigravityReview,
} from "../antigravity/AntigravityReview.ts";
import { sweepStaleSideRuntimeHomes } from "../sideRuntimeHome.ts";
import { spawn as spawnChild } from "node:child_process";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, posix, resolve as resolvePath, win32 } from "node:path";
import { createInterface } from "node:readline";

import {
  AntigravitySettings,
  type ModelCapabilities,
  ProviderDriverKind,
  type ProviderInteractionMode,
  type ProviderOptionSelection,
  type ProviderUserInputAnswers,
  type RuntimeMode,
  type ServerProviderModel,
  type UserInputQuestion,
} from "@threadlines/contracts";
import {
  createModelCapabilities,
  getProviderOptionSelectionValue,
} from "@threadlines/shared/model";
import { compareSemverVersions } from "@threadlines/shared/semver";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { withUsualCommandLookup } from "@threadlines/shared/windowsCommandLookup";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/schema";

import {
  ANTIGRAVITY_MIN_VERSION,
  antigravityLaunchArgs,
  antigravityMeetsVersionFloor,
  antigravitySupportsEmbeddedMediaVersion,
  antigravitySupportsNativeLazyMcpVersion,
  antigravitySupportsTildeManifestPaths,
  type AntigravityPlatformRelease,
} from "../antigravity/AntigravityRelease.ts";
import type { AntigravityReleaseSource } from "../antigravity/AntigravityReleaseSource.ts";
import { antigravityAttachmentDelivery } from "../antigravity/AntigravityAttachments.ts";
import {
  measureAntigravityConversationTree,
  removeAntigravityConversationTree,
  removeAntigravitySessionFiles,
} from "../antigravity/AntigravitySessionLog.ts";
import { antigravitySubagents } from "../antigravity/AntigravitySubagents.ts";
import {
  readAntigravitySwarmMemberTranscript,
  readAntigravitySwarmState,
} from "../antigravity/AntigravitySwarmBoard.ts";
import {
  type AntigravityAutoReview,
  extractAntigravityAutoReview,
  normalizeAntigravitySessionUpdate,
  normalizeAntigravityToolCall,
  readAntigravityAutoReview,
} from "../antigravity/AntigravityToolCalls.ts";
import { antigravityTurnBehavior } from "../antigravity/AntigravityTurns.ts";
import {
  ANTIGRAVITY_CATALOG_VERSION,
  acquireAntigravityTempDir,
  recordAntigravityAgent,
  antigravityAppDataDirArg,
  antigravityEnvironment,
  type AntigravityCatalogCache,
  type AntigravityInstancePaths,
  type AntigravityModelChoice,
  type AntigravityThoughtLevels,
  prepareAntigravityProfile,
  readAntigravityAgentRefusal,
  readAntigravityCatalog,
  stripAntigravityAmbientEnv,
  writeAntigravityAgentRefusal,
  writeAntigravityCatalog,
} from "../antigravity/AntigravityProfile.ts";
import {
  antigravitySupportsHomeAgentsSkills,
  makeAntigravitySkillsLister,
} from "../antigravity/AntigravitySkills.ts";
import {
  resolveAntigravityPreloadMcpServers,
  resolveAntigravitySessionMcpRemotePolicy,
} from "../antigravity/AntigravityExtensions.ts";
import { materializeAntigravityProjectOverlay } from "../antigravity/AntigravityProjectOverrides.ts";
import {
  isStdioMcpServer,
  wrapAntigravityMcpConfigEntryWithElicitationProxy,
  wrapStdioMcpServerWithElicitationProxy,
} from "./acpMcpElicitationProxy.ts";
import { windowsPathReadingsFromUrlPathname } from "./acpWindowsPaths.ts";
import { antigravityUserHome } from "../antigravity/AntigravityUserConfig.ts";
import { holdLaunchGate, type LaunchGate } from "../managedRuntime/LaunchGate.ts";
import {
  antigravityCredentialEnvironment,
  antigravityCredentialFingerprint,
  antigravitySignInStatus,
  type AntigravitySignInConfig,
  readAntigravityGoogleSignIn,
  readAntigravitySignInCheck,
  resolveAntigravityAdc,
} from "../antigravity/AntigravitySignInMethod.ts";
import type {
  AntigravityInstalledRuntime,
  AntigravityRuntime,
} from "../antigravity/AntigravityRuntime.ts";
import {
  type AntigravityUsageReader,
  withAntigravityUsage,
} from "../antigravity/AntigravityUsage.ts";
import { detectionAt } from "../providerDetection.ts";
import type {
  ProviderMaintenanceCapabilities,
  ProviderMaintenanceCommandAction,
} from "../providerMaintenance.ts";
import { THREADLINES_ACP_CLIENT_INFO } from "./acpClientInfo.ts";
import type {
  AcpElicitationFormRequest,
  AcpElicitationFormResponse,
  AcpElicitationQuestions,
  AcpModelOptions,
  AcpPermissionRequestMetadata,
  AcpPermissionRequestMetadataOptions,
  AcpProviderDescriptor,
  AcpProviderProbeOutcome,
  AcpThreadGoals,
} from "./AcpProviderDescriptor.ts";
import {
  acpThoughtLevelDescriptorId,
  flattenSessionConfigSelectOptions,
  hasAcpModelCapabilities,
  selectConfigOptionCurrentValue,
} from "./AcpProviderModels.ts";
import {
  type AcpToolCallState,
  findModelConfigOption,
  findThoughtLevelConfigOption,
} from "./AcpRuntimeModel.ts";
import type { AcpSessionRuntimeShape } from "./AcpSessionRuntime.ts";
import { ProviderSetupError } from "../Errors.ts";

const decodeAntigravitySettings = Schema.decodeSync(AntigravitySettings);

export const ANTIGRAVITY_DRIVER_KIND = ProviderDriverKind.make("antigravity");
const DISPLAY_NAME = "Antigravity";
/** Windows cold starts unpack the whole runtime first. */
const ANTIGRAVITY_DISCOVERY_TIMEOUT_MS = 90_000;
const VALIDATE_TIMEOUT_MS = 90_000;

export const ANTIGRAVITY_PRESENTATION = {
  displayName: DISPLAY_NAME,
  showInteractionModeToggle: true,
  // Auto runs the CLI's own `auto` where the session offers it, else
  // Auto-accept edits (`antigravityAgentMode`).
  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
} as const;

/**
 * The agent's own mode for a thread's access level. Auto is the CLI's own
 * `auto` where the session offers it, else Auto-accept edits. Full access has
 * no CLI mode (the CLI refuses `yolo`): it runs in `default`, and Threadlines
 * answers each request itself, as the ACP core does for full access.
 */
export function antigravityAgentMode(
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode | undefined,
  availableModeIds: ReadonlyArray<string>,
): "default" | "accept-edits" | "auto" {
  // `/plan` only writes a plan; nothing else should run unasked.
  if (interactionMode === "plan") return "default";
  switch (runtimeMode) {
    case "full-access":
    case "approval-required":
      return "default";
    case "auto":
      return availableModeIds.includes("auto") ? "auto" : "accept-edits";
    case "auto-accept-edits":
      return "accept-edits";
  }
}

/**
 * Whether `version` is at least the minimum, by its numbers: `1.5.9+local`
 * is 1.5.9, and a prerelease of the minimum (`1.5.14-rc.1`) is below it.
 * Undefined when it isn't a version.
 */
/**
 * Antigravity's commands that Threadlines does itself: plan mode is the
 * composer's `/plan` (sent as the CLI's `/plan`), and signing in or out is on
 * the provider's row in Settings, where it stops the account's chats.
 */
const ANTIGRAVITY_AGENT_COMMANDS = {
  hidden: new Set(["plan", "login", "logout"]),
  slashSkills: true,
} as const;

const ANTIGRAVITY_GOAL_COMPLETE_MARKER = "<!-- GOAL_COMPLETE -->";
const ANTIGRAVITY_GOAL_CANCELLED_MARKER = "<!-- GOAL_CANCELLED -->";
const ANTIGRAVITY_GOAL_CANCEL_PROMPT =
  "Stop and cancel the active /goal now (or confirm no goal is active). Confirm by including <!-- GOAL_CANCELLED --> in your response.";

export const ANTIGRAVITY_GOAL_CAPABILITIES = {
  pause: false,
  tokenBudget: false,
  progress: "tokens",
} as const;

export const ANTIGRAVITY_THREAD_GOALS: AcpThreadGoals = {
  capabilities: ANTIGRAVITY_GOAL_CAPABILITIES,
  setGoal: ({ input, current }) => {
    if (input.status === "paused") {
      return { error: "Antigravity goals cannot be paused." };
    }
    const objective = (input.objective ?? current?.objective ?? "").trim();
    if (objective.length === 0) {
      return { error: "Goal objective cannot be empty." };
    }
    const extraContext = input.context?.trim();
    const prompt =
      extraContext && extraContext.length > 0
        ? `/goal ${objective}\n\n${extraContext}`
        : `/goal ${objective}`;
    return {
      prompt,
      cancelRunning: current !== null && current.status === "active",
      startsWorkTurn: true,
      fallbackGoal: (now) => ({
        objective,
        status: "active",
        tokenBudget: null,
        tokensUsed: 0,
        timeUsedSeconds: 0,
        createdAt: now,
        updatedAt: now,
      }),
    };
  },
  clearGoal: ({ current }) => {
    if (current !== null && current.status === "complete") {
      return null;
    }
    return {
      prompt: ANTIGRAVITY_GOAL_CANCEL_PROMPT,
      cancelRunning: true,
      startsWorkTurn: false,
    };
  },
  validateClearReply: (reply) =>
    reply.includes(ANTIGRAVITY_GOAL_CANCELLED_MARKER)
      ? undefined
      : "Antigravity did not confirm goal cancellation.",
  observeTurn: ({ role, text, current, tokensUsed, now }) => {
    if (role === "user") {
      const match = /^\/goal(?:\s+([\s\S]+))?$/iu.exec(text.trim());
      const objective = match?.[1]?.trim();
      if (!objective) {
        return undefined;
      }
      return {
        objective,
        status: "active",
        tokenBudget: null,
        tokensUsed: 0,
        timeUsedSeconds: 0,
        createdAt: now,
        updatedAt: now,
      };
    }
    if (current === null) {
      return undefined;
    }
    if (text.includes(ANTIGRAVITY_GOAL_CANCELLED_MARKER)) {
      return null;
    }
    if (text.includes(ANTIGRAVITY_GOAL_COMPLETE_MARKER)) {
      return {
        ...current,
        status: "complete",
        tokensUsed: tokensUsed ?? current.tokensUsed,
        updatedAt: now,
      };
    }
    if (
      current.status === "active" &&
      tokensUsed !== undefined &&
      tokensUsed > current.tokensUsed
    ) {
      return {
        ...current,
        tokensUsed,
        updatedAt: now,
      };
    }
    return undefined;
  },
};

export function meetsAntigravityMinimum(version: string): boolean | undefined {
  return antigravityMeetsVersionFloor(version, ANTIGRAVITY_MIN_VERSION);
}

/**
 * Whether `initialize` belongs to Antigravity CLI 1.5.26+, which loads ACP
 * client-configured MCP servers lazily by default and honors per-tool
 * `_meta["antigravity/alwaysLoad"]` and session `_meta.antigravity.eagerMcpServers`.
 */
export function antigravitySupportsNativeLazyMcp(
  response: Pick<EffectAcpSchema.InitializeResponse, "agentInfo">,
): boolean {
  return antigravitySupportsNativeLazyMcpVersion(response.agentInfo?.version);
}

/**
 * Whether `initialize` belongs to Antigravity CLI 1.5.27+, which accepts
 * embedded binary media `resource` blocks (`audio/*`, `video/*`,
 * `application/pdf`) in `session/prompt`.
 */
export function antigravitySupportsEmbeddedMedia(
  response: Pick<EffectAcpSchema.InitializeResponse, "agentInfo">,
): boolean {
  return antigravitySupportsEmbeddedMediaVersion(response.agentInfo?.version);
}

/** Why an agent can't run sessions, by its `initialize` answer; undefined when it can. */
export function antigravityAgentProblem(
  response: Pick<EffectAcpSchema.InitializeResponse, "agentInfo">,
): string | undefined {
  const version = response.agentInfo?.version?.trim() ?? "";
  const meets = meetsAntigravityMinimum(version);
  if (meets === undefined) {
    return `This Antigravity doesn't say its version. Threadlines needs Google's Antigravity CLI ${ANTIGRAVITY_MIN_VERSION} or newer.`;
  }
  return meets
    ? undefined
    : `This Antigravity is ${version}. Threadlines needs ${ANTIGRAVITY_MIN_VERSION} or newer: update Google's Antigravity CLI (\`agy update\`), or clear the custom path to use the copy Threadlines installs.`;
}

/** A path to Google's old ACP server, which the CLI replaced. */
export const isLegacyAntigravityServerPath = (path: string) =>
  /^(agy_acp_server|localharness_external)(\.(par|exe))?$/iu.test(
    path.trim().split(/[\\/]/u).at(-1) ?? "",
  );

const LEGACY_PATH_MESSAGE =
  "This path is Google's old Antigravity server, which no longer works. Point it at Google's Antigravity CLI (`agy`), or clear it to use the copy Threadlines installs.";

// ── Sign-in URL ──────────────────────────────────────────────────────

const SIGN_IN_PREFIX = "Open the following link to authenticate the ACP server: ";

/**
 * The Google sign-in URL from an agent stderr line. Only Google's OAuth
 * endpoint with a loopback redirect counts, so a stray line cannot point a
 * client somewhere else.
 */
export function parseAntigravitySignInUrl(line: string): string | undefined {
  const start = line.indexOf(SIGN_IN_PREFIX);
  if (start === -1) return undefined;
  const raw = line.slice(start + SIGN_IN_PREFIX.length).trim();
  if (raw.length === 0 || raw.length > 16_384 || /\s/u.test(raw)) return undefined;
  try {
    const url = new URL(raw);
    if (url.origin !== "https://accounts.google.com" || url.pathname !== "/o/oauth2/v2/auth") {
      return undefined;
    }
    const redirect = url.searchParams.get("redirect_uri");
    if (!redirect || !/^http:\/\/127\.0\.0\.1:\d{4,5}\/$/u.test(redirect)) return undefined;
    if (!url.searchParams.get("state")) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

// ── Models: one family per model, effort as an option ────────────────

const EFFORT_NAME = /^(.*\S)\s*\((Extra High|XHigh|High|Medium|Low|Minimal)\)$/iu;
const EFFORT_ORDER = ["extra high", "xhigh", "high", "medium", "low", "minimal"];
export const ANTIGRAVITY_EFFORT_OPTION_ID = "effort";
const ORCHESTRATOR_NAME = /^Orchestrator\s*\(([^()]+)\)$/iu;
export const ANTIGRAVITY_ORCHESTRATOR_SLUG = "orchestrator";
export const ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION_ID = "planner";
const ANTIGRAVITY_MODEL_PROBE_STEP_TIMEOUT = "4 seconds";

export interface AntigravityOrchestratorVariant {
  readonly planner: string;
  readonly label: string;
  readonly agentId: string;
}

function parseAntigravityOrchestratorVariants(
  choices: ReadonlyArray<{ readonly value: string; readonly name: string }>,
): ReadonlyArray<AntigravityOrchestratorVariant> {
  const variants: Array<AntigravityOrchestratorVariant> = [];
  const seen = new Set<string>();
  for (const choice of choices) {
    const match = ORCHESTRATOR_NAME.exec(choice.name.trim());
    if (!match?.[1]) continue;
    const label = match[1].trim();
    const planner = label.toLowerCase().replace(/\s+/gu, "-");
    if (!planner || seen.has(planner)) continue;
    seen.add(planner);
    variants.push({ planner, label, agentId: choice.value });
  }
  return variants;
}

/**
 * Folds multiple `Orchestrator (<Planner>)` presets (such as `Orchestrator (Neon)`
 * and `Orchestrator (Carbon)`) into one `Orchestrator` model with a `Planner`
 * select option, matching Antigravity CLI's own picker. Single-orchestrator
 * accounts (like Gemini Enterprise) keep their single row as-is.
 */
export function foldAntigravityOrchestratorModels(
  models: ReadonlyArray<ServerProviderModel>,
): ReadonlyArray<ServerProviderModel> {
  if (models.some((model) => !model.isCustom && model.slug === ANTIGRAVITY_ORCHESTRATOR_SLUG)) {
    return models;
  }
  const matched: Array<{
    readonly model: ServerProviderModel;
    readonly planner: string;
    readonly label: string;
  }> = [];
  const seenPlanners = new Set<string>();
  const matchedSet = new Set<ServerProviderModel>();
  for (const model of models) {
    if (model.isCustom) continue;
    const descriptors = model.capabilities?.optionDescriptors ?? [];
    if (
      descriptors.some((descriptor) => descriptor.id === ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION_ID)
    ) {
      continue;
    }
    const match = ORCHESTRATOR_NAME.exec(model.name.trim());
    if (!match?.[1]) continue;
    const label = match[1].trim();
    const planner = label.toLowerCase().replace(/\s+/gu, "-");
    if (!planner) continue;
    matchedSet.add(model);
    if (!seenPlanners.has(planner)) {
      seenPlanners.add(planner);
      matched.push({ model, planner, label });
    }
  }
  if (matched.length < 2) {
    return models;
  }

  const first = matched[0]!;
  const extraDescriptors = (first.model.capabilities?.optionDescriptors ?? []).filter(
    (descriptor) => descriptor.id !== ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION_ID,
  );
  const folded: ServerProviderModel = {
    slug: ANTIGRAVITY_ORCHESTRATOR_SLUG,
    name: "Orchestrator",
    isCustom: false,
    ...(matched.some((entry) => entry.model.isDefault === true) ? { isDefault: true } : {}),
    capabilities: createModelCapabilities({
      optionDescriptors: [
        {
          id: ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION_ID,
          label: "Planner",
          type: "select",
          options: matched.map((entry, index) =>
            index === 0
              ? { id: entry.planner, label: entry.label, isDefault: true as const }
              : { id: entry.planner, label: entry.label },
          ),
          currentValue: first.planner,
        },
        ...extraDescriptors,
      ],
    }),
  };

  let inserted = false;
  const result: Array<ServerProviderModel> = [];
  const keptRawPresets: Array<ServerProviderModel> = [];
  for (const model of models) {
    if (!matchedSet.has(model)) {
      result.push(model);
      continue;
    }
    if (!inserted) {
      result.push(folded);
      inserted = true;
    }
    // Keep each raw preset hidden for existing threads, room invites, and
    // scheduled tasks so a saved Carbon or Argon pick is never silently
    // rewritten to the default planner.
    const { isDefault: _isDefault, ...rawPreset } = model;
    keptRawPresets.push({
      ...rawPreset,
      isHidden: true,
      keptForExistingPicks: true,
    });
  }
  return [...result, ...keptRawPresets];
}

export interface AntigravityModelFamily {
  readonly slug: string;
  readonly name: string;
  /** Agent model id per effort, in display order. */
  readonly variants: ReadonlyArray<{
    readonly effort: string;
    readonly label: string;
    readonly agentId: string;
  }>;
}

/**
 * Groups the agent's models by name: "Gemini 3.8 Flash (High)" and
 * "(Low)" become the family `gemini-3.8-flash`. Ids are not used to group:
 * "Gemini 3.1 Pro (High)" is `gemini-pro-agent`.
 */
export function foldAntigravityModels(
  choices: ReadonlyArray<AntigravityModelChoice>,
): ReadonlyArray<AntigravityModelFamily> {
  const families = new Map<
    string,
    { name: string; variants: AntigravityModelFamily["variants"][number][] }
  >();
  for (const choice of choices) {
    const match = EFFORT_NAME.exec(choice.name.trim());
    const familyName = match?.[1] ?? choice.name.trim();
    const effort = match?.[2]?.toLowerCase() ?? "";
    const slug = familyName.toLowerCase().replace(/\s+/gu, "-");
    const family = families.get(slug) ?? { name: familyName, variants: [] };
    if (!family.variants.some((variant) => variant.effort === effort)) {
      family.variants.push({ effort, label: match?.[2] ?? "", agentId: choice.value });
    }
    families.set(slug, family);
  }
  return Array.from(families, ([slug, family]) => ({
    slug,
    name: family.name,
    variants: [...family.variants].sort(
      (a, b) => EFFORT_ORDER.indexOf(a.effort) - EFFORT_ORDER.indexOf(b.effort),
    ),
  }));
}

function familyCapabilities(family: AntigravityModelFamily): ModelCapabilities {
  const efforts = family.variants.filter((variant) => variant.effort !== "");
  if (efforts.length < 2) return createModelCapabilities({ optionDescriptors: [] });
  const preferred = efforts[0]!.effort;
  return createModelCapabilities({
    optionDescriptors: [
      {
        id: ANTIGRAVITY_EFFORT_OPTION_ID,
        label: "Reasoning",
        type: "select",
        options: efforts.map((variant) =>
          variant.effort === preferred
            ? { id: variant.effort, label: variant.label, isDefault: true as const }
            : { id: variant.effort, label: variant.label },
        ),
        currentValue: preferred,
      },
    ],
  });
}

export function antigravityModelsFromChoices(
  choices: ReadonlyArray<AntigravityModelChoice>,
): ReadonlyArray<ServerProviderModel> {
  return foldAntigravityOrchestratorModels(
    foldAntigravityModels(choices).map((family) => ({
      slug: family.slug,
      name: family.name,
      isCustom: false,
      capabilities: familyCapabilities(family),
    })),
  );
}

const modelChoices = (configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>) =>
  flattenSessionConfigSelectOptions(findModelConfigOption(configOptions));

/**
 * Whether a model list has at least one family split into multiple
 * effort-suffixed entries ("Gemini 3.8 Flash (High)" and "(Low)"). A modern
 * catalog with a single unrelated entry like "GPT-OSS 120B (Medium)" is not
 * a legacy effort-in-name catalog.
 */
function hasFoldableAntigravityModels(choices: ReadonlyArray<AntigravityModelChoice>): boolean {
  return foldAntigravityModels(choices).some(
    (family) => family.variants.filter((variant) => variant.effort !== "").length >= 2,
  );
}

/** The session's `thought_level` option: the selected model's reasoning levels. */
export function antigravityThoughtLevels(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
): AntigravityThoughtLevels | undefined {
  const option = findThoughtLevelConfigOption(configOptions);
  const options = flattenSessionConfigSelectOptions(option);
  if (!option || options.length === 0) return undefined;
  const currentValue = selectConfigOptionCurrentValue(option);
  return {
    configId: option.id,
    name: option.name.trim() || "Reasoning",
    options,
    ...(currentValue ? { currentValue } : {}),
  };
}

function thoughtLevelCapabilities(levels: AntigravityThoughtLevels | null): ModelCapabilities {
  if (!levels || levels.options.length < 2)
    return createModelCapabilities({ optionDescriptors: [] });
  const preferred = levels.currentValue ?? levels.options[0]!.value;
  return createModelCapabilities({
    optionDescriptors: [
      {
        // Canonical reasoning id so EffortMeter and reasoning helpers recognize it;
        // GENERIC_ACP_MODEL_OPTION_MAPPING maps selections back onto `levels.configId`.
        id: acpThoughtLevelDescriptorId(levels.configId),
        label: levels.name,
        type: "select",
        options: levels.options.map((option) =>
          option.value === preferred
            ? { id: option.value, label: option.name || option.value, isDefault: true as const }
            : { id: option.value, label: option.name || option.value },
        ),
        currentValue: preferred,
      },
    ],
  });
}

/**
 * The picker's models from a saved list. With reasoning levels as their own
 * option, each model shows the levels seen for it, or the current model's
 * until it has been seen; without them (older agents), models fold by name.
 */
export function antigravityModelsFromCatalog(
  catalog: Pick<AntigravityCatalogCache, "choices" | "currentValue" | "thoughtLevels">,
): ReadonlyArray<ServerProviderModel> {
  const levels = catalog.thoughtLevels ?? {};
  if (Object.keys(levels).length === 0) return antigravityModelsFromChoices(catalog.choices);
  const shared = (catalog.currentValue ? levels[catalog.currentValue] : undefined) ?? null;
  return foldAntigravityOrchestratorModels(
    catalog.choices.map((choice) => ({
      slug: choice.value,
      name: choice.name || choice.value,
      isCustom: false,
      capabilities: thoughtLevelCapabilities(
        choice.value in levels
          ? (levels[choice.value] ?? null)
          : ORCHESTRATOR_NAME.test(choice.name.trim())
            ? null
            : shared,
      ),
    })),
  );
}

function sameAntigravityChoices(
  left: ReadonlyArray<AntigravityModelChoice>,
  right: ReadonlyArray<AntigravityModelChoice>,
): boolean {
  return (
    left.length === right.length &&
    left.every((entry, index) => {
      const other = right[index];
      return other !== undefined && entry.value === other.value && entry.name === other.name;
    })
  );
}

function sameAntigravityOptionValues(
  left: ReadonlyArray<AntigravityModelChoice>,
  right: ReadonlyArray<AntigravityModelChoice>,
): boolean {
  if (left.length !== right.length) return false;
  const rightValues = new Set(right.map((entry) => entry.value));
  return rightValues.size === left.length && left.every((entry) => rightValues.has(entry.value));
}

function sameAntigravityThoughtLevels(
  left: AntigravityCatalogCache["thoughtLevels"],
  right: AntigravityCatalogCache["thoughtLevels"],
): boolean {
  const leftEntries = Object.entries(left ?? {});
  const rightRecord = right ?? {};
  if (leftEntries.length !== Object.keys(rightRecord).length) return false;
  return leftEntries.every(([model, levels]) => {
    if (!(model in rightRecord)) return false;
    const other = rightRecord[model];
    if (levels === null || other === null || other === undefined) return levels === other;
    return (
      levels.configId === other.configId &&
      levels.name === other.name &&
      levels.currentValue === other.currentValue &&
      sameAntigravityChoices(levels.options, other.options)
    );
  });
}

function sameAntigravityCatalog(
  left: AntigravityCatalogCache,
  right: AntigravityCatalogCache,
): boolean {
  return (
    left.currentValue === right.currentValue &&
    left.probed === right.probed &&
    left.fingerprint === right.fingerprint &&
    left.agentVersion === right.agentVersion &&
    left.catalogVersion === right.catalogVersion &&
    sameAntigravityChoices(left.choices, right.choices) &&
    sameAntigravityThoughtLevels(left.thoughtLevels, right.thoughtLevels)
  );
}

/**
 * The saved list after a session reported `configOptions`: its models, and
 * the reasoning levels of the one selected, kept with what earlier sessions
 * saw of the others. When `preserveDefaults` is set (resumed or forked
 * sessions), existing defaults stay put so a conversation's saved level never
 * replaces the model's fresh-session default.
 */
export function nextAntigravityCatalog(
  previous: AntigravityCatalogCache | undefined,
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
  options?: { readonly preserveDefaults?: boolean; readonly preserveDefaultModel?: boolean },
):
  | Pick<AntigravityCatalogCache, "choices" | "currentValue" | "thoughtLevels" | "probed">
  | undefined {
  const choices: ReadonlyArray<AntigravityModelChoice> = modelChoices(configOptions);
  if (choices.length === 0) return undefined;
  const preserveDefaults = options?.preserveDefaults === true;
  const preserveDefaultModel = preserveDefaults || options?.preserveDefaultModel === true;
  const reportedModel = selectConfigOptionCurrentValue(findModelConfigOption(configOptions));
  const listed = new Set(choices.map((choice) => choice.value));
  const thoughtLevels: Record<string, AntigravityThoughtLevels | null> = {};
  for (const [model, levels] of Object.entries(previous?.thoughtLevels ?? {})) {
    if (listed.has(model)) thoughtLevels[model] = levels;
  }
  const current = antigravityThoughtLevels(configOptions);
  if (preserveDefaults) {
    if (reportedModel && reportedModel in thoughtLevels) {
      const existing = thoughtLevels[reportedModel];
      if (!current) {
        thoughtLevels[reportedModel] = null;
      } else if (
        existing !== null &&
        existing !== undefined &&
        existing.currentValue !== undefined &&
        sameAntigravityOptionValues(existing.options, current.options)
      ) {
        thoughtLevels[reportedModel] = {
          ...current,
          currentValue: existing.currentValue,
        };
      } else {
        // The model gained thought levels or its offered values changed: drop
        // the entry so the next status check probes its fresh default cleanly.
        delete thoughtLevels[reportedModel];
      }
    }
  } else if (reportedModel && (current || Object.keys(thoughtLevels).length > 0)) {
    // A model whose levels aren't an option of their own (older agents) records nothing.
    thoughtLevels[reportedModel] = current ?? null;
  }
  const currentValue = preserveDefaultModel
    ? previous?.currentValue && listed.has(previous.currentValue)
      ? previous.currentValue
      : undefined
    : reportedModel;
  const previousListed = new Set((previous?.choices ?? []).map((choice) => choice.value));
  const probed =
    previous?.probed === true &&
    choices.every((choice) => previousListed.has(choice.value)) &&
    choices.every((choice) => choice.value in thoughtLevels);
  return {
    choices,
    ...(currentValue ? { currentValue } : {}),
    ...(Object.keys(thoughtLevels).length > 0 ? { thoughtLevels } : {}),
    ...(probed ? { probed: true } : {}),
  };
}

/**
 * Whether a saved catalog already has per-model reasoning levels for every
 * listed model (or came from an older effort-in-name agent). An incomplete
 * catalog triggers one discovery pass so every model's own options are known.
 */
export function isAntigravityCatalogComplete(catalog: AntigravityCatalogCache): boolean {
  if (catalog.probed === true) return true;
  const levels = catalog.thoughtLevels;
  if (!levels || Object.keys(levels).length === 0) {
    return hasFoldableAntigravityModels(catalog.choices);
  }
  return catalog.choices.every((choice) => choice.value in levels);
}

/**
 * Cycles through every listed model inside one open ACP session to capture
 * each model's own `thought_level` options, then restores the initial model.
 * Returns `undefined` for older effort-in-name agents or sessions without a
 * model option.
 */
export const probeAntigravityModelOptions = (
  acp: Pick<AcpSessionRuntimeShape, "getConfigOptions" | "setConfigOption">,
) =>
  Effect.gen(function* () {
    const initialOptions = yield* acp.getConfigOptions;
    const modelOption = findModelConfigOption(initialOptions);
    const choices = flattenSessionConfigSelectOptions(modelOption);
    if (!modelOption || choices.length === 0) return undefined;
    if (
      antigravityThoughtLevels(initialOptions) === undefined &&
      hasFoldableAntigravityModels(choices)
    ) {
      return undefined;
    }

    const currentValue = selectConfigOptionCurrentValue(modelOption);
    const modelOptions: Array<AcpModelOptions> = [];
    const thoughtLevels: Record<string, AntigravityThoughtLevels | null> = {};
    let switched = false;

    if (currentValue) {
      modelOptions.push({ slug: currentValue, configOptions: initialOptions });
      thoughtLevels[currentValue] = antigravityThoughtLevels(initialOptions) ?? null;
    }

    for (const choice of choices) {
      if (choice.value === currentValue) continue;
      const nextOptions = yield* acp.setConfigOption(modelOption.id, choice.value).pipe(
        Effect.flatMap((response) =>
          response.configOptions && response.configOptions.length > 0
            ? Effect.succeed(response.configOptions)
            : acp.getConfigOptions,
        ),
        Effect.timeout(ANTIGRAVITY_MODEL_PROBE_STEP_TIMEOUT),
        Effect.catchCause(() => Effect.succeed(undefined)),
      );
      if (nextOptions) {
        switched = true;
        modelOptions.push({ slug: choice.value, configOptions: nextOptions });
        thoughtLevels[choice.value] = antigravityThoughtLevels(nextOptions) ?? null;
      }
    }

    if (switched && currentValue) {
      yield* acp
        .setConfigOption(modelOption.id, currentValue)
        .pipe(Effect.timeout(ANTIGRAVITY_MODEL_PROBE_STEP_TIMEOUT), Effect.ignore);
    }

    return {
      choices,
      ...(currentValue ? { currentValue } : {}),
      thoughtLevels,
      modelOptions,
    };
  });

/**
 * The agent's model id for a family slug and the selected effort; agent ids
 * (custom models) pass through.
 */
export function resolveAntigravityModelId(
  model: string | null | undefined,
  context?: {
    readonly selections: ReadonlyArray<ProviderOptionSelection> | null | undefined;
    readonly configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
  },
): string | undefined {
  const slug = model?.trim();
  if (!slug) return undefined;
  if (!context) return slug;
  const choices = modelChoices(context.configOptions);
  if (choices.some((choice) => choice.value === slug)) return slug;
  if (slug === ANTIGRAVITY_ORCHESTRATOR_SLUG) {
    const variants = parseAntigravityOrchestratorVariants(choices);
    if (variants.length > 0) {
      const requested = getProviderOptionSelectionValue(
        context.selections ?? [],
        ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION_ID,
      );
      const requestedKey =
        typeof requested === "string" ? requested.trim().toLowerCase() : undefined;
      const variant =
        variants.find(
          (candidate) =>
            candidate.planner === requestedKey || candidate.agentId.toLowerCase() === requestedKey,
        ) ?? variants[0]!;
      return variant.agentId;
    }
  }
  const family = foldAntigravityModels(choices).find((candidate) => candidate.slug === slug);
  if (!family || family.variants.length === 0) return slug;
  const requested = getProviderOptionSelectionValue(
    context.selections ?? [],
    ANTIGRAVITY_EFFORT_OPTION_ID,
  );
  const variant =
    family.variants.find((candidate) => candidate.effort === requested) ?? family.variants[0]!;
  return variant.agentId;
}

// ── Questions and approvals ──────────────────────────────────────────

/** `interaction_*` permission requests are questions: one option per answer. */
function antigravityQuestion(request: EffectAcpSchema.RequestPermissionRequest) {
  const toolCallId = request.toolCall.toolCallId;
  if (!toolCallId.startsWith("interaction_") || request.options.length === 0) return undefined;
  const question = request.toolCall.title?.trim() || "Antigravity has a question.";
  return {
    questions: [
      {
        id: toolCallId,
        header: DISPLAY_NAME,
        question,
        options: request.options.map((option) => ({
          label: option.name.trim() || option.optionId,
          description: option.name.trim() || option.optionId,
        })),
        multiSelect: false,
      },
    ],
    optionIdForAnswers: (answers: Readonly<Record<string, unknown>>) => {
      const raw = answers[toolCallId];
      const answer = (Array.isArray(raw) ? raw[0] : raw) as unknown;
      if (typeof answer !== "string") return undefined;
      const option =
        request.options.find((candidate) => candidate.optionId === answer) ??
        request.options.find(
          (candidate) => (candidate.name.trim() || candidate.optionId) === answer,
        );
      return option?.optionId;
    },
  };
}

function antigravityOptionWarning(option: EffectAcpSchema.PermissionOption): string | undefined {
  const meta = option._meta;
  if (typeof meta !== "object" || meta === null) return undefined;
  const warning = (meta as Record<string, unknown>)["agy.security.warning"];
  if (typeof warning !== "object" || warning === null) return undefined;
  const { title, message } = warning as { title?: unknown; message?: unknown };
  const text = [title, message]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .map((part) => part.trim().replace(/\.$/u, ""))
    .join(". ");
  return text.length > 0 ? `${text.slice(0, 500)}.` : undefined;
}

const STRICT_AUTO_REVIEW_SESSION_TRIGGERS = new Set([
  "force_ask_hook",
  "secure_mode",
  "cross_project_isolation",
  "effective_grant",
]);

const STRICT_AUTO_REVIEW_IMPLICIT_TRIGGERS = new Set([
  "force_ask_hook",
  "secure_mode",
  "effective_grant",
]);

function formatAntigravityModeLabel(mode: string): string {
  switch (mode.toLowerCase()) {
    case "auto":
      return "Auto mode";
    case "accept-edits":
      return "Auto-accept edits";
    case "default":
      return "Supervised mode";
    default:
      return `${mode} mode`;
  }
}

function appendSentencePeriod(text: string): string {
  return /[.!?]$/u.test(text) ? text : `${text}.`;
}

function formatAutoReviewReason(autoReview: AntigravityAutoReview): string | undefined {
  const modeLower = autoReview.mode.toLowerCase();
  const modeLabel = formatAntigravityModeLabel(autoReview.mode);
  const trigger = autoReview.trigger;
  const detail = trigger?.detail;
  const withDetail = (lead: string) =>
    detail !== undefined ? appendSentencePeriod(`${lead}: ${detail}`) : appendSentencePeriod(lead);

  if (trigger === undefined) {
    return modeLower === "default" ? undefined : `Escalated from ${modeLabel}.`;
  }

  switch (trigger.type) {
    case "force_ask_hook":
      return withDetail("Required by a force_ask hook");
    case "secure_mode":
      return withDetail("Required by Secure mode");
    case "cross_project_isolation":
      return withDetail("Targets a path outside this project");
    case "effective_grant":
      return withDetail("Matched a permission rule");
    case "default_grant":
      if (modeLower === "default" && detail === undefined) return undefined;
      return modeLower === "default"
        ? withDetail("Requires approval in Supervised mode")
        : withDetail(`Not auto-approved in ${modeLabel}`);
    case "default_fallback":
      if (modeLower === "default" && detail === undefined) return undefined;
      return modeLower === "default"
        ? withDetail("Requires approval in Supervised mode")
        : withDetail(`Escalated from ${modeLabel}`);
    default: {
      const triggerLabel = trigger.type.replace(/[_-]+/gu, " ").trim();
      return withDetail(
        triggerLabel.length > 0 ? `Escalated by ${triggerLabel}` : `Escalated from ${modeLabel}`,
      );
    }
  }
}

/**
 * Extracts approval card metadata from Antigravity's `_meta.antigravity.autoReview`
 * escalation payload (1.5.25+). Strict safety escalations demote approval to
 * default-no and refuse standing session grants.
 */
export function extractAntigravityPermissionMetadata(
  request: EffectAcpSchema.RequestPermissionRequest,
  knownToolCall?: AcpToolCallState,
  options?: AcpPermissionRequestMetadataOptions,
): AcpPermissionRequestMetadata | undefined {
  const fromRequest =
    extractAntigravityAutoReview(request._meta) ??
    extractAntigravityAutoReview(request.toolCall._meta);
  const fromToolCall = readAntigravityAutoReview(knownToolCall?.data.autoReview);
  const autoReview =
    options?.source === "update" ? (fromToolCall ?? fromRequest) : (fromRequest ?? fromToolCall);
  if (autoReview === undefined || autoReview.decision !== "escalated") return undefined;

  const reason = formatAutoReviewReason(autoReview);
  const triggerType = autoReview.trigger?.type;
  const suppressSessionApproval =
    triggerType !== undefined && STRICT_AUTO_REVIEW_SESSION_TRIGGERS.has(triggerType);
  const suppressImplicitAutoApproval =
    triggerType !== undefined && STRICT_AUTO_REVIEW_IMPLICIT_TRIGGERS.has(triggerType);
  const defaultToNo = suppressSessionApproval;

  if (
    reason === undefined &&
    !defaultToNo &&
    !suppressSessionApproval &&
    !suppressImplicitAutoApproval
  ) {
    return undefined;
  }

  return {
    ...(reason !== undefined ? { reason } : {}),
    ...(defaultToNo ? { defaultToNo: true } : {}),
    ...(suppressSessionApproval ? { suppressSessionApproval: true } : {}),
    ...(suppressImplicitAutoApproval ? { suppressImplicitAutoApproval: true } : {}),
  };
}

interface AntigravityElicitationOption {
  readonly const: string;
  readonly label: string;
  readonly description: string;
}

const QUESTION_KEY = /^q([1-9]\d*)$/u;
const QUESTION_OTHER_KEY = /^q([1-9]\d*)_other$/u;

function parseElicitationOptions(
  raw: unknown,
): ReadonlyArray<AntigravityElicitationOption> | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const seenValues = new Set<string>();
  const seenLabels = new Set<string>();
  const options: Array<AntigravityElicitationOption> = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) return undefined;
    const candidate = entry as { const?: unknown; title?: unknown; description?: unknown };
    if (typeof candidate.const !== "string" || candidate.const.length === 0) return undefined;
    const label =
      typeof candidate.title === "string" && candidate.title.trim().length > 0
        ? candidate.title.trim()
        : candidate.const;
    if (seenValues.has(candidate.const) || seenLabels.has(label)) return undefined;
    seenValues.add(candidate.const);
    seenLabels.add(label);
    const description =
      typeof candidate.description === "string" && candidate.description.trim().length > 0
        ? candidate.description.trim()
        : label;
    options.push({ const: candidate.const, label, description });
  }
  return options;
}

/**
 * Folds Antigravity 1.5's `ask_question` ACP form elicitation (paired `qN`
 * choice fields + `qN_other` free-text fields, sorted numerically from Go's
 * lexicographic map order) into Threadlines' standard question card.
 * Returns `undefined` for any other form so the generic form UI handles it.
 */
export function extractAntigravityElicitationForm(
  request: AcpElicitationFormRequest,
): AcpElicitationQuestions | undefined {
  if (request.mode !== undefined && request.mode !== null && request.mode !== "form") {
    return undefined;
  }
  const schema = request.requestedSchema;
  if (!schema || typeof schema.properties !== "object" || schema.properties === null) {
    return undefined;
  }
  if (Array.isArray(schema.required) && schema.required.length > 0) return undefined;

  const properties = schema.properties;
  const keys = Object.keys(properties);
  if (keys.length === 0) return undefined;

  const questionNumbers = new Set<number>();
  const otherNumbers = new Set<number>();
  for (const key of keys) {
    const qMatch = QUESTION_KEY.exec(key);
    if (qMatch) {
      questionNumbers.add(Number(qMatch[1]));
      continue;
    }
    const otherMatch = QUESTION_OTHER_KEY.exec(key);
    if (otherMatch) {
      otherNumbers.add(Number(otherMatch[1]));
      continue;
    }
    return undefined;
  }
  if (questionNumbers.size === 0 || questionNumbers.size !== otherNumbers.size) return undefined;
  for (const num of questionNumbers) {
    if (!otherNumbers.has(num)) return undefined;
  }

  const orderedNumbers = [...questionNumbers].toSorted((a, b) => a - b);
  const parsed: Array<{
    readonly key: string;
    readonly otherKey: string;
    readonly multiSelect: boolean;
    readonly options: ReadonlyArray<AntigravityElicitationOption>;
    readonly question: UserInputQuestion;
  }> = [];

  for (const [index, num] of orderedNumbers.entries()) {
    const key = `q${num}`;
    const otherKey = `q${num}_other`;
    const field = properties[key];
    const other = properties[otherKey];
    if (
      typeof field !== "object" ||
      field === null ||
      typeof other !== "object" ||
      other === null
    ) {
      return undefined;
    }
    const otherRecord = other as { type?: unknown; enum?: unknown; oneOf?: unknown };
    if (otherRecord.type !== "string" || otherRecord.enum != null || otherRecord.oneOf != null) {
      return undefined;
    }

    const fieldRecord = field as {
      type?: unknown;
      title?: unknown;
      oneOf?: unknown;
      items?: unknown;
    };
    const title =
      typeof fieldRecord.title === "string" && fieldRecord.title.trim().length > 0
        ? fieldRecord.title.trim()
        : undefined;
    if (!title) return undefined;

    let multiSelect = false;
    let options: ReadonlyArray<AntigravityElicitationOption> | undefined;
    if (fieldRecord.type === "string") {
      options = parseElicitationOptions(fieldRecord.oneOf);
    } else if (
      fieldRecord.type === "array" &&
      typeof fieldRecord.items === "object" &&
      fieldRecord.items !== null
    ) {
      multiSelect = true;
      options = parseElicitationOptions((fieldRecord.items as { anyOf?: unknown }).anyOf);
    }
    if (!options) return undefined;

    parsed.push({
      key,
      otherKey,
      multiSelect,
      options,
      question: {
        id: key,
        header: `Question ${index + 1}`,
        question: title,
        options: options.map((option) => ({
          label: option.label,
          description: option.description,
        })),
        multiSelect,
      },
    });
  }

  const responseForAnswers = (answers: ProviderUserInputAnswers): AcpElicitationFormResponse => {
    if (Object.keys(answers).length === 0) return { action: "cancel" };
    const content: Record<string, string | ReadonlyArray<string>> = {};
    for (const item of parsed) {
      const raw = answers[item.key];
      if (raw === undefined || raw === null) continue;
      const findOption = (value: string) =>
        item.options.find((option) => option.const === value || option.label === value);

      if (!item.multiSelect) {
        const text =
          typeof raw === "string"
            ? raw.trim()
            : Array.isArray(raw) && raw.length === 1 && typeof raw[0] === "string"
              ? raw[0].trim()
              : "";
        if (!text) continue;
        const matched = findOption(text);
        if (matched) content[item.key] = matched.const;
        else content[item.otherKey] = text;
        continue;
      }

      if (typeof raw === "string") {
        const text = raw.trim();
        if (!text) continue;
        const matched = findOption(text);
        if (matched) content[item.key] = [matched.const];
        else content[item.otherKey] = text;
        continue;
      }

      if (Array.isArray(raw)) {
        const selected: Array<string> = [];
        const custom: Array<string> = [];
        for (const entry of raw) {
          if (typeof entry !== "string") continue;
          const text = entry.trim();
          if (!text) continue;
          const matched = findOption(text);
          if (matched) {
            if (!selected.includes(matched.const)) selected.push(matched.const);
          } else {
            custom.push(text);
          }
        }
        if (selected.length > 0) content[item.key] = selected;
        if (custom.length > 0) content[item.otherKey] = custom.join("\n");
      }
    }
    return Object.keys(content).length > 0 ? { action: "accept", content } : { action: "cancel" };
  };

  return {
    questions: parsed.map((item) => item.question),
    responseForAnswers,
  };
}

// ── Plan mode: `/plan` writes a plan file into the profile ───────────

function toolCallPaths(data: Record<string, unknown>): ReadonlyArray<string> {
  const paths: string[] = [];
  // As given: a padded name is another file, never trimmed into the plan's.
  const push = (value: unknown) => {
    if (typeof value === "string" && value !== "") paths.push(value);
  };
  if (Array.isArray(data.content)) {
    for (const entry of data.content) {
      if (typeof entry === "object" && entry !== null) push((entry as { path?: unknown }).path);
    }
  }
  if (Array.isArray(data.locations)) {
    for (const entry of data.locations) {
      if (typeof entry === "object" && entry !== null) push((entry as { path?: unknown }).path);
    }
  }
  const rawInput = data.rawInput;
  if (typeof rawInput === "object" && rawInput !== null) {
    push((rawInput as { file_path?: unknown }).file_path);
    push((rawInput as { TargetFile?: unknown }).TargetFile);
  }
  return paths;
}

/** The agent's artifact store (plans, task lists): inside the profile, never the workspace. */
const brainDir = (profileDir: string) => join(profileDir, "antigravity-acp", "brain");

/** Input fields that say a call runs a command (as the core reads them). */
const COMMAND_FIELDS = ["command", "commandLine", "CommandLine", "command_line", "cmd"];

/** A session id as the CLI names its folders: nothing that walks a path. */
const PLAN_SESSION_ID = /^[\w-]{1,128}$/u;

/**
 * Whether a tool call is this session writing its own plan, and nothing
 * else: an edit whose every change is a diff of exactly
 * `brain/<sessionId>/plan.md` (where `/plan` writes it), naming no other
 * path and no command. Permission requests (`"approval"`) require the native
 * path, exactly. A completed result shown as the plan card (`"display"`) may
 * also name it on Windows by its URL pathname (`/C:/...`), and in any letter
 * case, as Windows paths are. Paths are never trimmed. `platform` picks the
 * path rules, so tests can check Windows anywhere.
 */
export function isAntigravityPlanFileEdit(
  toolCall: AcpToolCallState,
  brain: string,
  sessionId: string | undefined,
  purpose: "approval" | "display" = "approval",
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (sessionId === undefined || !PLAN_SESSION_ID.test(sessionId)) return false;
  if (toolCall.kind !== "edit" || toolCall.command !== undefined) return false;
  const { content, rawInput } = toolCall.data;
  if (
    typeof rawInput === "object" &&
    rawInput !== null &&
    COMMAND_FIELDS.some((field) => field in rawInput)
  ) {
    return false;
  }
  const pathApi = platform === "win32" ? win32 : posix;
  const planPath = pathApi.join(brain, sessionId, "plan.md");
  // On Windows the agent reports a finished edit's diff and locations as URL
  // pathnames (/C:/...). That spelling only ever identifies the plan card.
  const forDisplayOnWindows =
    purpose === "display" && toolCall.status === "completed" && platform === "win32";
  // A path with `.` or `..` steps is never the plan: through a link inside
  // the session's folder, `link/../plan.md` reads as this plan and opens
  // another file. Checked before and after decoding (`%2e%2e` is `..`).
  const hasDotStep = (path: string) =>
    path.split(/[\\/]/u).some((step) => step === "." || step === "..");
  const isPlanPath = (path: string) => {
    if (hasDotStep(path)) return false;
    const readings = forDisplayOnWindows ? windowsPathReadingsFromUrlPathname(path) : [path];
    return readings.some((native) => {
      if (!pathApi.isAbsolute(native) || hasDotStep(native)) return false;
      const normalized = pathApi.normalize(native);
      return forDisplayOnWindows
        ? normalized.toLowerCase() === planPath.toLowerCase()
        : normalized === planPath;
    });
  };
  // Every change is a diff, and every path the call names (diffs,
  // locations, its target) is the plan file.
  const diffsOnly =
    Array.isArray(content) &&
    content.length > 0 &&
    content.every(
      (entry) =>
        typeof entry === "object" &&
        entry !== null &&
        (entry as { type?: unknown }).type === "diff",
    );
  const paths = toolCallPaths(toolCall.data);
  const inputPath = (rawInput as { Path?: unknown } | null)?.Path;
  return (
    diffsOnly &&
    paths.length > 0 &&
    paths.every(isPlanPath) &&
    (inputPath === undefined || (typeof inputPath === "string" && isPlanPath(inputPath)))
  );
}

// ── Install check ────────────────────────────────────────────────────

/**
 * Proves an unpacked executable is Google's Antigravity CLI at the release's
 * version: one `agy acp` `initialize` in a throwaway profile, then the
 * process is stopped and reaped before returning (Windows cannot move a dir
 * with a running exe).
 */
export const validateAntigravityRuntime = (
  paths: { readonly executable: string },
  release: AntigravityPlatformRelease,
) =>
  Effect.tryPromise({
    try: async () => {
      const scratch = await fs.mkdtemp(join(tmpdir(), "agy-check-"));
      try {
        const profileDir = join(scratch, "profile");
        await fs.mkdir(profileDir, { mode: 0o700 });
        const env = antigravityEnvironment({
          base: process.env,
          profileDir,
          tempDir: scratch,
          platform: process.platform,
        });
        const child = spawnChild(paths.executable, [...antigravityLaunchArgs(profileDir)], {
          cwd: scratch,
          env: withUsualCommandLookup(env),
          stdio: ["pipe", "pipe", "ignore"],
          windowsHide: true,
        });
        // A process that never started (EACCES on a noexec mount) reports
        // `error` and no `exit`.
        const exited = new Promise<void>((done) => {
          child.once("exit", () => done());
          child.once("error", () => {
            if (child.pid === undefined) done();
          });
        });
        try {
          const response = await new Promise<EffectAcpSchema.InitializeResponse>((done, fail) => {
            const timer = setTimeout(
              () => fail(new Error("Antigravity did not answer in time.")),
              VALIDATE_TIMEOUT_MS,
            );
            child.once("error", (error) => {
              clearTimeout(timer);
              fail(error);
            });
            createInterface({ input: child.stdout }).on("line", (line) => {
              try {
                const message = JSON.parse(line) as { id?: unknown; result?: unknown };
                if (message.id === 1 && message.result) {
                  clearTimeout(timer);
                  done(message.result as EffectAcpSchema.InitializeResponse);
                }
              } catch {
                // Not a protocol line.
              }
            });
            child.stdin.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: {
                  protocolVersion: 1,
                  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
                  clientInfo: THREADLINES_ACP_CLIENT_INFO,
                },
              })}\n`,
            );
          });
          const problems = [
            !/antigravity/iu.test(response.agentInfo?.name ?? "") &&
              "it is not Google's Antigravity",
            response.agentInfo?.version !== release.version &&
              `it reports version ${response.agentInfo?.version ?? "unknown"}, not ${release.version}`,
            !response.agentCapabilities?.sessionCapabilities?.resume && "it cannot resume sessions",
          ].filter((problem): problem is string => typeof problem === "string");
          if (problems.length > 0) {
            throw new Error(`The downloaded Antigravity failed its check: ${problems.join("; ")}.`);
          }
        } finally {
          child.stdin.end();
          const forced = setTimeout(() => child.kill("SIGKILL"), 5_000);
          // Bounded even if SIGKILL is lost: an install must never hang here.
          let abandoned: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            exited,
            new Promise<void>((done) => {
              abandoned = setTimeout(done, 15_000);
            }),
          ]);
          clearTimeout(forced);
          clearTimeout(abandoned);
        }
      } finally {
        await fs.rm(scratch, { recursive: true, force: true }).catch(() => undefined);
      }
    },
    catch: (cause) =>
      new ProviderSetupError({
        detail: cause instanceof Error ? cause.message : String(cause),
        cause,
      }),
  });

/**
 * Whether `initialize` advertised Antigravity's `_meta.antigravity.systemPrompt.append`
 * capability (shipped in Antigravity CLI 1.5.20+).
 */
export function antigravitySupportsSystemPromptAppend(
  response: EffectAcpSchema.InitializeResponse,
): boolean {
  const meta = response.agentCapabilities?._meta;
  if (typeof meta !== "object" || meta === null) return false;
  const antigravity = (meta as Record<string, unknown>).antigravity;
  if (typeof antigravity !== "object" || antigravity === null) return false;
  const systemPrompt = (antigravity as Record<string, unknown>).systemPrompt;
  if (typeof systemPrompt !== "object" || systemPrompt === null) return false;
  return (systemPrompt as Record<string, unknown>).append === true;
}

/**
 * Whether `initialize` advertised Antigravity's `_meta.antigravity.autoReview`
 * escalation metadata capability (shipped in Antigravity CLI 1.5.25+).
 */
export function antigravitySupportsAutoReview(
  response: EffectAcpSchema.InitializeResponse,
): boolean {
  const meta = response.agentCapabilities?._meta;
  if (typeof meta !== "object" || meta === null) return false;
  const antigravity = (meta as Record<string, unknown>).antigravity;
  if (typeof antigravity !== "object" || antigravity === null) return false;
  return (antigravity as Record<string, unknown>).autoReview === true;
}

// ── Descriptor ───────────────────────────────────────────────────────

const MANUAL_ONLY: ProviderMaintenanceCapabilities = {
  provider: ANTIGRAVITY_DRIVER_KIND,
  packageName: null,
  update: null,
  install: null,
  manualUpdateCommand: null,
  advisoryMessage: null,
};

const NOT_INSTALLED_MESSAGE = "Antigravity is not installed. Install it to use it in Threadlines.";
const UPDATE_NEEDED_MESSAGE =
  "Antigravity now runs on Google's Antigravity CLI. Update it to keep using it.";

const updateNeededMessage = (installed: AntigravityInstalledRuntime) =>
  installed.kind === "legacy"
    ? UPDATE_NEEDED_MESSAGE
    : `Antigravity ${installed.version} is installed. Threadlines needs ${ANTIGRAVITY_MIN_VERSION} or newer: update it to keep using it.`;

/** Whether an installed copy can run sessions: Google's CLI at the minimum version or newer. */
const runsSessions = (installed: AntigravityInstalledRuntime) =>
  installed.kind === "cli" && meetsAntigravityMinimum(installed.version) === true;

export interface AntigravityDescriptorInput {
  readonly paths: AntigravityInstancePaths;
  /** Undefined where Google publishes no runtime for this machine. */
  readonly runtime: AntigravityRuntime | undefined;
  /** The release to install or update to; undefined where there is no runtime. */
  readonly releases: AntigravityReleaseSource | undefined;
  /** While busy (signing in or out), no agent process starts; each one holds it while it runs. */
  readonly gate?: LaunchGate;
  /** The instance's sign-in method, project and key (fixed for an instance build). */
  readonly signIn: AntigravitySignInConfig;
  /** The folder whose project skills the status lists (the server's, as for other agents). */
  readonly skillsCwd?: string;
  /** Plan limits and email for a Google sign-in; the status check shows its last reading. */
  readonly usage?: AntigravityUsageReader;
  /** Keeps the usage CLI runner aligned when the custom `binaryPath` setting changes in place. */
  readonly onBinaryPath?: (binaryPath: string) => void;
}

export function makeAntigravityDescriptor(
  input: AntigravityDescriptorInput,
): AcpProviderDescriptor<AntigravitySettings> {
  const { paths, runtime, releases, gate, signIn, usage } = input;
  const platform = process.platform;
  const listSkills = makeAntigravitySkillsLister();
  const userHomeFor = (environment: NodeJS.ProcessEnv | undefined) =>
    antigravityUserHome(platform, environment ?? process.env, homedir());
  const fingerprint = antigravityCredentialFingerprint(signIn);
  const isGoogleAccount = signIn.method === "oauth-personal";

  const runtimeAction = (
    runtime: AntigravityRuntime,
    verb: "Install" | "Update",
    offer: AntigravityPlatformRelease,
  ): ProviderMaintenanceCommandAction => ({
    command: `${verb} Antigravity ${offer.version} (Threadlines downloads and checks it)`,
    executable: "threadlines",
    args: [],
    lockKey: "antigravity-runtime",
    // Actions run one at a time (`lockKey`), so a button shown before
    // another install finished can't put an older version back. An install
    // from before the CLI is always replaced.
    run: Effect.gen(function* () {
      const installed = yield* runtime.installed;
      if (
        installed?.kind === "cli" &&
        compareSemverVersions(installed.version, offer.version) >= 0
      ) {
        return { output: `Antigravity ${installed.version} is already installed.` };
      }
      yield* runtime.install(offer);
      return { output: `Antigravity ${offer.version} is installed.` };
    }).pipe(Effect.mapError((error) => ({ message: error.message }))),
  });

  /**
   * What the next agent is, to tag the saved model list
   * (`readAntigravityCatalog`) and a refusal: the managed version, or for a
   * custom binary its path, size and change time, so replacing the file
   * lists models afresh.
   */
  let lastAgentTag: string | undefined;
  let lastCustomVersion: string | undefined;
  let sweptReviewHomes = false;
  const agentTag = (settings: AntigravitySettings) => {
    const custom = settings.binaryPath.trim();
    const read = custom
      ? Effect.promise(() =>
          fs.stat(custom).then(
            (stat) => `custom:${resolvePath(custom)}:${stat.size}:${Math.trunc(stat.mtimeMs)}`,
            () => undefined,
          ),
        )
      : runtime
        ? runtime.installed.pipe(Effect.map((installed) => installed?.version))
        : Effect.succeed(undefined);
    return read.pipe(
      Effect.tap((tag) =>
        Effect.sync(() => {
          if (tag !== undefined) {
            if (tag !== lastAgentTag) lastCustomVersion = undefined;
            lastAgentTag = tag;
          }
        }),
      ),
    );
  };

  const readCatalog = (agentVersion: string | undefined) =>
    readAntigravityCatalog(paths.profileDir, { fingerprint, isGoogleAccount, agentVersion });
  // Serializes read-modify-write updates to `threadlines-models.json` across
  // concurrent session starts and discovery probes so an earlier read cannot
  // clobber a newer invalidation or probed catalog.
  const catalogWriteLock = Semaphore.makeUnsafe(1);

  const spawnFailure = (cause: unknown) =>
    new EffectAcpErrors.AcpSpawnError({ command: "agy acp", cause });

  return {
    driverKind: ANTIGRAVITY_DRIVER_KIND,
    presentation: ANTIGRAVITY_PRESENTATION,
    settingsSchema: AntigravitySettings,
    defaultSettings: () => decodeAntigravitySettings({}),
    maintenance: MANUAL_ONLY,
    resolveMaintenance: (settings, options) =>
      Effect.gen(function* () {
        if (settings.binaryPath.trim() || !runtime || !releases) return MANUAL_ONLY;
        const installed = yield* runtime.installed;
        const offer = yield* options?.allowNetworkWait === false
          ? releases.cachedOrBuiltIn
          : releases.newest;
        if (!installed)
          return { ...MANUAL_ONLY, install: runtimeAction(runtime, "Install", offer) };
        // Never back: a newer copy stays when only an older release is offered.
        return installed.kind === "legacy" ||
          compareSemverVersions(installed.version, offer.version) < 0
          ? { ...MANUAL_ONLY, update: runtimeAction(runtime, "Update", offer) }
          : MANUAL_ONLY;
      }),
    supportsReview: (settings) =>
      Boolean(runtime) && supportsAntigravityReview(platform, settings.binaryPath, signIn),
    sideRuntime: ({ settings, cwd, readRoots, kind }) =>
      Effect.gen(function* () {
        if (
          kind !== "review" ||
          !runtime ||
          !supportsAntigravityReview(platform, settings.binaryPath, signIn)
        ) {
          return yield* spawnFailure(
            new Error("Independent reviews need managed Antigravity on a Mac with sandbox-exec."),
          );
        }
        if (gate)
          yield* holdLaunchGate(gate, () =>
            spawnFailure(new Error("Antigravity is signing in or out.")),
          );
        const leased = yield* runtime.acquire.pipe(Effect.mapError(spawnFailure));
        if (!runsSessions(leased))
          return yield* spawnFailure(new Error(updateNeededMessage(leased)));
        if (!sweptReviewHomes) {
          sweptReviewHomes = true;
          yield* sweepStaleSideRuntimeHomes.pipe(Effect.forkDetach);
        }
        const review = yield* makeAntigravityReview({
          executable: leased.executable,
          checkout: cwd,
          readRoots,
          profileDir: paths.profileDir,
          signIn,
          usage,
        }).pipe(Effect.mapError(spawnFailure));
        return {
          spawn: review.spawn,
          sessionCwd: review.spawn.cwd,
          approvals: review.approvals,
          readRoots: review.readRoots,
          verifyStarted: Effect.void,
        };
      }),
    spawn: (settings, cwd, environment, launch) =>
      Effect.gen(function* () {
        // Checked and taken in one step, and held for the process's lifetime
        // (this runs in the runtime's scope), so a sign-in can wait it out.
        if (gate) {
          yield* holdLaunchGate(gate, () =>
            spawnFailure(
              new Error("Antigravity is signing in or out. Try again when that's done."),
            ),
          );
        }
        const custom = settings.binaryPath.trim();
        let executable: string;
        if (custom) {
          if (isLegacyAntigravityServerPath(custom)) {
            return yield* spawnFailure(new Error(LEGACY_PATH_MESSAGE));
          }
          executable = custom;
        } else {
          if (!runtime) {
            return yield* spawnFailure(
              new Error(`Google publishes no Antigravity for ${platform}.`),
            );
          }
          const leased = yield* runtime.acquire.pipe(Effect.mapError(spawnFailure));
          if (!runsSessions(leased)) {
            return yield* spawnFailure(new Error(updateNeededMessage(leased)));
          }
          executable = leased.executable;
        }
        const userHome = userHomeFor(environment);
        const [, tempDir] = yield* Effect.all(
          [
            prepareAntigravityProfile(paths.profileDir, {
              userHome,
              platform,
            }),
            acquireAntigravityTempDir(paths.tempRoot).pipe(Effect.mapError(spawnFailure)),
          ],
          { concurrency: 2 },
        );
        const sessionEnv = antigravityEnvironment({
          base: environment ?? process.env,
          profileDir: paths.profileDir,
          tempDir,
          platform,
          credentials: antigravityCredentialEnvironment(signIn, environment ?? process.env),
        });
        const effectiveProfileDir =
          launch?.disableAllMcpServers === true
            ? yield* Effect.tryPromise({
                try: () =>
                  materializeAntigravityProjectOverlay({
                    profileDir: paths.profileDir,
                    cwd,
                    targetDir: join(tempDir, "gemini-home"),
                    userHome,
                    platform,
                    disableAllMcpServers: true,
                  }),
                catch: spawnFailure,
              })
            : yield* Effect.gen(function* () {
                const mcpRemotePolicy = yield* Effect.tryPromise({
                  try: () =>
                    resolveAntigravitySessionMcpRemotePolicy({
                      profileDir: paths.profileDir,
                      cwd,
                      runtimeEnv: sessionEnv,
                    }),
                  catch: spawnFailure,
                });
                const disableMcpServers = new Set<string>([
                  ...(launch?.preloadedMcpServerNames ?? []),
                  ...mcpRemotePolicy.unauthenticatedServerNames,
                ]);
                return yield* Effect.tryPromise({
                  try: () =>
                    materializeAntigravityProjectOverlay({
                      profileDir: paths.profileDir,
                      cwd,
                      targetDir: join(tempDir, "gemini-home"),
                      userHome,
                      platform,
                      ...(disableMcpServers.size > 0 ? { disableMcpServers } : {}),
                      ...(Object.keys(mcpRemotePolicy.mcpServerEnvOverrides).length > 0
                        ? { mcpServerEnvOverrides: mcpRemotePolicy.mcpServerEnvOverrides }
                        : {}),
                      ...(mcpRemotePolicy.baseMcpConfigDoc !== null
                        ? { baseMcpConfigSnapshot: mcpRemotePolicy.baseMcpConfigDoc }
                        : {}),
                      ...(mcpRemotePolicy.hasEnabledMcpRemoteServers ||
                      mcpRemotePolicy.hasEnabledStdioMcpServers
                        ? { forceMcpConfigOverlay: true }
                        : {}),
                      transformMcpServerEntry: (serverName, entry) =>
                        wrapAntigravityMcpConfigEntryWithElicitationProxy({
                          serverName,
                          entry,
                          bridge: launch?.mcpElicitationBridge,
                          runtimeEnv: sessionEnv,
                          platform,
                        }),
                    }),
                  catch: spawnFailure,
                });
              });
        sessionEnv.GEMINI_HOME = effectiveProfileDir;
        return {
          command: executable,
          args: [
            ...antigravityLaunchArgs(
              effectiveProfileDir,
              antigravityAppDataDirArg(effectiveProfileDir, paths.profileDir, platform),
            ),
          ],
          cwd,
          env: sessionEnv,
          inheritEnv: false,
          shell: false,
          onSpawned: (pid: number) => recordAntigravityAgent(tempDir, pid),
        };
      }),
    // A custom `agy` too old to run is refused before a session opens, and
    // the row says so until that file changes.
    verifyAgent: (settings, response) =>
      Effect.gen(function* () {
        const problem = antigravityAgentProblem(response);
        if (settings.binaryPath.trim()) {
          lastCustomVersion = response.agentInfo?.version?.trim() || undefined;
          const tag = yield* agentTag(settings);
          if (tag) yield* writeAntigravityAgentRefusal(paths.profileDir, { tag, problem });
        }
        if (problem) {
          return yield* Effect.fail(EffectAcpErrors.AcpRequestError.invalidParams(problem));
        }
      }),
    signInUrlFromStderr: parseAntigravitySignInUrl,
    // Key methods sign in from the environment with no browser; Google
    // accounts use the profile's saved sign-in.
    ...(signIn.method === "gemini-api-key" || signIn.method === "agent-platform"
      ? { authMethodId: signIn.method }
      : {}),
    agentModeFor: ({ runtimeMode, interactionMode, availableModeIds }) =>
      antigravityAgentMode(runtimeMode, interactionMode, availableModeIds),
    // `agy acp` 1.5.24-1.5.25 accepts `type: "http"` MCP servers in `session/new` /
    // `session/resume` / `session/load` while omitting `mcpCapabilities.http`
    // in `initialize` (google-antigravity/antigravity-cli#1604); 1.5.26+ advertises it.
    assumeHttpMcp: true,
    resolveSessionMcpServers: ({ cwd, environment, mcpElicitationBridge }) => {
      const sanitizedEnv = stripAntigravityAmbientEnv(environment ?? process.env);
      return Effect.tryPromise({
        try: () =>
          resolveAntigravityPreloadMcpServers({
            profileDir: paths.profileDir,
            cwd,
            runtimeEnv: sanitizedEnv,
          }),
        catch: () => undefined,
      }).pipe(
        Effect.map((result) =>
          result.servers.map((server) =>
            isStdioMcpServer(server)
              ? wrapStdioMcpServerWithElicitationProxy(server, {
                  bridge: mcpElicitationBridge,
                  runtimeEnv: sanitizedEnv,
                  platform,
                })
              : server,
          ),
        ),
        Effect.catch(() => Effect.succeed([])),
      );
    },
    // `agy acp` treats `session/close` as `ForceStopCascadeTree`, which injects
    // a permanent cancellation notice and kills parked swarm workers. Explicit
    // Stop and revert already send `session/cancel`.
    skipCloseSessionOnTeardown: true,
    compactsAutomatically: true,
    clientCapabilities: { elicitation: { form: {} } },
    classifyPermissionRequest: antigravityQuestion,
    classifyElicitationForm: extractAntigravityElicitationForm,
    permissionOptionWarning: antigravityOptionWarning,
    permissionRequestMetadata: extractAntigravityPermissionMetadata,
    clientSessionApprovals: true,
    onEphemeralSessionClosed: (sessionId) =>
      removeAntigravitySessionFiles(paths.profileDir, sessionId),
    deleteStoredSession: (sessionId, protectedSessionIds) =>
      removeAntigravityConversationTree(paths.profileDir, sessionId, protectedSessionIds),
    measureStoredSession: (sessionId, protectedSessionIds) =>
      measureAntigravityConversationTree(paths.profileDir, sessionId, protectedSessionIds),
    cancellationNotice: "The request was cancelled by the client.",
    // Tool text bounded, no inline images, `call_mcp_tool` shown as the MCP tool.
    normalizeSessionUpdate: normalizeAntigravitySessionUpdate,
    normalizeToolCall: normalizeAntigravityToolCall,
    // Images and audio inline, videos and PDFs embedded on 1.5.27+ (PDFs linked on older/oversized), text embedded.
    attachmentDelivery: antigravityAttachmentDelivery,
    // Each launch shows as a subagent, read from the CLI's own records.
    subagents: antigravitySubagents(paths.profileDir),
    // Work that outlives a prompt, steering, hidden failures, turn tokens.
    ...antigravityTurnBehavior<AntigravitySettings>(
      paths.profileDir,
      usage?.usageLimitFor,
      usage?.refresh,
    ),
    planMode: {
      promptPrefix: "/plan ",
      isPlanFile: (toolCall, sessionId, purpose) =>
        isAntigravityPlanFileEdit(toolCall, brainDir(paths.profileDir), sessionId, purpose),
      planMarkdown: (toolCall) => {
        const content = toolCall.data.content;
        if (!Array.isArray(content)) return undefined;
        for (const entry of content) {
          if (typeof entry !== "object" || entry === null) continue;
          const { type, path, newText } = entry as {
            type?: unknown;
            path?: unknown;
            newText?: unknown;
          };
          if (
            type === "diff" &&
            typeof path === "string" &&
            path.endsWith("plan.md") &&
            typeof newText === "string"
          ) {
            return newText;
          }
        }
        return undefined;
      },
    },
    // The session's own `/` commands and skills reach the composer.
    agentCommands: ANTIGRAVITY_AGENT_COMMANDS,
    // The CLI can't rewind its conversation: a revert starts a new one.
    rollbackByNewSession: true,
    earlySessionStart: "resume-only",
    standbyWarmUp: true,
    diffEvidence: true,
    isolateTextGeneration: true,
    onSessionConfigOptions: (settings, configOptions, context) =>
      Effect.gen(function* () {
        if (usage) yield* usage.refresh;
        const agentVersion = yield* agentTag(settings);
        yield* catalogWriteLock.withPermits(1)(
          Effect.gen(function* () {
            const previous = yield* readCatalog(agentVersion);
            const next = nextAntigravityCatalog(previous, configOptions, context);
            if (!next) return;
            const candidate: AntigravityCatalogCache = {
              ...next,
              fingerprint,
              ...(agentVersion ? { agentVersion } : {}),
              catalogVersion: ANTIGRAVITY_CATALOG_VERSION,
            };
            if (previous !== undefined && sameAntigravityCatalog(previous, candidate)) return;
            yield* writeAntigravityCatalog(paths.profileDir, candidate);
          }),
        );
      }),
    ...(usage ? { reconcileSnapshot: (_previous, next) => usage.reconcile(next) } : {}),
    notInstalledMessage: NOT_INSTALLED_MESSAGE,
    // The same test the probe makes: a custom binary only has to exist; the
    // managed runtime is found when a complete copy is on disk. Both read the
    // filesystem only.
    detect: ({ settings }) =>
      Effect.gen(function* () {
        const custom = settings.binaryPath.trim();
        if (custom) return detectionAt(existsSync(custom) ? resolvePath(custom) : undefined);
        const installed = runtime ? yield* runtime.installed : undefined;
        return detectionAt(installed?.executable);
      }),
    probe: (settings, environment) =>
      Effect.gen(function* () {
        const custom = settings.binaryPath.trim();
        input.onBinaryPath?.(custom);
        if (!custom && (!runtime || !releases)) {
          return {
            installed: false,
            version: null,
            status: "error",
            auth: { status: "unknown" },
            message: `Google does not publish Antigravity for this computer (${platform}, ${process.arch}).`,
          } satisfies AcpProviderProbeOutcome;
        }
        if (custom && isLegacyAntigravityServerPath(custom)) {
          return {
            installed: true,
            version: null,
            status: "error",
            auth: { status: "unknown" },
            message: LEGACY_PATH_MESSAGE,
            skipModelDiscovery: true,
          } satisfies AcpProviderProbeOutcome;
        }
        const managed = custom ? undefined : yield* runtime!.installed;
        if (custom ? !existsSync(custom) : managed === undefined) {
          return {
            installed: false,
            version: null,
            status: "error",
            auth: { status: "unknown" },
            message: custom ? `Antigravity was not found at ${custom}.` : NOT_INSTALLED_MESSAGE,
          } satisfies AcpProviderProbeOutcome;
        }
        const tag = yield* agentTag(settings);
        const version = custom ? (lastCustomVersion ?? null) : (managed?.version ?? null);
        const latest = custom ? {} : { latestVersion: (yield* releases!.newest).version };
        const refusal =
          custom && tag ? yield* readAntigravityAgentRefusal(paths.profileDir, tag) : undefined;
        if (refusal) {
          return {
            installed: true,
            version: null,
            status: "error",
            auth: { status: "unknown" },
            message: refusal,
            skipModelDiscovery: true,
          } satisfies AcpProviderProbeOutcome;
        }
        if (managed && !runsSessions(managed)) {
          return {
            installed: true,
            version,
            status: "error",
            auth: { status: "unknown" },
            message: updateNeededMessage(managed),
            skipModelDiscovery: true,
            ...latest,
          } satisfies AcpProviderProbeOutcome;
        }
        const usesGoogleSignIn =
          signIn.method === "oauth-personal" || signIn.method === "oauth-business";
        const google = usesGoogleSignIn
          ? yield* readAntigravityGoogleSignIn(paths.profileDir)
          : undefined;
        const signInStatus = antigravitySignInStatus({
          config: signIn,
          signedIn: google?.method === signIn.method,
          legacySignIn: google?.legacyOnly === true,
          check: yield* readAntigravitySignInCheck(paths.profileDir, fingerprint),
          adc:
            signIn.method === "agent-platform" && !signIn.key
              ? yield* resolveAntigravityAdc(environment, platform)
              : undefined,
        });
        if (signInStatus.auth.status !== "authenticated") {
          return {
            installed: true,
            version,
            ...signInStatus,
            skipModelDiscovery: true,
            ...latest,
          } satisfies AcpProviderProbeOutcome;
        }
        const catalog = yield* readCatalog(tag);
        const outcome = {
          installed: true,
          version,
          ...signInStatus,
          ...latest,
          ...(catalog && isAntigravityCatalogComplete(catalog)
            ? { models: antigravityModelsFromCatalog(catalog) }
            : { bypassCatalogCache: true }),
        } satisfies AcpProviderProbeOutcome;
        return usage ? withAntigravityUsage(outcome, yield* usage.status) : outcome;
      }),
    // What the agent would see: the profile is brought up to date first, as
    // a start would, and global skills are read through it.
    listSkills: (settings, environment) =>
      Effect.gen(function* () {
        const userHome = userHomeFor(environment);
        yield* prepareAntigravityProfile(paths.profileDir, { userHome, platform });
        const installedVersion = settings.binaryPath.trim()
          ? lastCustomVersion
          : runtime
            ? (yield* runtime.installed)?.version
            : undefined;
        return yield* listSkills({
          cwd: input.skillsCwd ?? process.cwd(),
          profileDir: paths.profileDir,
          userHome,
          includeHomeAgentsSkills: antigravitySupportsHomeAgentsSkills(installedVersion),
          expandHomeInManifests: antigravitySupportsTildeManifestPaths(installedVersion),
        });
      }),
    modelDiscoveryTimeoutMs: ANTIGRAVITY_DISCOVERY_TIMEOUT_MS,
    discoverModelOptions: (acp) =>
      Effect.gen(function* () {
        const probed = yield* probeAntigravityModelOptions(acp);
        if (usage) yield* usage.refresh;
        if (!probed) return undefined;
        const init = yield* acp.getInitializeResult;
        const agentVersion = lastAgentTag ?? init?.agentInfo?.version?.trim() ?? undefined;
        yield* catalogWriteLock.withPermits(1)(
          writeAntigravityCatalog(paths.profileDir, {
            choices: probed.choices,
            ...(probed.currentValue ? { currentValue: probed.currentValue } : {}),
            thoughtLevels: probed.thoughtLevels,
            probed: true,
            fingerprint,
            ...(agentVersion ? { agentVersion } : {}),
          }),
        );
        return probed.modelOptions;
      }),
    // Older agents name the level in the model: fold those. Newer agents are
    // probed once per catalog in `discoverModelOptions` and read from disk thereafter.
    enrichDiscoveredModels: (models) => {
      const choices = models.map((model) => ({ value: model.slug, name: model.name }));
      return Effect.succeed(
        !models.some(hasAcpModelCapabilities) && hasFoldableAntigravityModels(choices)
          ? antigravityModelsFromChoices(choices)
          : foldAntigravityOrchestratorModels(models),
      );
    },
    modelCapabilitiesVaryByModel: false,
    resolveModelId: resolveAntigravityModelId,
    threadGoals: ANTIGRAVITY_THREAD_GOALS,
    swarm: {
      readState: (readInput) => readAntigravitySwarmState(paths.profileDir, readInput),
      readMemberTranscript: (readInput) =>
        readAntigravitySwarmMemberTranscript(paths.profileDir, readInput),
    },
    // 1.5.26+ loads ACP client MCP tools lazily by default and honors
    // `_meta["antigravity/alwaysLoad"]` per tool, so compact `tool_help` /
    // `tool_call` wrapping is only needed on 1.5.24-1.5.25.
    compactDeferredMcpTools: (initializeResult) =>
      !antigravitySupportsNativeLazyMcp(initializeResult),
    resumeRequiresSameCwd: true,
    buildEagerMcpSessionMeta: (initializeResult, eagerMcpServerNames) =>
      antigravitySupportsNativeLazyMcp(initializeResult) && eagerMcpServerNames.length > 0
        ? { antigravity: { eagerMcpServers: [...eagerMcpServerNames] } }
        : undefined,
    systemPromptAppend: {
      previewPanelProvider: "antigravity",
      mcpToolPrefix: (serverName) => `mcp_${serverName}_`,
      buildSessionMeta: (initializeResult, append) =>
        antigravitySupportsSystemPromptAppend(initializeResult) && append.trim().length > 0
          ? { antigravity: { systemPrompt: { append } } }
          : undefined,
    },
  };
}
