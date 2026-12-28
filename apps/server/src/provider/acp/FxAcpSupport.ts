// @effect-diagnostics nodeBuiltinImport:off - hashes API key env vars for in-memory billing cache identity
/**
 * FxAcpSupport — the fx (`fx acp`, https://fx.sh) descriptor for the generic
 * ACP driver.
 *
 * fx authenticates outside ACP and advertises no auth methods. Its
 * config options list models for the provider selected in fx.
 *
 * fx ships Linux/macOS binaries only. On Windows every fx invocation —
 * install, probe, login, update and the ACP session itself — runs inside
 * the default WSL distro (see `@threadlines/shared/wsl`), with the workspace
 * path handed to fx as its `/mnt/<drive>` mount.
 *
 * @module provider/acp/FxAcpSupport
 */
import { createHash } from "node:crypto";

import {
  FxSettings,
  ProviderDriverKind,
  type ServerProviderAccountUsage,
  type ServerProviderAuth,
  type ServerProviderSpendControlLimit,
  type ProviderUserInputAnswers,
  type ServerProviderUsageCredits,
} from "@threadlines/contracts";
import { hideWindowsConsole } from "@threadlines/shared/childProcess";
import {
  describeWslLaunchFailure,
  toWslPath,
  WSL_SETUP_HINT,
  withWslForwardedEnv,
  wslCommand,
  wslShellCommand,
} from "@threadlines/shared/wsl";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/schema";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

import { undetectableProvider } from "../providerDetection.ts";
import {
  makeProviderMaintenanceCapabilities,
  makeUnixNativeInstaller,
  type ProviderMaintenanceCommandDefinition,
} from "../providerMaintenance.ts";
import {
  cliStartFailureFrom,
  isCommandMissingCause,
  parseGenericCliVersion,
  spawnAndCollect,
  withStartFailureReason,
  type CommandResult,
} from "../providerSnapshot.ts";
import type {
  AcpElicitationFormRequest,
  AcpElicitationQuestions,
  AcpModelOptionMapping,
  AcpProviderDescriptor,
  AcpProviderProbeOutcome,
  AcpSteerByPrompt,
} from "./AcpProviderDescriptor.ts";
import {
  flattenSessionConfigSelectOptions,
  GENERIC_ACP_MODEL_OPTION_MAPPING,
  selectConfigOptionCurrentValue,
} from "./AcpProviderModels.ts";
import { findModelConfigOption } from "./AcpRuntimeModel.ts";
import type { AcpSpawnInput } from "./AcpSessionRuntime.ts";
import { enrichFxModelsWithGatewayCatalog } from "./FxGatewayModels.ts";

const decodeFxSettings = Schema.decodeSync(FxSettings);

export const FX_DRIVER_KIND = ProviderDriverKind.make("fx");
// Generous: on Windows each probe may cold-boot the WSL VM first (~6s+).
const FX_PROBE_TIMEOUT_MS = 30_000;
const FX_USAGE_PROBE_TIMEOUT_MS = 15_000;
const FX_MODEL_DISCOVERY_TIMEOUT_MS = 45_000;
const FX_INSTALL_LINE = "curl -fsSL https://fx.sh/setup.sh | bash";
const FX_SHELL_INSTALL = makeUnixNativeInstaller({
  url: "https://fx.sh/setup.sh",
  shell: "bash",
  acceptsWget: true,
  lockKey: "fx",
});
const FX_WSL_INSTALL_COMMAND = wslShellCommand(FX_INSTALL_LINE);
const FX_WSL_INSTALL: ProviderMaintenanceCommandDefinition = {
  executable: FX_WSL_INSTALL_COMMAND.file,
  args: FX_WSL_INSTALL_COMMAND.args,
  lockKey: "fx",
  displayCommand: `wsl -- bash -lc '${FX_INSTALL_LINE}'`,
};

/** fx has no Windows build, so without WSL there is nowhere to install it. */
const FX_NEEDS_WSL =
  "Needs Windows Subsystem for Linux (WSL). Run wsl --install in an administrator terminal, restart Windows, then check again.";

const FX_PROVIDER_CONFIG_ID = "provider";
const FX_EFFORT_CONFIG_ID = "effort";
const FX_AUTO_EFFORT = "auto";

/**
 * fx names its `auto` effort "default", but it only means fx sends no
 * reasoning setting and the model's maker applies its own level, which
 * nothing in the chain reports. Say who decides instead.
 */
function relabelFxAutoEffort(
  option: EffectAcpSchema.SessionConfigOption,
): EffectAcpSchema.SessionConfigOption {
  if (option.id !== FX_EFFORT_CONFIG_ID || option.type !== "select") {
    return option;
  }
  const choices = option.options;
  if (!isFlatSelectOptions(choices)) {
    return option;
  }
  return {
    ...option,
    options: choices.map((choice) =>
      choice.value === FX_AUTO_EFFORT ? { ...choice, name: "Model default" } : choice,
    ),
  };
}

const isFlatSelectOptions = (
  choices: EffectAcpSchema.SessionConfigSelectOptions,
): choices is ReadonlyArray<EffectAcpSchema.SessionConfigSelectOption> =>
  choices.every((choice) => "value" in choice);

// Changing provider replaces the entire model catalog. Leave it to fx,
// including when an old model selection still names a provider.
export const FX_MODEL_OPTION_MAPPING: AcpModelOptionMapping = {
  capabilitiesFromConfigOptions: (configOptions) =>
    GENERIC_ACP_MODEL_OPTION_MAPPING.capabilitiesFromConfigOptions(
      configOptions
        .filter((option) => option.id !== FX_PROVIDER_CONFIG_ID)
        .map(relabelFxAutoEffort),
    ),
  configUpdatesFromSelections: (configOptions, selections) =>
    GENERIC_ACP_MODEL_OPTION_MAPPING.configUpdatesFromSelections(
      configOptions.filter((option) => option.id !== FX_PROVIDER_CONFIG_ID),
      selections,
    ),
};

export const runsFxThroughWsl = (platform: NodeJS.Platform = process.platform): boolean =>
  platform === "win32";

export function fxNotInstalledMessage(platform: NodeJS.Platform = process.platform): string {
  return runsFxThroughWsl(platform)
    ? "fx has no Windows build. Threadlines runs it through WSL; install it there (Install below, or `curl -fsSL https://fx.sh/setup.sh | bash` inside WSL)."
    : "fx CLI (`fx`) is not installed or not on PATH. Install it from https://fx.sh.";
}

/** The executable + argv to run `fx <args>` on this host. */
export function buildFxCommand(
  settings: Pick<FxSettings, "binaryPath"> | null | undefined,
  args: ReadonlyArray<string>,
  platform: NodeJS.Platform = process.platform,
): { readonly file: string; readonly args: ReadonlyArray<string> } {
  const binary = settings?.binaryPath || "fx";
  return runsFxThroughWsl(platform) ? wslCommand(binary, args) : { file: binary, args };
}

/** fx's own credential variables, which must cross into WSL to take effect. */
const FX_GATEWAY_CREDENTIAL_ENV = [
  "AI_GATEWAY_API_KEY",
  "FX_API_KEY",
  "VERCEL_OIDC_TOKEN",
] as const;
const FX_CREDENTIAL_ENV = [...FX_GATEWAY_CREDENTIAL_ENV, "GEMINI_API_KEY"] as const;

/** The environment for an fx process, forwarding its credentials through WSL on Windows. */
export function fxEnvironment(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  return runsFxThroughWsl(platform)
    ? withWslForwardedEnv(environment, FX_CREDENTIAL_ENV)
    : environment;
}

export function buildFxAcpSpawnInput(
  settings: Pick<FxSettings, "binaryPath"> | null | undefined,
  cwd: string,
  environment?: NodeJS.ProcessEnv,
): AcpSpawnInput {
  const command = buildFxCommand(settings, ["acp"]);
  return {
    command: command.file,
    args: command.args,
    cwd,
    ...(environment ? { env: fxEnvironment(environment) } : {}),
    // wsl.exe is a real executable; a cmd.exe layer would re-split the bash line.
    ...(runsFxThroughWsl() ? { shell: false } : {}),
  };
}

/** Subset of `fx status --json` the probe reads. */
const FxStatusJson = Schema.Struct({
  model: Schema.optional(Schema.NullOr(Schema.String)),
  auth: Schema.optional(Schema.NullOr(Schema.String)),
  auth_help: Schema.optional(Schema.NullOr(Schema.String)),
  team: Schema.optional(Schema.NullOr(Schema.String)),
});

/**
 * `fx status` names its credential source in fx's own terms ("fx login").
 * Say what it signs in to, and for Gateway, which Vercel team it bills.
 */
function fxNonGatewayAuthLabel(source: string): string | undefined {
  if (/chatgpt|codex/iu.test(source)) return "Codex subscription";
  if (/grok|xai/iu.test(source)) return "Grok subscription";
  if (/google|gemini/iu.test(source)) {
    return /key|env/iu.test(source) ? "Gemini API key" : "Google AI Ultra";
  }
  return undefined;
}

function fxAuthLabel(source: string, team: string | undefined): string {
  const providerLabel = fxNonGatewayAuthLabel(source);
  if (providerLabel) return providerLabel;
  if (/key|env/iu.test(source)) return "Vercel AI Gateway API key";
  if (/login/iu.test(source)) return team ? `Vercel AI Gateway · ${team}` : "Vercel AI Gateway";
  return source;
}
const decodeFxStatusJson = Schema.decodeUnknownExit(Schema.fromJsonString(FxStatusJson));

export interface FxStatusResult {
  readonly auth: ServerProviderAuth;
  readonly defaultModel: string | undefined;
  readonly message: string | undefined;
  readonly team?: string | undefined;
}

/**
 * `fx status --json` reports `auth` as `"missing"` when no credential is
 * usable, otherwise the label of the active credential source.
 */
export function parseFxStatusOutput(
  result: CommandResult,
  platform: NodeJS.Platform = process.platform,
): FxStatusResult | undefined {
  const line = result.stdout
    .split("\n")
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith("{"));
  if (!line) {
    return undefined;
  }
  const decoded = decodeFxStatusJson(line);
  if (decoded._tag !== "Success") {
    return undefined;
  }
  const status = decoded.value;
  const authSource = status.auth?.trim() ?? "";
  const defaultModel = status.model?.trim() || undefined;
  const team = status.team?.trim() || undefined;
  if (!authSource || authSource === "missing") {
    // On Windows the terminal command must run inside WSL.
    const login = /google|gemini/iu.test(status.auth_help ?? "") ? "fx login google" : "fx login";
    return {
      auth: { status: "unauthenticated" },
      defaultModel,
      message: `fx isn't signed in. Use Sign in, or run \`${
        runsFxThroughWsl(platform) ? `wsl ${login}` : login
      }\` in a terminal.`,
    };
  }
  return {
    auth: {
      status: "authenticated",
      type: authSource,
      label: fxAuthLabel(authSource, team),
    },
    defaultModel,
    message: undefined,
    ...(team ? { team } : {}),
  };
}

const FxNumberOrString = Schema.Union([Schema.Number, Schema.String]);

const FxCreditsJson = Schema.Struct({
  kind: Schema.Literal("credits"),
  error: Schema.optional(Schema.NullOr(Schema.String)),
  balance: Schema.optional(Schema.NullOr(FxNumberOrString)),
  used: Schema.optional(Schema.NullOr(FxNumberOrString)),
  plan: Schema.optional(Schema.NullOr(Schema.String)),
  token_pass: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        remaining: Schema.optional(Schema.NullOr(FxNumberOrString)),
        resets_at: Schema.optional(Schema.NullOr(FxNumberOrString)),
      }),
    ),
  ),
});
const decodeFxCreditsJson = Schema.decodeUnknownExit(Schema.fromJsonString(FxCreditsJson));

const FxUsageJson = Schema.Struct({
  kind: Schema.Literal("usage"),
  source: Schema.optional(Schema.NullOr(Schema.String)),
  period: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  fetched_at_ms: Schema.optional(Schema.NullOr(Schema.Number)),
  budget: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        limit: Schema.optional(Schema.NullOr(FxNumberOrString)),
        spent: Schema.optional(Schema.NullOr(FxNumberOrString)),
        period: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  totals: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        spend: Schema.optional(Schema.NullOr(FxNumberOrString)),
        total_tokens: Schema.optional(Schema.NullOr(Schema.Number)),
        request_count: Schema.optional(Schema.NullOr(Schema.Number)),
      }),
    ),
  ),
});
const decodeFxUsageJson = Schema.decodeUnknownExit(Schema.fromJsonString(FxUsageJson));

export interface FxCreditsReading {
  readonly balance?: number | undefined;
  readonly used?: number | undefined;
  readonly plan?: string | undefined;
  readonly tokenPassRemaining?: number | undefined;
  readonly tokenPassResetsAt?: number | undefined;
}

export interface FxUsageBudgetReading {
  readonly limit: number;
  readonly spent: number;
  readonly period?: string | undefined;
}

export interface FxUsageReading {
  readonly budget?: FxUsageBudgetReading | undefined;
  readonly monthlySpend?: number | undefined;
}

export type FxCreditsProbeOutcome =
  | { readonly ok: true; readonly reading: FxCreditsReading | undefined }
  | { readonly ok: false };

export type FxUsageProbeOutcome =
  | { readonly ok: true; readonly reading: FxUsageReading | undefined }
  | { readonly ok: false };

const FX_USD_FORMATTER = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function parseFiniteNumericValue(value: string | number | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  const parsed = typeof value === "number" ? value : Number(value.trim());
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseFxResetEpochSeconds(value: string | number | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return undefined;
    return value >= 10_000_000_000 ? Math.round(value / 1000) : Math.round(value);
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num <= 0) return undefined;
    return num >= 10_000_000_000 ? Math.round(num / 1000) : Math.round(num);
  }
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs) || parsedMs <= 0) return undefined;
  return Math.round(parsedMs / 1000);
}

export function formatFxUsd(amount: number): string {
  if (!Number.isFinite(amount)) return "$0.00";
  if (amount < 0) return `-${formatFxUsd(-amount)}`;
  if (amount > 0 && amount < 0.005) return "<$0.01";
  return FX_USD_FORMATTER.format(amount);
}

function findFirstJsonLine(stdout: string): string | undefined {
  return stdout
    .split("\n")
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith("{"));
}

/** Parses `fx credits --json` into an authoritative success or transient failure outcome. */
export function parseFxCreditsOutput(result: CommandResult): FxCreditsProbeOutcome {
  if (result.code !== 0) return { ok: false };
  const line = findFirstJsonLine(result.stdout);
  if (!line) return { ok: false };
  const decoded = decodeFxCreditsJson(line);
  if (decoded._tag !== "Success") return { ok: false };
  const payload = decoded.value;
  if (payload.error && payload.error.trim().length > 0) return { ok: false };

  const balance = parseFiniteNumericValue(payload.balance);
  const rawUsed = parseFiniteNumericValue(payload.used);
  const used = rawUsed !== undefined && rawUsed >= 0 ? rawUsed : undefined;
  const plan = payload.plan?.trim() || undefined;
  const tokenPassRemaining = parseFiniteNumericValue(payload.token_pass?.remaining);
  const tokenPassResetsAt = parseFxResetEpochSeconds(payload.token_pass?.resets_at);

  if (balance === undefined && tokenPassRemaining === undefined) {
    return { ok: true, reading: undefined };
  }
  return {
    ok: true,
    reading: {
      ...(balance !== undefined ? { balance } : {}),
      ...(used !== undefined ? { used } : {}),
      ...(plan !== undefined ? { plan } : {}),
      ...(tokenPassRemaining !== undefined ? { tokenPassRemaining } : {}),
      ...(tokenPassResetsAt !== undefined ? { tokenPassResetsAt } : {}),
    },
  };
}

/** Parses `fx usage --period month --json` for AI Gateway spend and budget caps. */
export function parseFxUsageOutput(result: CommandResult): FxUsageProbeOutcome {
  if (result.code !== 0) return { ok: false };
  const line = findFirstJsonLine(result.stdout);
  if (!line) return { ok: false };
  const decoded = decodeFxUsageJson(line);
  if (decoded._tag !== "Success") return { ok: false };
  const payload = decoded.value;
  if (payload.source !== "ai_gateway" || payload.status !== "ready") {
    return { ok: false };
  }

  const budgetLimit = parseFiniteNumericValue(payload.budget?.limit);
  const budgetSpent = parseFiniteNumericValue(payload.budget?.spent);
  const budgetPeriod = payload.budget?.period?.trim() || undefined;
  const budget: FxUsageBudgetReading | undefined =
    budgetLimit !== undefined && budgetLimit > 0 && budgetSpent !== undefined && budgetSpent >= 0
      ? {
          limit: budgetLimit,
          spent: budgetSpent,
          ...(budgetPeriod ? { period: budgetPeriod } : {}),
        }
      : undefined;

  const rawSpend = parseFiniteNumericValue(payload.totals?.spend);
  const monthlySpend = rawSpend !== undefined && rawSpend >= 0 ? rawSpend : undefined;

  if (!budget && (monthlySpend === undefined || monthlySpend <= 0)) {
    return { ok: true, reading: undefined };
  }
  return {
    ok: true,
    reading: {
      ...(budget ? { budget } : {}),
      ...(monthlySpend !== undefined && monthlySpend > 0 ? { monthlySpend } : {}),
    },
  };
}

function fxBudgetLabel(period: string | undefined): string {
  switch (period?.toLowerCase()) {
    case "daily":
    case "day":
      return "Daily budget";
    case "weekly":
    case "week":
      return "Weekly budget";
    default:
      return "Monthly";
  }
}

function wholeUsedPercent(ratioPercent: number, limited: boolean): number {
  if (limited || ratioPercent >= 100) return 100;
  return Math.min(99, Math.max(0, Math.round(ratioPercent)));
}

export interface FxCachedComponent<T> {
  readonly reading: T;
  readonly checkedAt: string;
}

/**
 * Builds Threadlines' account usage snapshot for fx AI Gateway using
 * `grok-billing` with an explicit `limitName` so older clients never reject
 * the closed wire `source` enum.
 */
export function buildFxAccountUsage(input: {
  readonly team?: string | undefined;
  readonly credits?: FxCachedComponent<FxCreditsReading> | undefined;
  readonly usage?: FxCachedComponent<FxUsageReading> | undefined;
  readonly checkedAt: string;
}): ServerProviderAccountUsage | undefined {
  const creditsEntry = input.credits;
  const usageEntry = input.usage;

  let credits: ServerProviderUsageCredits | undefined;
  if (creditsEntry) {
    const reading = creditsEntry.reading;
    const hasPositiveBalance =
      (reading.balance !== undefined && reading.balance > 0) ||
      (reading.tokenPassRemaining !== undefined && reading.tokenPassRemaining > 0);
    if (reading.balance !== undefined || reading.tokenPassRemaining !== undefined) {
      credits = {
        hasCredits: hasPositiveBalance,
        unlimited: false,
        ...(reading.balance !== undefined ? { balance: formatFxUsd(reading.balance) } : {}),
        ...(reading.used !== undefined ? { used: formatFxUsd(reading.used) } : {}),
        ...(reading.tokenPassRemaining !== undefined
          ? { tokenPassBalance: formatFxUsd(reading.tokenPassRemaining) }
          : {}),
        ...(reading.tokenPassResetsAt !== undefined
          ? { tokenPassResetsAt: reading.tokenPassResetsAt }
          : {}),
        checkedAt: creditsEntry.checkedAt,
      };
    }
  }

  let individualLimit: ServerProviderSpendControlLimit | undefined;
  let extraUsage: ServerProviderSpendControlLimit | undefined;
  let rateLimitReachedType: string | undefined;
  if (usageEntry) {
    const reading = usageEntry.reading;
    if (reading.budget) {
      const { limit, spent, period } = reading.budget;
      const reached = spent >= limit;
      const usedPercent = wholeUsedPercent((spent / limit) * 100, reached);
      const label = fxBudgetLabel(period);
      individualLimit = {
        ...(label !== "Monthly" ? { label } : {}),
        limit: formatFxUsd(limit),
        used: formatFxUsd(spent),
        remainingPercent: Math.max(0, 100 - usedPercent),
        ...(reached ? { reached: true } : {}),
        checkedAt: usageEntry.checkedAt,
      };
      if (reached) rateLimitReachedType = "budget";
      // When the active budget cap is daily or weekly, keep month-to-date spend
      // visible alongside it instead of dropping the monthly total.
      if (period !== "monthly" && reading.monthlySpend !== undefined && reading.monthlySpend > 0) {
        extraUsage = {
          label: "Monthly",
          limit: "unlimited",
          used: formatFxUsd(reading.monthlySpend),
          remainingPercent: 100,
          unlimited: true,
          checkedAt: usageEntry.checkedAt,
        };
      }
    } else if (reading.monthlySpend !== undefined && reading.monthlySpend > 0) {
      individualLimit = {
        limit: "unlimited",
        used: formatFxUsd(reading.monthlySpend),
        remainingPercent: 100,
        unlimited: true,
        checkedAt: usageEntry.checkedAt,
      };
    }
  }

  if (!credits && !individualLimit && !extraUsage) return undefined;

  const componentTimestamps = [
    ...(credits && creditsEntry ? [creditsEntry.checkedAt] : []),
    ...((individualLimit || extraUsage) && usageEntry ? [usageEntry.checkedAt] : []),
  ].sort();
  const effectiveCheckedAt = componentTimestamps.at(-1) ?? input.checkedAt;
  const limitName = input.team ? `AI Gateway · ${input.team}` : "AI Gateway";
  const planType = creditsEntry?.reading.plan;
  return {
    source: "grok-billing",
    checkedAt: effectiveCheckedAt,
    primaryLimitId: "fx-gateway",
    limits: [
      {
        limitId: "fx-gateway",
        limitName,
        ...(planType ? { planType } : {}),
        ...(rateLimitReachedType ? { rateLimitReachedType } : {}),
        ...(credits ? { credits } : {}),
        ...(individualLimit ? { individualLimit } : {}),
        ...(extraUsage ? { extraUsage } : {}),
      },
    ],
  };
}

interface FxCachedBillingEntry {
  readonly credits?: FxCachedComponent<FxCreditsReading> | undefined;
  readonly usage?: FxCachedComponent<FxUsageReading> | undefined;
}

const MAX_FX_BILLING_CACHE_ENTRIES = 32;
const fxBillingCache = new Map<string, FxCachedBillingEntry>();

export function clearFxBillingCacheForTests(): void {
  fxBillingCache.clear();
}

function isFxGatewayAuthSource(authSource: string): boolean {
  return authSource.length > 0 && fxNonGatewayAuthLabel(authSource) === undefined;
}

/**
 * Establishes a verifiable billing identity for caching fx credits/usage across
 * transient partial failures. Returns `undefined` when the credential source
 * cannot prove the same team/key is still active (for example an opaque stored
 * API key with no `team` reported by `fx status --json`), so stale billing from
 * another team is never carried forward.
 */
export function fxBillingIdentityKey(input: {
  readonly binaryPath: string;
  readonly authSource: string;
  readonly team: string | undefined;
  readonly environment: NodeJS.ProcessEnv;
}): string | undefined {
  if (!isFxGatewayAuthSource(input.authSource)) return undefined;
  const normalizedSource = input.authSource.trim();
  const upperSource = normalizedSource.toUpperCase();
  const namedEnvVars = FX_GATEWAY_CREDENTIAL_ENV.filter((name) => upperSource.includes(name));
  const isGenericEnvSource =
    namedEnvVars.length === 0 && /\benv(?:ironment)?\b/iu.test(normalizedSource);
  const activeEnvValues =
    namedEnvVars.length > 0
      ? namedEnvVars.map((name) => `${name}=${input.environment[name]?.trim() ?? ""}`)
      : isGenericEnvSource
        ? FX_GATEWAY_CREDENTIAL_ENV.map(
            (name) => `${name}=${input.environment[name]?.trim() ?? ""}`,
          )
        : [];
  const hasVerifiedEnvCredential =
    namedEnvVars.length > 0
      ? namedEnvVars.every((name) => (input.environment[name]?.trim() ?? "").length > 0)
      : isGenericEnvSource &&
        FX_GATEWAY_CREDENTIAL_ENV.some(
          (name) => (input.environment[name]?.trim() ?? "").length > 0,
        );
  if (!input.team && !hasVerifiedEnvCredential) {
    return undefined;
  }
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.binaryPath,
        normalizedSource,
        input.team ?? "",
        ...(hasVerifiedEnvCredential ? activeEnvValues : []),
      ]),
    )
    .digest("hex");
}

/**
 * Merges independently fetched `fx credits` and `fx usage` outcomes with any
 * cached entry for the same verified billing identity:
 * - A successful response updates or clears that component (including an
 *   authoritative empty result like `budget: null` with zero spend).
 * - A failed response preserves only that failed component with its original
 *   `checkedAt` timestamp so the other component stays fresh.
 */
export function mergeFxBillingReadings(input: {
  readonly identityKey: string | undefined;
  readonly creditsOutcome: FxCreditsProbeOutcome;
  readonly usageOutcome: FxUsageProbeOutcome;
  readonly checkedAt: string;
}): FxCachedBillingEntry {
  const previous = input.identityKey ? fxBillingCache.get(input.identityKey) : undefined;
  const credits: FxCachedComponent<FxCreditsReading> | undefined = input.creditsOutcome.ok
    ? input.creditsOutcome.reading
      ? { reading: input.creditsOutcome.reading, checkedAt: input.checkedAt }
      : undefined
    : previous?.credits;
  const usage: FxCachedComponent<FxUsageReading> | undefined = input.usageOutcome.ok
    ? input.usageOutcome.reading
      ? { reading: input.usageOutcome.reading, checkedAt: input.checkedAt }
      : undefined
    : previous?.usage;
  const next: FxCachedBillingEntry = {
    ...(credits ? { credits } : {}),
    ...(usage ? { usage } : {}),
  };
  if (input.identityKey) {
    if (!credits && !usage) {
      fxBillingCache.delete(input.identityKey);
    } else {
      if (
        fxBillingCache.size >= MAX_FX_BILLING_CACHE_ENTRIES &&
        !fxBillingCache.has(input.identityKey)
      ) {
        const oldestKey = fxBillingCache.keys().next().value;
        if (oldestKey !== undefined) fxBillingCache.delete(oldestKey);
      }
      fxBillingCache.set(input.identityKey, next);
    }
  }
  return next;
}

const runFxCommand = (
  settings: FxSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
  timeoutMs: number = FX_PROBE_TIMEOUT_MS,
) => {
  const command = buildFxCommand(settings, args);
  return spawnAndCollect(
    command.file,
    ChildProcess.make(
      command.file,
      [...command.args],
      // Through WSL the shell is `bash -lc` inside the distro; no cmd.exe layer.
      hideWindowsConsole({ env: fxEnvironment(environment), shell: false }),
    ),
  ).pipe(Effect.timeoutOption(timeoutMs), Effect.result);
};

/** Inside WSL a missing binary surfaces as bash's exit 127, not ENOENT. */
function isMissingInsideWsl(result: CommandResult): boolean {
  return (
    runsFxThroughWsl() &&
    (result.code === 127 || /command not found|No such file/iu.test(result.stderr))
  );
}

/** `fx --version` for the version, `fx status --json` for auth. */
export const probeFx = Effect.fn("probeFx")(function* (
  settings: FxSettings,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<
  AcpProviderProbeOutcome,
  never,
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
> {
  const notInstalled = (message: string): AcpProviderProbeOutcome => ({
    installed: false,
    version: null,
    status: "error",
    auth: { status: "unknown" },
    message,
  });
  const needsWsl = (message: string): AcpProviderProbeOutcome => ({
    ...notInstalled(message),
    installBlocker: FX_NEEDS_WSL,
  });

  const runsWsl = runsFxThroughWsl();
  const versionProbe = yield* runFxCommand(settings, ["--version"], environment);
  if (Result.isFailure(versionProbe)) {
    const error = versionProbe.failure;
    if (isCommandMissingCause(error)) {
      return runsWsl ? needsWsl(FX_NEEDS_WSL) : notInstalled(fxNotInstalledMessage());
    }
    return {
      installed: !runsWsl,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: `Failed to execute fx health check: ${error instanceof Error ? error.message : String(error)}.`,
    };
  }
  if (Option.isNone(versionProbe.success)) {
    return {
      installed: true,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: "fx is installed but timed out while running `fx --version`.",
    };
  }
  const versionResult = versionProbe.success.value;
  const wslFailure = runsWsl
    ? describeWslLaunchFailure(`${versionResult.stdout}\n${versionResult.stderr}`)
    : undefined;
  if (wslFailure) {
    return needsWsl(
      `fx runs inside WSL on Windows, and WSL isn't ready: ${wslFailure} ${WSL_SETUP_HINT}`,
    );
  }
  if (isMissingInsideWsl(versionResult)) {
    return notInstalled(fxNotInstalledMessage());
  }
  // On the host only: inside WSL a non-zero exit can be WSL's, not fx's.
  const startFailure = runsWsl ? null : cliStartFailureFrom(versionResult);
  if (startFailure) {
    return {
      installed: true,
      version: null,
      status: "error",
      runnable: false,
      auth: { status: "unknown" },
      message: withStartFailureReason("fx is installed but cannot start.", startFailure),
    };
  }
  const version = parseGenericCliVersion(versionResult.stdout);

  const statusProbe = yield* runFxCommand(settings, ["status", "--json"], environment);
  const parsedStatus =
    Result.isSuccess(statusProbe) && Option.isSome(statusProbe.success)
      ? parseFxStatusOutput(statusProbe.success.value)
      : undefined;
  if (!parsedStatus) {
    return {
      installed: true,
      version,
      status: "warning",
      auth: { status: "unknown" },
      message:
        version === null
          ? "The `fx` on PATH does not look like fx.sh (`fx status --json` did not answer). Check the binary path."
          : "Could not read `fx status --json`; authentication state is unknown.",
    };
  }

  let accountUsage: ServerProviderAccountUsage | undefined;
  const authSource = parsedStatus.auth.type ?? "";
  if (parsedStatus.auth.status === "authenticated" && isFxGatewayAuthSource(authSource)) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const usageTimeoutMs = runsWsl ? FX_PROBE_TIMEOUT_MS : FX_USAGE_PROBE_TIMEOUT_MS;
    const [creditsProbe, usageProbe] = yield* Effect.all(
      [
        runFxCommand(settings, ["credits", "--json"], environment, usageTimeoutMs),
        runFxCommand(
          settings,
          ["usage", "--period", "month", "--json"],
          environment,
          usageTimeoutMs,
        ),
      ],
      { concurrency: "unbounded" },
    );
    const creditsOutcome: FxCreditsProbeOutcome =
      Result.isSuccess(creditsProbe) && Option.isSome(creditsProbe.success)
        ? parseFxCreditsOutput(creditsProbe.success.value)
        : { ok: false };
    const usageOutcome: FxUsageProbeOutcome =
      Result.isSuccess(usageProbe) && Option.isSome(usageProbe.success)
        ? parseFxUsageOutput(usageProbe.success.value)
        : { ok: false };
    const identityKey = fxBillingIdentityKey({
      binaryPath: settings.binaryPath || "fx",
      authSource,
      team: parsedStatus.team,
      environment,
    });
    const merged = mergeFxBillingReadings({
      identityKey,
      creditsOutcome,
      usageOutcome,
      checkedAt,
    });
    accountUsage = buildFxAccountUsage({
      team: parsedStatus.team,
      credits: merged.credits,
      usage: merged.usage,
      checkedAt,
    });
  }

  return {
    installed: true,
    version,
    status: parsedStatus.auth.status === "unauthenticated" ? "error" : "ready",
    auth: parsedStatus.auth,
    ...(accountUsage ? { accountUsage } : {}),
    ...(parsedStatus.message ? { message: parsedStatus.message } : {}),
  };
});

const FX_LATEST_RELEASE_URL = "https://api.github.com/repos/vercel-labs/fx/releases/latest";
const FX_LATEST_RELEASE_TTL_MS = 60 * 60 * 1_000;
const FX_LATEST_RELEASE_TIMEOUT_MS = 5_000;

const GitHubRelease = Schema.Struct({ tag_name: Schema.String });

let fxLatestReleaseCache: { readonly expiresAt: number; readonly version: string | null } | null =
  null;

export function clearFxLatestReleaseCacheForTests(): void {
  fxLatestReleaseCache = null;
}

/**
 * fx ships through GitHub releases, not npm, so the version advisory reads
 * the latest release tag (`v0.0.10` → `0.0.10`). Cached for an hour (the
 * unauthenticated API allows 60 requests an hour); any failure means "unknown",
 * never a blocked probe.
 */
const resolveFxLatestRelease = Effect.fn("resolveFxLatestRelease")(function* () {
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  if (fxLatestReleaseCache && fxLatestReleaseCache.expiresAt > now) {
    return fxLatestReleaseCache.version;
  }
  // The limit covers reading the body too, not just the response headers.
  const version = yield* fetchFxLatestRelease().pipe(
    Effect.timeout(FX_LATEST_RELEASE_TIMEOUT_MS),
    Effect.catch(() => Effect.succeed(null)),
  );
  fxLatestReleaseCache = { expiresAt: now + FX_LATEST_RELEASE_TTL_MS, version };
  return version;
});

const fetchFxLatestRelease = Effect.fn("fetchFxLatestRelease")(function* () {
  const client = yield* HttpClient.HttpClient;
  const response = yield* client.execute(
    HttpClientRequest.get(FX_LATEST_RELEASE_URL).pipe(
      HttpClientRequest.setHeader("accept", "application/vnd.github+json"),
      HttpClientRequest.setHeader("user-agent", "threadlines"),
    ),
  );
  if (response.status < 200 || response.status >= 300) {
    return null;
  }
  const release = yield* response.json.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(GitHubRelease)),
  );
  return release.tag_name.trim().replace(/^v/u, "") || null;
});

// ── Messages mid-turn ────────────────────────────────────────────────

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

/** fx's own part of a message's `_meta`. */
function fxSteeringMeta(meta: { readonly [key: string]: unknown } | null | undefined): unknown {
  const fx = meta?.fx;
  return typeof fx === "object" && fx !== null
    ? (fx as { readonly steering?: unknown }).steering
    : undefined;
}

export const FX_STEER_BY_PROMPT: AcpSteerByPrompt = {
  meta: { fx: { steer: true } },
  supported: (initialized) => fxSteeringMeta(initialized?.agentCapabilities?._meta) === true,
  waitsForTurn: (text) => /^\/(?:compact|rename)(?:\s|$)/u.test(text.trim()),
  joinedTurn: (response) => fxSteeringMeta(response._meta) !== undefined,
  // "Steering prompt was not delivered because the turn ended first", "Steering queue is full".
  undelivered: (error) => isAcpRequestError(error) && /^Steering /u.test(error.errorMessage),
};

// ── Questions (`ask_user_question`, fx 0.0.21) ──────────────────────

/** The choice fx puts last in every question, for an answer that is none of its own. */
const FX_OTHER = "Other";

/**
 * fx's question form: one required `answer_N` per question, with its choices.
 * What each choice means is only in the form's message, as `- choice: meaning`
 * under its question. fx refuses any answer but its choices, so an answer the
 * user typed goes as "Other", with the words in a message to the running turn.
 */
export function extractFxQuestionForm(
  request: AcpElicitationFormRequest,
): AcpElicitationQuestions | undefined {
  const properties = request.requestedSchema?.properties;
  if (!properties || !request.message.startsWith("fx asks: ")) return undefined;
  const keys = Object.keys(properties);
  if (keys.length === 0) return undefined;

  const parsed: Array<{ key: string; question: string; choices: ReadonlyArray<string> }> = [];
  for (let number = 1; number <= keys.length; number += 1) {
    const field = properties[`answer_${number}`] as
      | { readonly type?: unknown; readonly title?: unknown; readonly oneOf?: unknown }
      | null
      | undefined;
    if (
      field?.type !== "string" ||
      typeof field.title !== "string" ||
      field.title.trim() === "" ||
      !Array.isArray(field.oneOf)
    ) {
      return undefined;
    }
    const choices = field.oneOf.map((choice: { readonly const?: unknown } | null) => choice?.const);
    if (!choices.every((choice) => typeof choice === "string" && choice.trim() !== "")) {
      return undefined;
    }
    if (choices.at(-1) !== FX_OTHER || new Set(choices).size !== choices.length) return undefined;
    parsed.push({ key: `answer_${number}`, question: field.title, choices: choices as string[] });
  }

  const meanings = fxChoiceMeanings(request.message, parsed);
  const answerTo = (item: (typeof parsed)[number], answers: ProviderUserInputAnswers) => {
    const raw = answers[item.key];
    const text = (Array.isArray(raw) ? raw.join(", ") : typeof raw === "string" ? raw : "").trim();
    const choice = item.choices.find((candidate) => candidate.trim() === text);
    return { text, choice };
  };
  const dismissed = (answers: ProviderUserInputAnswers) =>
    parsed.every((item) => answerTo(item, answers).text === "");

  return {
    questions: parsed.map((item, index) => ({
      id: item.key,
      header: parsed.length > 1 ? `Question ${index + 1}` : "Question",
      question: item.question.trim(),
      // The card has its own row for an answer in the user's words.
      options: item.choices.slice(0, -1).map((choice) => ({
        label: choice.trim(),
        description: meanings.get(`${item.key}\n${choice}`) ?? choice.trim(),
      })),
      multiSelect: false,
    })),
    responseForAnswers: (answers) =>
      dismissed(answers)
        ? { action: "cancel" }
        : {
            action: "accept",
            content: Object.fromEntries(
              parsed.map((item) => [item.key, answerTo(item, answers).choice ?? FX_OTHER]),
            ),
          },
    messageForAnswers: (answers) => {
      if (dismissed(answers)) return undefined;
      const lines = parsed.flatMap((item) => {
        const { text, choice } = answerTo(item, answers);
        if (choice !== undefined) return [];
        return text === ""
          ? [`I skipped your question "${item.question.trim()}".`]
          : [`My answer to "${item.question.trim()}": ${text}`];
      });
      return lines.length > 0 ? lines.join("\n") : undefined;
    },
  };
}

/** What each choice means, by `answer_N\nchoice`, from the form's message. */
function fxChoiceMeanings(
  message: string,
  questions: ReadonlyArray<{ key: string; question: string; choices: ReadonlyArray<string> }>,
): ReadonlyMap<string, string> {
  const meanings = new Map<string, string>();
  const starts: number[] = [];
  let from = 0;
  for (const { question } of questions) {
    const start = message.indexOf(question, from);
    if (start === -1) return meanings;
    starts.push(start);
    from = start + question.length;
  }
  questions.forEach(({ key, question, choices }, index) => {
    const next = starts[index + 1];
    const section = message.slice(
      starts[index]! + question.length,
      // Up to the blank line and number in front of the next question.
      next === undefined ? undefined : message.lastIndexOf("\n\n", next),
    );
    const marks = choices
      .slice(0, -1)
      .map((choice) => ({ choice, mark: `\n- ${choice}: ` }))
      .map((entry) => ({ ...entry, at: section.indexOf(entry.mark) }))
      .filter((entry) => entry.at !== -1)
      .toSorted((a, b) => a.at - b.at);
    marks.forEach(({ choice, mark, at }, position) => {
      const meaning = section.slice(at + mark.length, marks[position + 1]?.at).trim();
      if (meaning !== "") meanings.set(`${key}\n${choice}`, meaning);
    });
  });
  return meanings;
}

const fxUpdate = buildFxCommand(null, ["upgrade"]);

export const FX_ACP_DESCRIPTOR: AcpProviderDescriptor<FxSettings> = {
  driverKind: FX_DRIVER_KIND,
  // fx stopped keeping usage on disk in 0.0.14; its prompt results still say.
  usageLedger: { provider: "fx" },
  steerByPrompt: FX_STEER_BY_PROMPT,
  clientCapabilities: { elicitation: { form: {} } },
  classifyElicitationForm: extractFxQuestionForm,
  presentation: {
    displayName: "fx",
    planUpgradeUrl: "https://vercel.com/ai-gateway",
    showInteractionModeToggle: false,
  },
  settingsSchema: FxSettings,
  defaultSettings: () => decodeFxSettings({}),
  maintenance: makeProviderMaintenanceCapabilities({
    provider: FX_DRIVER_KIND,
    packageName: null,
    updateExecutable: fxUpdate.file,
    updateArgs: fxUpdate.args,
    updateLockKey: "fx",
    updateDisplayCommand: "fx upgrade",
  }),
  install: {
    darwin: FX_SHELL_INSTALL,
    linux: FX_SHELL_INSTALL,
    win32: FX_WSL_INSTALL,
  },
  // fx's installer puts it in ~/.local/bin (seen on macOS). Not through WSL:
  // the copy lives inside the distro, out of sight from here.
  installerBinaries: (env, platform) =>
    runsFxThroughWsl(platform) || !env.HOME ? [] : [`${env.HOME}/.local/bin/fx`],
  spawn: buildFxAcpSpawnInput,
  // Inside WSL the name resolves in the distro's login shell, not on the host.
  resolveBinaryOnHost: (platform) => !runsFxThroughWsl(platform),
  // fx inside WSL needs the workspace as its Linux mount path.
  resolveSessionCwd: (cwd) => (runsFxThroughWsl() ? toWslPath(cwd) : cwd),
  // WSL's default NAT network has its own loopback, so the browser tools
  // (served on the host's 127.0.0.1) are out of reach there.
  reachesHostLoopback: (platform) => !runsFxThroughWsl(platform),
  notInstalledMessage: fxNotInstalledMessage(),
  // Looking inside WSL would boot it, which a turned-off fx must not cost.
  detect: ({ settings, platform, detectBinary }) =>
    Effect.sync(() =>
      runsFxThroughWsl(platform)
        ? undetectableProvider("fx runs inside WSL on Windows. Turn it on to check.")
        : detectBinary(settings.binaryPath),
    ),
  probe: probeFx,
  resolveLatestVersion: resolveFxLatestRelease,
  modelDiscoveryTimeoutMs: FX_MODEL_DISCOVERY_TIMEOUT_MS,
  enrichDiscoveredModels: (models) => enrichFxModelsWithGatewayCatalog(models),
  modelOptions: FX_MODEL_OPTION_MAPPING,
  resolveModelId: (model, context) => {
    const id = model?.trim() || undefined;
    if (!context || !id) return id;
    const options = context.configOptions;
    const provider = selectConfigOptionCurrentValue(
      options.find((option) => option.id === FX_PROVIDER_CONFIG_ID),
    );
    // Gateway also accepts custom org/model slugs outside its catalog.
    if (!provider || (provider === "gateway" && id.includes("/"))) return id;
    const models = flattenSessionConfigSelectOptions(findModelConfigOption(options));
    return models.length > 0 && !models.some((choice) => choice.value === id) ? undefined : id;
  },
  agentCommands: { hidden: new Set(), slashSkills: false },
  // fx offers reasoning effort only on models whose catalog entry lists it.
  // Switching models takes ~10ms, so one session probes all ~150 in seconds.
  modelCapabilitiesVaryByModel: true,
  modelCapabilityProbeSessions: 1,
  // Run throwaway text generation in an empty directory so workspace rules
  // and project configs stay out of title/branch/commit prompts.
  isolateTextGeneration: true,
  earlySessionStart: "supported",
  standbyWarmUp: true,
  standbyPoolScope: runsFxThroughWsl() ? "cwd" : "process",
};
