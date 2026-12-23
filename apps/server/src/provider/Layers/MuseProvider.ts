/**
 * MuseProvider — the Muse Code provider snapshot: install, version, sign-in,
 * models with their reasoning tiers, and the plan's usage.
 *
 * The check runs `muse --version`, then a short-lived host that can do
 * nothing (`--no-session-log --disable-shell --disable-write`) for
 * `model/list`, `account/read` and `usage/read`. Signed out, Muse lists no
 * models, so the picker falls back to Threadlines' default Muse model.
 *
 * `account/read` is part of Muse's experimental protocol surface: a host that
 * refuses it leaves sign-in "unknown", and a turn's `authRequired` error
 * still says to sign in.
 *
 * @module provider/Layers/MuseProvider
 */
import {
  DEFAULT_MUSE_MODEL,
  type ModelCapabilities,
  type MuseSettings,
  ProviderDriverKind,
  type ProviderInstanceEnvironment,
  type ServerProviderAccountUsage,
  type ServerProviderAuth,
  type ServerProviderModel,
} from "@threadlines/contracts";
import { createModelCapabilities } from "@threadlines/shared/model";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

import { hideWindowsConsole } from "@threadlines/shared/childProcess";

import { planCliSpawn } from "../../cliSpawn.ts";
import {
  detectMuseBinary,
  isSupportedMuseVersion,
  supportsMuse15,
  MINIMUM_MUSE_VERSION,
  parseMuseVersion,
} from "../muse/MuseBinary.ts";
import { startMuseHost, type MuseHost, type MuseHostError } from "../muse/MuseHost.ts";
import { museBillingRefusal, museHostProfile } from "../muse/MuseLaunch.ts";
import {
  MuseAccountState,
  type MuseModelCatalogEntry,
  MuseModelList,
  MuseSubscriptionUsage,
  MuseUsageRefreshResult,
} from "../muse/MuseProtocol.ts";
import { MANAGED_GOAL_CAPABILITIES_WITH_BUDGET } from "../ManagedThreadGoals.ts";
import {
  buildServerProvider,
  cliStartFailureFrom,
  DEFAULT_TIMEOUT_MS,
  isCommandMissingCause,
  type ProviderProbeResult,
  providerModelsFromSettings,
  type ServerProviderDraft,
  spawnAndCollect,
  withStartFailureReason,
} from "../providerSnapshot.ts";

const PROVIDER = ProviderDriverKind.make("muse");

export const MUSE_PRESENTATION = {
  displayName: "Muse Code",
  // Plan mode runs on a read-only host.
  showInteractionModeToggle: true,
  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
  goalCapabilities: { pause: true, tokenBudget: false, progress: "tokens" },
} as const;

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultra: "Ultra",
};
/** Muse's own CLI default, and its tiers when a model reports none. */
const FALLBACK_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const FALLBACK_DEFAULT_EFFORT = "high";

/** The reasoning picker for one catalog row (or the fallback without one). */
export function museModelCapabilities(
  model?: Pick<
    MuseModelCatalogEntry,
    "variants" | "defaultReasoningEffort" | "reasoningEffortVariants"
  >,
): ModelCapabilities {
  const reported = Array.isArray(model?.variants) ? model.variants : undefined;
  // Meta's provider rejects `none`.
  const efforts = (reported ?? FALLBACK_EFFORTS).filter((tier) => tier in EFFORT_LABELS);
  const preferred = reported ? model?.defaultReasoningEffort : FALLBACK_DEFAULT_EFFORT;
  const current = efforts.find((tier) => tier === preferred) ?? efforts[0];
  if (!current) return createModelCapabilities({ optionDescriptors: [] });
  return createModelCapabilities({
    optionDescriptors: [
      {
        id: "reasoningEffort",
        label: "Reasoning",
        type: "select",
        currentValue: current,
        options: efforts.map((tier) => {
          const description = model?.reasoningEffortVariants?.find(
            (variant) => variant.tier === tier,
          )?.description;
          return {
            id: tier,
            label: EFFORT_LABELS[tier] ?? tier,
            ...(tier === current ? { isDefault: true as const } : {}),
            ...(description ? { description } : {}),
          };
        }),
      },
    ],
  });
}

const FALLBACK_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: DEFAULT_MUSE_MODEL,
    name: "Muse Spark 1.3",
    isCustom: false,
    isDefault: true,
    capabilities: museModelCapabilities(),
  },
];

/**
 * A model's name for the picker. Muse 1.4.9 sends the id as `displayLabel`,
 * so an id-shaped label reads as words: `muse-spark-1.3` is "Muse Spark 1.3".
 */
export function museModelName(entry: Pick<MuseModelCatalogEntry, "modelId" | "displayLabel">) {
  const label = entry.displayLabel?.trim();
  if (label && label !== entry.modelId) return label;
  return entry.modelId
    .split("-")
    .filter((word) => word.length > 0)
    .map((word) => (/^[a-z]/u.test(word) ? word[0]!.toUpperCase() + word.slice(1) : word))
    .join(" ");
}

export function museCatalogModels(
  entries: ReadonlyArray<MuseModelCatalogEntry>,
): ReadonlyArray<ServerProviderModel> {
  const seen = new Set<string>();
  return entries.flatMap((entry): ReadonlyArray<ServerProviderModel> => {
    if (seen.has(entry.modelId)) return [];
    seen.add(entry.modelId);
    return [
      {
        slug: entry.modelId,
        name: museModelName(entry),
        ...(entry.description?.trim() ? { description: entry.description.trim() } : {}),
        isCustom: false,
        ...(entry.isDefault ? { isDefault: true } : {}),
        capabilities: museModelCapabilities(entry),
      },
    ];
  });
}

function nonEmptyTrimmed(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

/** The plan's 5-hour window and weekly block as Threadlines usage limits. */
export function museAccountUsage(
  usage: typeof MuseSubscriptionUsage.Type,
  checkedAt: string,
  options?: { readonly tierName?: string | undefined },
): ServerProviderAccountUsage | undefined {
  const window = usage.window;
  const weekly = usage.weekly;
  if (!window && !weekly) return undefined;
  const checkedAtMs = Date.parse(checkedAt);
  const effectiveObservedIso =
    typeof usage.observedAtMs === "number" &&
    Number.isFinite(usage.observedAtMs) &&
    usage.observedAtMs > 0
      ? new Date(
          Number.isFinite(checkedAtMs)
            ? Math.min(usage.observedAtMs, checkedAtMs)
            : usage.observedAtMs,
        ).toISOString()
      : checkedAt;
  const planType =
    nonEmptyTrimmed(options?.tierName) ??
    nonEmptyTrimmed(usage.tierName) ??
    (usage.tier && !/^\d+$/u.test(usage.tier.trim()) ? usage.tier.trim() : undefined);
  const toWindow = (input: {
    readonly usedPercent: number;
    readonly resetsAtMs?: number | undefined;
    readonly windowDurationMins?: number | undefined;
  }) => {
    const used = Math.max(0, Math.round(input.usedPercent));
    return {
      usedPercent: used,
      remainingPercent: Math.max(0, 100 - used),
      ...(input.resetsAtMs ? { resetsAt: Math.round(input.resetsAtMs / 1000) } : {}),
      ...(input.windowDurationMins
        ? { windowDurationMins: Math.round(input.windowDurationMins) }
        : {}),
      checkedAt: effectiveObservedIso,
    };
  };
  return {
    source: "muse-subscription-usage",
    checkedAt: effectiveObservedIso,
    primaryLimitId: "muse",
    limits: [
      {
        limitId: "muse",
        limitName: "Muse Code",
        ...(planType ? { planType } : {}),
        ...(window ? { primary: toWindow(window) } : {}),
        ...(weekly ? { secondary: toWindow({ ...weekly, windowDurationMins: 7 * 24 * 60 }) } : {}),
      },
    ],
  };
}

export type MuseAuthUsageCapability = NonNullable<
  NonNullable<ServerProviderAuth["capabilities"]>["usage"]
>;

/**
 * What Settings shows for Muse's sign-in. Muse names a Meta account by its
 * email: that goes in `email`, which Settings hides until clicked as it does
 * every agent's, and the label says what kind of account (or plan tier) it is.
 */
export function museAuth(
  account: typeof MuseAccountState.Type | undefined,
  options?: {
    readonly tierName?: string | undefined;
    readonly subscriptionActive?: boolean | undefined;
    readonly accountUsage?: ServerProviderAccountUsage | undefined;
    readonly usageCapability?: MuseAuthUsageCapability | undefined;
  },
): ServerProviderAuth {
  const tierName = nonEmptyTrimmed(options?.tierName);
  // Only a subscription has usage to show.
  const subscriptionActive =
    options?.subscriptionActive ?? (options?.accountUsage ? true : undefined);
  const plan = {
    ...(subscriptionActive === undefined ? {} : { subscriptionActive }),
    ...(options?.usageCapability ? { capabilities: { usage: options.usageCapability } } : {}),
  };
  switch (account?.state) {
    case "accountLogin": {
      const name = account.label?.trim();
      return name && /^[^\s@]+@[^\s@]+$/u.test(name)
        ? {
            status: "authenticated",
            type: "metaAccount",
            label: tierName ?? "Meta account",
            email: name,
            ...plan,
          }
        : {
            status: "authenticated",
            type: "metaAccount",
            label: tierName ?? (name || "Meta account"),
            ...plan,
          };
    }
    case "apiKey":
    case "envKey":
      return { status: "authenticated", type: "apiKey", label: "API key, billed per use" };
    case "loggedOut":
      return account.credentialRequired === false
        ? { status: "authenticated", type: "metaAccount", label: "No sign-in needed" }
        : { status: "unauthenticated" };
    default:
      return { status: "unknown" };
  }
}

const snapshot = (input: {
  readonly settings: MuseSettings;
  readonly checkedAt: string;
  readonly probe: ProviderProbeResult;
  readonly models?: ReadonlyArray<ServerProviderModel>;
  readonly environment?: NodeJS.ProcessEnv;
}): ServerProviderDraft => {
  const live = input.models !== undefined && input.models.length > 0;
  return buildServerProvider({
    presentation: MUSE_PRESENTATION,
    goalCapabilities: supportsMuse15(input.probe.version)
      ? MUSE_PRESENTATION.goalCapabilities
      : MANAGED_GOAL_CAPABILITIES_WITH_BUDGET,
    enabled: input.settings.enabled,
    checkedAt: input.checkedAt,
    models: providerModelsFromSettings(
      live ? input.models! : FALLBACK_MODELS,
      PROVIDER,
      input.settings.customModels,
      museModelCapabilities(),
    ),
    modelCatalogSource: live ? "live" : "fallback",
    probe: input.probe,
    ...(!input.settings.enabled && input.environment
      ? { detection: detectMuseBinary(input.settings.binaryPath, input.environment) }
      : {}),
  });
};

export const makePendingMuseProvider = (
  settings: MuseSettings,
  environment: NodeJS.ProcessEnv = process.env,
): Effect.Effect<ServerProviderDraft> =>
  Effect.map(DateTime.now, (now) =>
    snapshot({
      settings,
      checkedAt: DateTime.formatIso(now),
      environment,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        ...(settings.enabled ? { statusReason: "provider_probe_pending" as const } : {}),
        auth: { status: "unknown" },
        message: settings.enabled
          ? "Muse Code has not been checked yet."
          : "Muse Code is turned off in Threadlines settings.",
      },
    }),
  );

export interface MuseProbeFacts {
  readonly completionModel?: string | undefined;
  /** The host reported it can enforce the shell sandbox. */
  readonly sandboxAvailable: boolean | undefined;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly tierName?: string | undefined;
  readonly subscriptionActive?: boolean | undefined;
  readonly authoritativeRefresh?: boolean | undefined;
  readonly usageObservedAtMs?: number | undefined;
}

const decodeModelList = Schema.decodeUnknownOption(MuseModelList);
const decodeAccount = Schema.decodeUnknownOption(MuseAccountState);
const decodeUsage = Schema.decodeUnknownOption(
  Schema.Struct({ usage: Schema.optional(MuseSubscriptionUsage) }),
);
const decodeUsageRefresh = Schema.decodeUnknownOption(MuseUsageRefreshResult);

export interface MuseHostUsageReadResult {
  readonly usage?: typeof MuseSubscriptionUsage.Type | undefined;
  readonly tierName?: string | undefined;
  readonly subscriptionActive?: boolean | undefined;
  readonly authoritativeRefresh?: boolean | undefined;
  readonly refreshErrorKind?: "rate_limited" | "transient" | undefined;
}

function classifyMuseUsageRefreshError(
  error: MuseHostError,
): "rate_limited" | "transient" | undefined {
  if (error.kind === "usageRefreshRateLimited" || error.code === -32080) {
    return "rate_limited";
  }
  if (error.kind === "usageRefreshFailed" || error.code === -32082) {
    return "transient";
  }
  return undefined;
}

/**
 * Fetches subscription usage from a Muse host. On experimental hosts signed in
 * with a Meta account (Muse 1.4.28+), prefers `usage/refresh` so Threadlines
 * gets live allowance data, `tierName`, and `subscriptionActive` without running
 * a model turn; gracefully falls back to `usage/read` on older hosts, rate
 * limits (`-32080`), or transient mint errors (`-32082`).
 */
export const readMuseHostSubscriptionUsage = (
  host: Pick<MuseHost, "initialize" | "request">,
  account: typeof MuseAccountState.Type | undefined,
): Effect.Effect<MuseHostUsageReadResult> =>
  Effect.gen(function* () {
    const readCached = () =>
      host.request("usage/read", {}).pipe(
        Effect.map((raw) => Option.getOrUndefined(decodeUsage(raw))?.usage),
        Effect.orElseSucceed(() => undefined),
      );

    if (host.initialize.experimentalApi && account?.state === "accountLogin") {
      const refreshed = yield* host
        .request("usage/refresh", {}, { timeout: Duration.seconds(10) })
        .pipe(Effect.result);
      if (refreshed._tag === "Success") {
        const decoded = Option.getOrUndefined(decodeUsageRefresh(refreshed.success));
        if (decoded) {
          return {
            authoritativeRefresh: true,
            ...(decoded.usage ? { usage: decoded.usage } : {}),
            ...(nonEmptyTrimmed(decoded.tierName)
              ? { tierName: nonEmptyTrimmed(decoded.tierName) }
              : {}),
            ...(decoded.subscriptionActive !== undefined
              ? { subscriptionActive: decoded.subscriptionActive }
              : {}),
          };
        }
      } else {
        const refreshErrorKind = classifyMuseUsageRefreshError(refreshed.failure);
        const cachedUsage = yield* readCached();
        return {
          ...(cachedUsage ? { usage: cachedUsage } : {}),
          ...(refreshErrorKind ? { refreshErrorKind } : {}),
        };
      }
    }

    const cachedUsage = yield* readCached();
    return cachedUsage ? { usage: cachedUsage } : {};
  });

export function museAuthUsageCapability(input: {
  readonly accountUsage: ServerProviderAccountUsage | undefined;
  readonly subscriptionActive: boolean | undefined;
  readonly refreshErrorKind: "rate_limited" | "transient" | undefined;
}): MuseAuthUsageCapability | undefined {
  if (input.accountUsage !== undefined) return undefined;
  if (input.subscriptionActive === true) {
    return {
      status: "unavailable",
      detail: "No usage recorded yet in this window.",
    };
  }
  if (input.refreshErrorKind === "rate_limited") {
    return {
      status: "unavailable",
      reason: "rate_limited",
      detail: "Muse Code is limiting usage checks. Trying again soon.",
    };
  }
  if (input.refreshErrorKind === "transient") {
    return {
      status: "unavailable",
      reason: "unreachable",
      detail: "Couldn't check Muse Code usage just now. Trying again soon.",
    };
  }
  return undefined;
}

export const checkMuseProviderStatus = (input: {
  readonly settings: MuseSettings;
  /** The resolved binary. */
  readonly binaryPath: string;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  /** The instance's own variables, for the per-use gate. */
  readonly instanceEnvironment?: ProviderInstanceEnvironment | undefined;
  /** Facts a live host reported, for the adapter. */
  readonly onFacts?: (facts: MuseProbeFacts) => Effect.Effect<void>;
}): Effect.Effect<ServerProviderDraft, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const { settings } = input;
    if (!settings.enabled) return yield* makePendingMuseProvider(settings, input.environment);
    const failed = (
      probe: Omit<ProviderProbeResult, "auth" | "status"> & { readonly message: string },
    ) =>
      DateTime.now.pipe(
        Effect.map((now) =>
          snapshot({
            settings,
            checkedAt: DateTime.formatIso(now),
            probe: { ...probe, status: "error", auth: { status: "unknown" } },
          }),
        ),
      );

    const plan = planCliSpawn(input.binaryPath, ["--version"], input.environment);
    const versionResult = yield* spawnAndCollect(
      input.binaryPath,
      ChildProcess.make(
        plan.command,
        [...plan.args],
        hideWindowsConsole({ env: input.environment, cwd: input.cwd, ...plan.options }),
      ),
    ).pipe(Effect.timeoutOption(Duration.millis(DEFAULT_TIMEOUT_MS * 3)), Effect.result);
    if (versionResult._tag === "Failure") {
      const missing = isCommandMissingCause(versionResult.failure);
      return yield* failed({
        installed: !missing,
        version: null,
        message: missing
          ? "Muse Code is not installed. Install it to use it in Threadlines."
          : `Could not run ${input.binaryPath}: ${versionResult.failure.message}`,
      });
    }
    if (Option.isNone(versionResult.success)) {
      return yield* failed({
        installed: true,
        version: null,
        message: "Muse Code did not answer `muse --version` in time.",
      });
    }
    const output = versionResult.success.value;
    const version = parseMuseVersion(`${output.stdout}\n${output.stderr}`);
    if (output.code !== 0 || !version) {
      // The exit code decides: a crash's stack trace can end in a line that
      // reads like a version (`Node.js v22.23.4`).
      const startFailure = cliStartFailureFrom(output);
      return yield* failed({
        installed: true,
        version: startFailure ? null : version,
        ...(startFailure ? { runnable: false as const } : {}),
        message: startFailure
          ? withStartFailureReason("Muse Code is installed but cannot start.", startFailure)
          : `Could not read Muse Code's version from \`${input.binaryPath} --version\`.`,
      });
    }
    if (!isSupportedMuseVersion(version)) {
      return yield* failed({
        installed: true,
        version,
        message: `Muse Code ${version} is too old. Update to ${MINIMUM_MUSE_VERSION} or newer.`,
      });
    }

    const profile = museHostProfile({
      purpose: "utility",
      runtimeMode: "approval-required",
      contributorMode: undefined,
      sandboxAvailable: undefined,
    });
    const facts = yield* Effect.scoped(
      Effect.gen(function* () {
        const host = yield* startMuseHost({
          binaryPath: input.binaryPath,
          args: profile.args,
          environment: input.environment,
          cwd: input.cwd,
          experimentalApi: true,
          startupTimeout: Duration.seconds(12),
        });
        const [models, account] = yield* Effect.all(
          [
            host.request("model/list", {}).pipe(
              Effect.map((raw) => Option.getOrUndefined(decodeModelList(raw))),
              Effect.orElseSucceed(() => undefined),
            ),
            host.initialize.experimentalApi
              ? host.request("account/read", {}).pipe(
                  Effect.map((raw) => Option.getOrUndefined(decodeAccount(raw))),
                  Effect.orElseSucceed(() => undefined),
                )
              : Effect.succeed(undefined),
          ],
          { concurrency: "unbounded" },
        );
        const usageResult = yield* readMuseHostSubscriptionUsage(host, account);
        return {
          sandboxAvailable:
            host.initialize.sandboxAvailability === undefined
              ? undefined
              : host.initialize.sandboxAvailability === "available",
          models,
          account,
          usageResult,
        };
      }),
    ).pipe(Effect.result);
    if (facts._tag === "Failure") {
      return yield* failed({ installed: true, version, message: facts.failure.detail });
    }
    // Capture checkedAt after the host probe completes so usage observed during
    // the probe is never clamped backward to the probe start time.
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const catalog = museCatalogModels(facts.success.models?.models ?? []);
    const { usageResult } = facts.success;
    const tierName = usageResult.tierName ?? nonEmptyTrimmed(usageResult.usage?.tierName);
    if (input.onFacts) {
      yield* input.onFacts({
        sandboxAvailable: facts.success.sandboxAvailable,
        models: catalog,
        completionModel:
          supportsMuse15(version) && facts.success.models?.providerId === "meta"
            ? catalog.find((row) => row.isDefault)?.slug
            : undefined,
        ...(tierName ? { tierName } : {}),
        ...(usageResult.subscriptionActive !== undefined
          ? { subscriptionActive: usageResult.subscriptionActive }
          : {}),
        ...(usageResult.authoritativeRefresh === true ? { authoritativeRefresh: true } : {}),
        ...(usageResult.usage?.observedAtMs !== undefined
          ? { usageObservedAtMs: usageResult.usage.observedAtMs }
          : {}),
      });
    }
    const accountUsage = usageResult.usage
      ? museAccountUsage(usageResult.usage, checkedAt, { tierName })
      : undefined;
    const usageCapability = museAuthUsageCapability({
      accountUsage,
      subscriptionActive: usageResult.subscriptionActive,
      refreshErrorKind: usageResult.refreshErrorKind,
    });
    const auth = museAuth(facts.success.account, {
      ...(tierName ? { tierName } : {}),
      subscriptionActive: usageResult.subscriptionActive,
      accountUsage,
      ...(usageCapability ? { usageCapability } : {}),
    });
    // The same gate chats use: a sign-in it cannot read stops Muse too.
    const refusal = museBillingRefusal({
      allowApiKeyBilling: settings.allowApiKeyBilling,
      accountState: facts.success.account?.state,
      instanceEnvironment: input.instanceEnvironment,
    });
    return snapshot({
      settings,
      checkedAt,
      models: catalog,
      probe: {
        installed: true,
        version,
        // A refused credential is a problem to fix: Muse won't run on it.
        status: refusal
          ? "error"
          : auth.status === "unauthenticated"
            ? "warning"
            : catalog.length > 0 || auth.status === "authenticated"
              ? "ready"
              : "warning",
        auth,
        ...(accountUsage ? { accountUsage } : {}),
        message:
          refusal === "apiKey"
            ? 'API key billing is off: turn on "Allow API key billing" on the Account tab, or sign in with your Meta account to use your plan.'
            : refusal === "unknown"
              ? "Threadlines couldn't tell how Muse Code is signed in, so it won't start Muse: an API key would bill per use. Sign in again, or turn on \"Allow API key billing\" on the Account tab."
              : auth.status === "unauthenticated"
                ? "Muse Code is not signed in. Sign in with your Meta account."
                : auth.type === "apiKey"
                  ? "Muse Code runs on an API key, billed per use."
                  : catalog.length === 0
                    ? "Muse Code listed no models yet. If chats fail, sign in again."
                    : `${catalog.length} model${catalog.length === 1 ? "" : "s"} available.`,
      },
    });
  });
