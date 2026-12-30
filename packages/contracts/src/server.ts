import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ExecutionEnvironmentDescriptor } from "./environment.ts";
import {
  ACP_REGISTRY_DRIVER_KIND,
  AcpRegistryRecipeDigest,
  ServerProviderCommunity,
} from "./acpRegistry.ts";
import { ServerAuthDescriptor } from "./auth.ts";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  KeybindingCommand,
  KeybindingValue,
  KeybindingWhen,
  ResolvedKeybindingsConfig,
  ResolvedKeybindingsConfigLenient,
} from "./keybindings.ts";
import { EditorId } from "./editor.ts";
import { ModelCapabilities, ModelUpgradeInfo } from "./model.ts";
import { RuntimeMode } from "./orchestration.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { ServerSettings } from "./settings.ts";

const KeybindingsMalformedConfigIssue = Schema.Struct({
  kind: Schema.Literal("keybindings.malformed-config"),
  message: TrimmedNonEmptyString,
});

const KeybindingsInvalidEntryIssue = Schema.Struct({
  kind: Schema.Literal("keybindings.invalid-entry"),
  message: TrimmedNonEmptyString,
  index: Schema.Number,
});

export const ServerConfigIssue = Schema.Union([
  KeybindingsMalformedConfigIssue,
  KeybindingsInvalidEntryIssue,
]);
export type ServerConfigIssue = typeof ServerConfigIssue.Type;

const ServerConfigIssues = Schema.Array(ServerConfigIssue);

export const ServerProviderState = Schema.Literals(["ready", "warning", "error", "disabled"]);
export type ServerProviderState = typeof ServerProviderState.Type;

export const ServerProviderStatusReason = Schema.Literals([
  "provider_probe_pending",
  "provider_probe_timeout",
]);
export type ServerProviderStatusReason = typeof ServerProviderStatusReason.Type;

export const ServerProviderAuthStatus = Schema.Literals([
  "authenticated",
  "unauthenticated",
  "unknown",
]);
export type ServerProviderAuthStatus = typeof ServerProviderAuthStatus.Type;

/**
 * Health of one capability backed by a provider credential. `configured`
 * means a credential was discovered locally but has not completed a live
 * provider request yet; it must not be presented as authoritative proof that
 * the credential is still accepted.
 */
export const ServerProviderAuthCapabilityStatus = Schema.Literals([
  "verified",
  "configured",
  "unavailable",
  "unknown",
]);
export type ServerProviderAuthCapabilityStatus = typeof ServerProviderAuthCapabilityStatus.Type;

/**
 * Why a capability is `unavailable`, when the server knows. `signed_out` is
 * only reported once the credential behind the capability is confirmed
 * missing; the other reasons are temporary and clear on a later check.
 */
export const ServerProviderAuthCapabilityReason = Schema.Literals([
  "signed_out",
  "rate_limited",
  "unreachable",
]);
export type ServerProviderAuthCapabilityReason = typeof ServerProviderAuthCapabilityReason.Type;

export const ServerProviderAuthCapability = Schema.Struct({
  status: ServerProviderAuthCapabilityStatus,
  reason: Schema.optional(ServerProviderAuthCapabilityReason),
  detail: Schema.optional(TrimmedNonEmptyString),
});
export type ServerProviderAuthCapability = typeof ServerProviderAuthCapability.Type;

export const ServerProviderAuthCapabilities = Schema.Struct({
  chat: Schema.optional(ServerProviderAuthCapability),
  usage: Schema.optional(ServerProviderAuthCapability),
});
export type ServerProviderAuthCapabilities = typeof ServerProviderAuthCapabilities.Type;

/**
 * When a saved sign-in stops working, however often it renews: somewhere
 * between `earliest` and `latest`. Only set for a sign-in that chat uses.
 */
export const ServerProviderSignInEnds = Schema.Struct({
  earliest: IsoDateTime,
  latest: IsoDateTime,
});
export type ServerProviderSignInEnds = typeof ServerProviderSignInEnds.Type;

/**
 * A workspace the signed-in account can work in (a ChatGPT workspace for
 * Codex): its own, or a team's. `current` is the one in use.
 */
export const ServerProviderWorkspace = Schema.Struct({
  /** A saved ChatGPT login. Two logins can share the same workspace id. */
  sessionId: Schema.optional(TrimmedNonEmptyString),
  loginLabel: Schema.optional(TrimmedNonEmptyString),
  id: TrimmedNonEmptyString,
  name: Schema.optional(TrimmedNonEmptyString),
  /** "personal" or "workspace" for Codex; any other word reads as a workspace. */
  kind: Schema.optional(TrimmedNonEmptyString),
  current: Schema.Boolean,
});
export type ServerProviderWorkspace = typeof ServerProviderWorkspace.Type;

/**
 * The service an agent sends its requests to when that is not its maker's own:
 * a gateway the user set up in the agent's configuration (Codex's
 * `model_provider`). It says where chats run, not who is signed in: a sign-in
 * can sit beside it unused, so the account fields stay as they are.
 */
export const ServerProviderModelProvider = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
});
export type ServerProviderModelProvider = typeof ServerProviderModelProvider.Type;

/**
 * Something the provider's own service asks the signed-in person to do about
 * their account's security, in its words (Codex's `account/securitySetup/read`).
 * `action.url` is always an https page on the provider's own site: the server
 * drops any other before it gets here.
 */
export const ServerProviderSecurityNotice = Schema.Struct({
  title: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
  action: Schema.optional(
    Schema.Struct({
      label: TrimmedNonEmptyString,
      url: TrimmedNonEmptyString,
    }),
  ),
});
export type ServerProviderSecurityNotice = typeof ServerProviderSecurityNotice.Type;

export const ServerProviderAuth = Schema.Struct({
  status: ServerProviderAuthStatus,
  type: Schema.optional(TrimmedNonEmptyString),
  label: Schema.optional(TrimmedNonEmptyString),
  email: Schema.optional(TrimmedNonEmptyString),
  usageEmail: Schema.optional(TrimmedNonEmptyString),
  /**
   * An opaque name for the signed-in account, for a provider that can't
   * always say its email (Antigravity). Two snapshots with different ones
   * belong to different accounts, so one's usage never carries over to the
   * other. Never shown.
   */
  accountId: Schema.optional(TrimmedNonEmptyString),
  /**
   * Whether the account pays for a plan, for a provider that says so (Muse).
   * Without one, every request is billed. Unset when it isn't known.
   */
  subscriptionActive: Schema.optional(Schema.Boolean),
  capabilities: Schema.optional(ServerProviderAuthCapabilities),
  signInEnds: Schema.optional(ServerProviderSignInEnds),
  supportsChatgptAccountSwitching: Schema.optional(Schema.Boolean),
  /** The workspaces this sign-in can switch between (the `switch-workspace` sign-in flow). */
  workspaces: Schema.optional(Schema.Array(ServerProviderWorkspace)),
  /** Set only when chats run somewhere other than the provider's own service. */
  modelProvider: Schema.optional(ServerProviderModelProvider),
  /** True when the provider's model-provider check did not complete, so direct routing is unverified. */
  modelProviderUnknown: Schema.optional(Schema.Boolean),
  securityNotice: Schema.optional(ServerProviderSecurityNotice),
});
export type ServerProviderAuth = typeof ServerProviderAuth.Type;

export const ServerProviderUsageWindow = Schema.Struct({
  usedPercent: NonNegativeInt,
  remainingPercent: NonNegativeInt,
  resetsAt: Schema.optional(NonNegativeInt),
  windowDurationMins: Schema.optional(NonNegativeInt),
  /**
   * When this window was last read from the provider. Set by providers that
   * keep a reading across failed checks, so a client can say how old it is.
   */
  checkedAt: Schema.optional(IsoDateTime),
});
export type ServerProviderUsageWindow = typeof ServerProviderUsageWindow.Type;

/**
 * A usage window that only constrains a subset of the account's usage (for
 * example a single model's weekly cap). Scoped windows never block usage
 * outside their scope, so they render as extra informational rows rather
 * than gating the provider.
 */
export const ServerProviderScopedUsageWindow = Schema.Struct({
  scopeLabel: TrimmedNonEmptyString,
  usedPercent: NonNegativeInt,
  remainingPercent: NonNegativeInt,
  resetsAt: Schema.optional(NonNegativeInt),
  windowDurationMins: Schema.optional(NonNegativeInt),
  // Provider-reported severity (e.g. "normal" | "warning"); anything other
  // than "normal" should surface ambient warning affordances.
  severity: Schema.optional(TrimmedNonEmptyString),
  /**
   * The models this window holds, for a limit that covers a family of models
   * (Antigravity's "Claude & GPT" pool): a model whose name has one of these
   * as whole words. Absent: a model whose name has `scopeLabel` (Claude's
   * per-model limits).
   */
  scopeModels: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  /**
   * Models left out even when `scopeModels` holds them, by the same rule:
   * those with a window of their own (Antigravity's Gemini 4 Argon beside
   * the default Gemini pool).
   */
  scopeExcludes: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  /** When this window was last read from the provider; see `ServerProviderUsageWindow`. */
  checkedAt: Schema.optional(IsoDateTime),
});
export type ServerProviderScopedUsageWindow = typeof ServerProviderScopedUsageWindow.Type;

export const ServerProviderUsageCredits = Schema.Struct({
  hasCredits: Schema.Boolean,
  unlimited: Schema.Boolean,
  balance: Schema.optional(TrimmedNonEmptyString),
  /** Amount already used from the credit balance (for example fx AI Gateway credits). */
  used: Schema.optional(TrimmedNonEmptyString),
  /** Separate promotional or recurring token-pass credit balance (for example Vercel Token Pass). */
  tokenPassBalance: Schema.optional(TrimmedNonEmptyString),
  /** Unix epoch seconds when the token pass resets. */
  tokenPassResetsAt: Schema.optional(NonNegativeInt),
  /** When this credits reading was last observed. */
  checkedAt: Schema.optional(IsoDateTime),
});
export type ServerProviderUsageCredits = typeof ServerProviderUsageCredits.Type;

export const ServerProviderSpendControlLimit = Schema.Struct({
  /** Display label for this budget/cap (defaults to "Monthly" when omitted). */
  label: Schema.optional(TrimmedNonEmptyString),
  limit: TrimmedNonEmptyString,
  used: TrimmedNonEmptyString,
  remainingPercent: NonNegativeInt,
  resetsAt: Schema.optional(NonNegativeInt),
  /**
   * True when the provider reports an uncapped budget (for example Codex
   * `limit: "unlimited"` or Claude extra usage with a null monthly limit).
   * Clients ignore `remainingPercent` for display and warnings.
   */
  unlimited: Schema.optional(Schema.Boolean),
  /**
   * Explicit backend-reported exhaustion (a rejected overage event or
   * `spendControlReached`), kept separate from `remainingPercent` so recovery
   * restores the last measured share instead of staying stuck at zero.
   */
  reached: Schema.optional(Schema.Boolean),
  /** When this spend-control reading was last observed. */
  checkedAt: Schema.optional(IsoDateTime),
});
export type ServerProviderSpendControlLimit = typeof ServerProviderSpendControlLimit.Type;

export const ServerProviderUsageLimit = Schema.Struct({
  /** Where the provider lets the user manage this limit. */
  url: Schema.optional(TrimmedNonEmptyString),
  limitId: Schema.optional(TrimmedNonEmptyString),
  limitName: Schema.optional(TrimmedNonEmptyString),
  planType: Schema.optional(TrimmedNonEmptyString),
  rateLimitReachedType: Schema.optional(TrimmedNonEmptyString),
  /** When Codex reported this refusal, independent of sparse updates to other fields. */
  rateLimitReachedCheckedAt: Schema.optional(IsoDateTime),
  credits: Schema.optional(ServerProviderUsageCredits),
  individualLimit: Schema.optional(ServerProviderSpendControlLimit),
  /**
   * Overflow spend budget that covers sends after plan windows run out
   * (Claude extra usage). Separate from `individualLimit` so it never blocks
   * plan windows or overrides the headline window meter.
   */
  extraUsage: Schema.optional(ServerProviderSpendControlLimit),
  /**
   * When a reply last said extra usage pays past the plan's limits (Claude). It counts even when
   * `extraUsage` is missing or shows an older, spent balance. Cleared once a request is refused.
   */
  extraUsageAllowedAt: Schema.optional(IsoDateTime),
  /**
   * Backend-reported spend-control exhaustion on the limit itself (Codex
   * `spendControlReached`), carried even when no `individualLimit` snapshot is
   * present.
   */
  spendControlReached: Schema.optional(Schema.Boolean),
  /**
   * When `spendControlReached` was last explicitly reported (`true` or
   * `false`), so sparse updates to unrelated windows never overwrite or
   * refresh it.
   */
  spendControlCheckedAt: Schema.optional(IsoDateTime),
  primary: Schema.optional(ServerProviderUsageWindow),
  secondary: Schema.optional(ServerProviderUsageWindow),
  scoped: Schema.optional(Schema.Array(ServerProviderScopedUsageWindow)),
});
export type ServerProviderUsageLimit = typeof ServerProviderUsageLimit.Type;

export const ServerProviderRateLimitResetCreditStatus = Schema.Literals([
  "available",
  "redeeming",
  "redeemed",
  "unknown",
]);
export type ServerProviderRateLimitResetCreditStatus =
  typeof ServerProviderRateLimitResetCreditStatus.Type;

export const ServerProviderRateLimitResetType = Schema.Literals(["codexRateLimits", "unknown"]);
export type ServerProviderRateLimitResetType = typeof ServerProviderRateLimitResetType.Type;

export const ServerProviderRateLimitResetCredit = Schema.Struct({
  id: TrimmedNonEmptyString,
  resetType: ServerProviderRateLimitResetType,
  status: ServerProviderRateLimitResetCreditStatus,
  /** When the credit was granted (absent for providers such as Antigravity that report none). */
  grantedAt: Schema.optional(NonNegativeInt),
  expiresAt: Schema.optional(NonNegativeInt),
  title: Schema.optional(TrimmedNonEmptyString),
  description: Schema.optional(TrimmedNonEmptyString),
  /** Units left on one banked reset entry; defaults to 1 when omitted. */
  remainingCount: Schema.optional(NonNegativeInt),
  /** Models this reset covers (same matching rules as `ServerProviderScopedUsageWindow`). */
  scopeModels: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  /** Models excluded even when `scopeModels` matches them. */
  scopeExcludes: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type ServerProviderRateLimitResetCredit = typeof ServerProviderRateLimitResetCredit.Type;

export const ServerProviderRateLimitResetCredits = Schema.Struct({
  availableCount: NonNegativeInt,
  /**
   * An opaque name for the account that holds these resets, sent back when one
   * is used. Codex sets it here and leaves `ServerProviderAuth.accountId` unset:
   * account switching reads that one, and Codex can't always name the account.
   */
  accountId: Schema.optional(TrimmedNonEmptyString),
  credits: Schema.optional(Schema.Array(ServerProviderRateLimitResetCredit)),
});
export type ServerProviderRateLimitResetCredits = typeof ServerProviderRateLimitResetCredits.Type;

export const ServerProviderAccountTokenUsageDailyBucket = Schema.Struct({
  startDate: TrimmedNonEmptyString,
  tokens: NonNegativeInt,
});
export type ServerProviderAccountTokenUsageDailyBucket =
  typeof ServerProviderAccountTokenUsageDailyBucket.Type;

export const ServerProviderAccountTokenUsageSummary = Schema.Struct({
  currentStreakDays: Schema.optional(NonNegativeInt),
  lifetimeTokens: Schema.optional(NonNegativeInt),
  longestRunningTurnSec: Schema.optional(NonNegativeInt),
  longestStreakDays: Schema.optional(NonNegativeInt),
  peakDailyTokens: Schema.optional(NonNegativeInt),
});
export type ServerProviderAccountTokenUsageSummary =
  typeof ServerProviderAccountTokenUsageSummary.Type;

export const ServerProviderAccountTokenUsageScope = Schema.Literals(["account", "local"]);
export type ServerProviderAccountTokenUsageScope = typeof ServerProviderAccountTokenUsageScope.Type;

export const ServerProviderAccountTokenUsage = Schema.Struct({
  checkedAt: IsoDateTime,
  /** Whether the history represents an account or activity observed locally. */
  scope: Schema.optional(ServerProviderAccountTokenUsageScope),
  /** First calendar day for which zero activity is also authoritative. */
  coverageStartDate: Schema.optional(TrimmedNonEmptyString),
  /** Last calendar day for which zero activity is also authoritative. */
  coverageEndDate: Schema.optional(TrimmedNonEmptyString),
  /** True when the retained buckets cover the provider's complete lifetime. */
  completeLifetimeHistory: Schema.optional(Schema.Boolean),
  dailyBuckets: Schema.Array(ServerProviderAccountTokenUsageDailyBucket),
  summary: ServerProviderAccountTokenUsageSummary,
});
export type ServerProviderAccountTokenUsage = typeof ServerProviderAccountTokenUsage.Type;

export const ServerProviderAccountUsage = Schema.Struct({
  /**
   * Which kind of reading it is. Closed on the wire: a client from before a
   * new value rejects it, and with it the whole server config. Add no value;
   * a new provider reports under one whose handling suits it and names its
   * reading in its limit's `limitName` (Antigravity: `grok-billing`, which
   * clients handle by its label alone). Tell providers apart by `driver`.
   */
  source: Schema.Literals([
    "codex-rate-limits",
    "claude-oauth-usage",
    "muse-subscription-usage",
    "grok-billing",
  ]),
  checkedAt: IsoDateTime,
  primaryLimitId: Schema.optional(TrimmedNonEmptyString),
  /** A partial reading cannot establish all the limits needed for automatic account selection. */
  pendingPlanRead: Schema.optionalKey(Schema.Literal(true)),
  /** A separate Claude usage session confirmed the same owner as the chat. */
  matchesChatAccount: Schema.optionalKey(Schema.Literal(true)),
  /**
   * Codex: whether the account may use its plan's included usage right now,
   * as the backend said on the last full read. Absent when it didn't say;
   * then percentages and reset times are only a guess.
   */
  ordinaryUsageAllowed: Schema.optional(Schema.Boolean),
  rateLimitResetCredits: Schema.optional(ServerProviderRateLimitResetCredits),
  limits: Schema.Array(ServerProviderUsageLimit),
  tokenUsage: Schema.optional(ServerProviderAccountTokenUsage),
});
export type ServerProviderAccountUsage = typeof ServerProviderAccountUsage.Type;

export const ServerProviderModel = Schema.Struct({
  slug: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
  shortName: Schema.optional(TrimmedNonEmptyString),
  subProvider: Schema.optional(TrimmedNonEmptyString),
  isCustom: Schema.Boolean,
  isDefault: Schema.optional(Schema.Boolean),
  isHidden: Schema.optional(Schema.Boolean),
  /**
   * Other names the provider itself gives this model right now, such as
   * Claude Code's `opus` for its current Opus. A pick written with one
   * resolves to this row.
   */
  aliases: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  /**
   * A model the provider listed once and no longer does. It is not offered
   * for new picks (it is `isHidden` too), but a thread or a setting already
   * on it keeps it, options included.
   */
  keptForExistingPicks: Schema.optional(Schema.Boolean),
  /** Listed for manual use because the CLI supports it, without a matching row from the account. */
  fallbackOnly: Schema.optionalKey(Schema.Literal(true)),
  /** Compact catalog metadata line, e.g. "500K ctx · $2.00/M in · $6.00/M out". */
  metaLabel: Schema.optional(TrimmedNonEmptyString),
  /** Promotional pricing chip from the provider's catalog, e.g. "Free". */
  promoLabel: Schema.optional(TrimmedNonEmptyString),
  /** The provider charges for each use of this model, or may, whatever the account's plan. */
  billedPerUse: Schema.optionalKey(Schema.Literal(true)),
  availabilityMessage: Schema.optional(TrimmedNonEmptyString),
  upgrade: Schema.optional(TrimmedNonEmptyString),
  upgradeInfo: Schema.optional(ModelUpgradeInfo),
  capabilities: Schema.NullOr(ModelCapabilities),
  // Restricts the provider-level runtime modes for this model. Absent means
  // the model supports every mode the provider advertises.
  supportedRuntimeModes: Schema.optional(Schema.Array(RuntimeMode)),
});
export type ServerProviderModel = typeof ServerProviderModel.Type;

export const ServerProviderSlashCommandInput = Schema.Struct({
  hint: TrimmedNonEmptyString,
});
export type ServerProviderSlashCommandInput = typeof ServerProviderSlashCommandInput.Type;

export const ServerProviderSlashCommand = Schema.Struct({
  name: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
  input: Schema.optional(ServerProviderSlashCommandInput),
});
export type ServerProviderSlashCommand = typeof ServerProviderSlashCommand.Type;

export const ServerProviderSessionCommands = Schema.Struct({
  /** Session keys: a thread id, or a room agent's `participantSessionKey`. */
  sessions: Schema.Array(TrimmedNonEmptyString),
  commands: Schema.Array(ServerProviderSlashCommand),
});
export type ServerProviderSessionCommands = typeof ServerProviderSessionCommands.Type;

export const ServerProviderSkill = Schema.Struct({
  name: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
  path: TrimmedNonEmptyString,
  scope: Schema.optional(TrimmedNonEmptyString),
  enabled: Schema.Boolean,
  displayName: Schema.optional(TrimmedNonEmptyString),
  shortDescription: Schema.optional(TrimmedNonEmptyString),
});
export type ServerProviderSkill = typeof ServerProviderSkill.Type;

/**
 * Availability of a configured provider instance from the runtime's POV.
 *
 *  - `available` — the build ships this driver and an instance is wired
 *    up. Default for legacy snapshots produced from the closed
 *    `ServerSettings.providers` map.
 *  - `unavailable` — the user's `ServerSettings.providerInstances` (or a
 *    persisted thread / session binding) references a driver this build
 *    doesn't ship. Common after rolling back from a fork or PR branch
 *    that introduced a new driver. The snapshot is preserved so the UI
 *    can render "missing driver" affordances and so the data round-trips
 *    when the user moves back to the fork.
 *
 * Snapshots with `availability: "unavailable"` MUST set
 * `installed: false` and `enabled: false`; the runtime refuses turn
 * starts against them with a structured error.
 */
export const ServerProviderAvailability = Schema.Literals(["available", "unavailable"]);
export type ServerProviderAvailability = typeof ServerProviderAvailability.Type;

export const ServerProviderContinuation = Schema.Struct({
  groupKey: TrimmedNonEmptyString,
});
export type ServerProviderContinuation = typeof ServerProviderContinuation.Type;

export const ServerProviderVersionAdvisoryStatus = Schema.Literals([
  "unknown",
  "current",
  "behind_latest",
]);
export type ServerProviderVersionAdvisoryStatus = typeof ServerProviderVersionAdvisoryStatus.Type;

export const ServerProviderVersionAdvisory = Schema.Struct({
  status: ServerProviderVersionAdvisoryStatus,
  currentVersion: Schema.NullOr(TrimmedNonEmptyString),
  latestVersion: Schema.NullOr(TrimmedNonEmptyString),
  updateCommand: Schema.NullOr(TrimmedNonEmptyString),
  canUpdateWhenIdle: Schema.optionalKey(Schema.Boolean),
  canUpdate: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * The command Threadlines would run to install a provider whose CLI is
   * missing, and whether it can run it without help. Derived from the same
   * maintenance capabilities as `updateCommand` / `canUpdate`, so the two
   * halves of "get this provider onto the machine" travel together. Both are
   * defaulted on decode: snapshots cached by older builds omit them.
   */
  installCommand: Schema.NullOr(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  canInstall: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * What this computer needs before Threadlines can install the provider, and
   * how to get it, in the user's words. Only sent while `canInstall` is false.
   */
  installBlocker: Schema.optionalKey(TrimmedNonEmptyString),
  /**
   * True when Threadlines can reinstall this provider's CLI in place, for one
   * that is there but cannot start (`ServerProvider.runnable` false). Absent
   * means it cannot.
   */
  canRepair: Schema.optionalKey(Schema.Boolean),
  /**
   * The command that reinstall runs. Absent from a server that predates it,
   * whose reinstall was always `updateCommand`.
   */
  repairCommand: Schema.optionalKey(TrimmedNonEmptyString),
  checkedAt: Schema.NullOr(IsoDateTime),
  message: Schema.NullOr(TrimmedNonEmptyString),
});
export type ServerProviderVersionAdvisory = typeof ServerProviderVersionAdvisory.Type;

export const ServerProviderUpdateStatus = Schema.Literals([
  "idle",
  "queued",
  "running",
  "succeeded",
  "failed",
  "unchanged",
]);
export type ServerProviderUpdateStatus = typeof ServerProviderUpdateStatus.Type;

export const ServerProviderUpdateState = Schema.Struct({
  status: ServerProviderUpdateStatus,
  startedAt: Schema.NullOr(IsoDateTime),
  finishedAt: Schema.NullOr(IsoDateTime),
  message: Schema.NullOr(TrimmedNonEmptyString),
  output: Schema.NullOr(Schema.String.check(Schema.isMaxLength(10_000))),
});
export type ServerProviderUpdateState = typeof ServerProviderUpdateState.Type;

/**
 * What a cheap look at this computer found for a turned-off provider: the
 * program on disk, without starting it. Set only when the instance is
 * disabled; enabled instances report `installed` from a real probe.
 */
export const ServerProviderDetection = Schema.Struct({
  status: Schema.Literals(["found", "notFound", "unknown"]),
  /** Where the program was found. */
  path: Schema.optional(TrimmedNonEmptyString),
  /** Why the server could not look without starting something. */
  reason: Schema.optional(TrimmedNonEmptyString),
});
export type ServerProviderDetection = typeof ServerProviderDetection.Type;

/**
 * Whether the provider may train its models on this account's chats, for
 * providers whose plan offers that trade (Muse Code's Contributor mode: the
 * plan lasts longer, Meta may use the content). The choice lives in the
 * provider's own settings, so it also applies outside Threadlines.
 */
export const ServerProviderDataSharing = Schema.Struct({
  /** Chats may be used for training. */
  enabled: Schema.Boolean,
  /** The user has seen the choice (in Threadlines or the provider's own app). */
  acknowledged: Schema.Boolean,
  /** The provider's settings file the choice is stored in. */
  settingsPath: Schema.optional(TrimmedNonEmptyString),
  /** The choice could not be read or saved, in plain words. */
  error: Schema.optional(TrimmedNonEmptyString),
});
export type ServerProviderDataSharing = typeof ServerProviderDataSharing.Type;

export const ServerProviderGoalCapabilities = Schema.Struct({
  /** Pause and resume are supported. */
  pause: Schema.Boolean,
  /** A token budget the goal stops at. */
  tokenBudget: Schema.Boolean,
  /** What the bar counts: tokens spent (Codex) or checks run (Claude). */
  progress: Schema.Literals(["tokens", "checks"]),
  /** The longest objective the provider takes. Absent: no known limit, or an older server. */
  maxObjectiveChars: Schema.optional(PositiveInt),
});
export type ServerProviderGoalCapabilities = typeof ServerProviderGoalCapabilities.Type;

export const ServerProvider = Schema.Struct({
  /** The computer can launch an isolated review for this provider instance. */
  roomReviewAccess: Schema.optional(Schema.Literals(["checkout", "snapshot"])),
  // Routing key for the configured instance this snapshot represents. This
  // is the only stable identity consumers may use for provider routing.
  instanceId: ProviderInstanceId,
  // Open driver kind slug that selects the implementation handling this
  // instance. It is metadata/capability context, not a routing key.
  driver: ProviderDriverKind,
  displayName: Schema.optional(TrimmedNonEmptyString),
  accentColor: Schema.optional(TrimmedNonEmptyString),
  badgeLabel: Schema.optional(TrimmedNonEmptyString),
  /** Where the user manages this provider's subscription, for plan-gate CTAs. */
  planUpgradeUrl: Schema.optional(TrimmedNonEmptyString),
  continuation: Schema.optional(ServerProviderContinuation),
  showInteractionModeToggle: Schema.optional(Schema.Boolean),
  // Runtime modes this driver can honor natively. Absent means the legacy
  // three-mode set (approval-required / auto-accept-edits / full-access).
  supportedRuntimeModes: Schema.optional(Schema.Array(RuntimeMode)),
  enabled: Schema.Boolean,
  installed: Schema.Boolean,
  version: Schema.NullOr(TrimmedNonEmptyString),
  status: ServerProviderState,
  statusReason: Schema.optional(ServerProviderStatusReason),
  /**
   * False when the CLI is on this computer but cannot start at all (an update
   * that left a file out). A reinstall fixes it; a sign-in cannot. Absent when
   * the check found nothing of the kind.
   */
  runnable: Schema.optionalKey(Schema.Boolean),
  auth: ServerProviderAuth,
  accountUsage: Schema.optional(ServerProviderAccountUsage),
  /** Set for providers that let the user trade training data for plan usage. */
  dataSharing: Schema.optionalKey(ServerProviderDataSharing),
  checkedAt: IsoDateTime,
  message: Schema.optional(TrimmedNonEmptyString),
  // Optional for back-compat: every legacy producer omits this field and
  // an absent value is interpreted as `"available"` by consumers (see
  // `isProviderAvailable`). New `ProviderInstanceRegistry` outputs set it
  // explicitly so the UI can render unavailable shadows from
  // `ServerSettings.providerInstances`.
  availability: Schema.optional(ServerProviderAvailability),
  // Human-readable reason populated when `availability === "unavailable"`.
  // Surfaces in the UI alongside the missing-driver affordance.
  unavailableReason: Schema.optional(TrimmedNonEmptyString),
  // Whether the current model list came from a successful provider-native
  // catalog probe or from Threadlines' offline fallback definitions.
  modelCatalogSource: Schema.optional(Schema.Literals(["live", "fallback"])),
  models: Schema.Array(ServerProviderModel),
  slashCommands: Schema.Array(ServerProviderSlashCommand).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  skills: Schema.Array(ServerProviderSkill).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  /**
   * The agent runs a skill when a message starts with `/<skill name>`
   * (Antigravity), so the composer lists `skills` in its `/` list and inserts
   * them that way; a running session's own list (OrchestrationThread.agentCommands)
   * joins them. Absent: skills go the provider's usual way.
   */
  slashSkills: Schema.optionalKey(Schema.Boolean),
  /**
   * Live state, never history: the slash commands this instance's running
   * sessions listed (ACP `available_commands_update`), each list once with
   * the sessions that listed it. A session's entry goes when the session
   * ends, and none survive a restart; until a session lists its own, the
   * composer offers `slashCommands` and `skills`. Capped and cleaned on the
   * server (`@threadlines/shared/slashCommands`).
   */
  sessionCommands: Schema.optionalKey(Schema.Array(ServerProviderSessionCommands)),
  versionAdvisory: Schema.optionalKey(ServerProviderVersionAdvisory),
  updateState: Schema.optionalKey(ServerProviderUpdateState),
  detection: Schema.optionalKey(ServerProviderDetection),
  /** Set for a community agent (driver `acpRegistry`): where it came from and how it signs in. */
  community: Schema.optionalKey(ServerProviderCommunity),
  /**
   * What this instance's long-running `/goal` controls offer; null when this
   * instance does not support goals (including an older CLI that predates them).
   * Absent on older servers, where clients fall back to the driver kind.
   */
  goalCapabilities: Schema.optionalKey(Schema.NullOr(ServerProviderGoalCapabilities)),
});
export type ServerProvider = typeof ServerProvider.Type;

export const ServerProviders = Schema.Array(ServerProvider);
export type ServerProviders = typeof ServerProviders.Type;

/**
 * Treat the optional `availability` as "available" when absent. This is
 * the rule legacy producers (which omit the field) and new producers
 * (which set it explicitly) agree on so consumers never have to thread
 * `?? "available"` defaults through their code paths.
 */
export const isProviderAvailable = (snapshot: ServerProvider): boolean =>
  snapshot.availability !== "unavailable";

export const ServerObservability = Schema.Struct({
  logsDirectoryPath: TrimmedNonEmptyString,
  localTracingEnabled: Schema.Boolean,
  otlpTracesUrl: Schema.optional(TrimmedNonEmptyString),
  otlpTracesEnabled: Schema.Boolean,
  otlpMetricsUrl: Schema.optional(TrimmedNonEmptyString),
  otlpMetricsEnabled: Schema.Boolean,
});
export type ServerObservability = typeof ServerObservability.Type;

export const ServerTraceDiagnosticsErrorKind = Schema.Literals([
  "trace-file-not-found",
  "trace-file-read-failed",
]);
export type ServerTraceDiagnosticsErrorKind = typeof ServerTraceDiagnosticsErrorKind.Type;

export const ServerTraceDiagnosticsSpanSummary = Schema.Struct({
  name: TrimmedNonEmptyString,
  count: NonNegativeInt,
  failureCount: NonNegativeInt,
  totalDurationMs: Schema.Number,
  averageDurationMs: Schema.Number,
  maxDurationMs: Schema.Number,
});
export type ServerTraceDiagnosticsSpanSummary = typeof ServerTraceDiagnosticsSpanSummary.Type;

export const ServerTraceDiagnosticsFailureSummary = Schema.Struct({
  name: TrimmedNonEmptyString,
  cause: TrimmedNonEmptyString,
  count: NonNegativeInt,
  lastSeenAt: Schema.DateTimeUtc,
  traceId: TrimmedNonEmptyString,
  spanId: TrimmedNonEmptyString,
});
export type ServerTraceDiagnosticsFailureSummary = typeof ServerTraceDiagnosticsFailureSummary.Type;

export const ServerTraceDiagnosticsRecentFailure = Schema.Struct({
  name: TrimmedNonEmptyString,
  cause: TrimmedNonEmptyString,
  durationMs: Schema.Number,
  endedAt: Schema.DateTimeUtc,
  traceId: TrimmedNonEmptyString,
  spanId: TrimmedNonEmptyString,
});
export type ServerTraceDiagnosticsRecentFailure = typeof ServerTraceDiagnosticsRecentFailure.Type;

export const ServerTraceDiagnosticsSpanOccurrence = Schema.Struct({
  name: TrimmedNonEmptyString,
  durationMs: Schema.Number,
  endedAt: Schema.DateTimeUtc,
  traceId: TrimmedNonEmptyString,
  spanId: TrimmedNonEmptyString,
});
export type ServerTraceDiagnosticsSpanOccurrence = typeof ServerTraceDiagnosticsSpanOccurrence.Type;

export const ServerTraceDiagnosticsTraceSummary = Schema.Struct({
  traceId: TrimmedNonEmptyString,
  spanCount: NonNegativeInt,
  slowSpanCount: NonNegativeInt,
  totalDurationMs: Schema.Number,
  maxDurationMs: Schema.Number,
  startedAt: Schema.DateTimeUtc,
  endedAt: Schema.DateTimeUtc,
});
export type ServerTraceDiagnosticsTraceSummary = typeof ServerTraceDiagnosticsTraceSummary.Type;

export const ServerTraceDiagnosticsLogEvent = Schema.Struct({
  spanName: TrimmedNonEmptyString,
  level: TrimmedNonEmptyString,
  message: TrimmedNonEmptyString,
  seenAt: Schema.DateTimeUtc,
  traceId: TrimmedNonEmptyString,
  spanId: TrimmedNonEmptyString,
});
export type ServerTraceDiagnosticsLogEvent = typeof ServerTraceDiagnosticsLogEvent.Type;

export const ServerTraceDiagnosticsResult = Schema.Struct({
  traceFilePath: TrimmedNonEmptyString,
  scannedFilePaths: Schema.Array(TrimmedNonEmptyString),
  readAt: Schema.DateTimeUtc,
  recordCount: NonNegativeInt,
  parseErrorCount: NonNegativeInt,
  firstSpanAt: Schema.Option(Schema.DateTimeUtc),
  lastSpanAt: Schema.Option(Schema.DateTimeUtc),
  failureCount: NonNegativeInt,
  interruptionCount: NonNegativeInt,
  slowSpanThresholdMs: NonNegativeInt,
  slowSpanCount: NonNegativeInt,
  logLevelCounts: Schema.Record(TrimmedNonEmptyString, NonNegativeInt),
  topSpansByCount: Schema.Array(ServerTraceDiagnosticsSpanSummary),
  slowestSpans: Schema.Array(ServerTraceDiagnosticsSpanOccurrence),
  slowSpansByName: Schema.optionalKey(Schema.Array(ServerTraceDiagnosticsSpanSummary)),
  slowTraces: Schema.optionalKey(Schema.Array(ServerTraceDiagnosticsTraceSummary)),
  subscriptionSpanCount: Schema.optionalKey(NonNegativeInt),
  topSubscriptionSpansByCount: Schema.optionalKey(Schema.Array(ServerTraceDiagnosticsSpanSummary)),
  longestSubscriptionSpans: Schema.optionalKey(Schema.Array(ServerTraceDiagnosticsSpanOccurrence)),
  commonFailures: Schema.Array(ServerTraceDiagnosticsFailureSummary),
  latestFailures: Schema.Array(ServerTraceDiagnosticsRecentFailure),
  latestWarningAndErrorLogs: Schema.Array(ServerTraceDiagnosticsLogEvent),
  partialFailure: Schema.Option(Schema.Boolean),
  error: Schema.Option(
    Schema.Struct({
      kind: ServerTraceDiagnosticsErrorKind,
      message: TrimmedNonEmptyString,
    }),
  ),
});
export type ServerTraceDiagnosticsResult = typeof ServerTraceDiagnosticsResult.Type;

export const ServerProcessSignal = Schema.Literals(["SIGINT", "SIGKILL"]);
export type ServerProcessSignal = typeof ServerProcessSignal.Type;

export const ServerResolveBackgroundRunsInput = Schema.Struct({
  urls: Schema.Array(TrimmedNonEmptyString),
  pids: Schema.optional(Schema.Array(PositiveInt)),
  commandHints: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type ServerResolveBackgroundRunsInput = typeof ServerResolveBackgroundRunsInput.Type;

export const ServerResolvedBackgroundRun = Schema.Struct({
  id: TrimmedNonEmptyString,
  url: TrimmedNonEmptyString,
  urls: Schema.Array(TrimmedNonEmptyString),
  port: Schema.NullOr(PositiveInt),
  pid: PositiveInt,
  command: TrimmedNonEmptyString,
  /** The asked-for `commandHints` that started it, when it runs another command than theirs. */
  startedByCommands: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  detail: TrimmedNonEmptyString,
  elapsed: Schema.optional(TrimmedNonEmptyString),
  statusLabel: TrimmedNonEmptyString,
  canStop: Schema.Boolean,
});
export type ServerResolvedBackgroundRun = typeof ServerResolvedBackgroundRun.Type;

export const ServerResolveBackgroundRunsResult = Schema.Struct({
  runs: Schema.Array(ServerResolvedBackgroundRun),
});
export type ServerResolveBackgroundRunsResult = typeof ServerResolveBackgroundRunsResult.Type;

/**
 * Reading the newest output of a command an agent left running in the
 * background. Claude writes that output to a file and never streams it; the
 * server reads the end of the file, and only a file the thread itself
 * announced.
 */
export const ServerReadBackgroundRunOutputInput = Schema.Struct({
  threadId: ThreadId,
  outputFile: TrimmedNonEmptyString,
});
export type ServerReadBackgroundRunOutputInput = typeof ServerReadBackgroundRunOutputInput.Type;

export const ServerReadBackgroundRunOutputResult = Schema.Struct({
  /** The end of the file as text; null when it can't be read. */
  tail: Schema.NullOr(Schema.String),
});
export type ServerReadBackgroundRunOutputResult = typeof ServerReadBackgroundRunOutputResult.Type;

export const ServerStopBackgroundRunInput = Schema.Struct({
  pid: PositiveInt,
  port: Schema.NullOr(PositiveInt),
  signal: ServerProcessSignal,
});
export type ServerStopBackgroundRunInput = typeof ServerStopBackgroundRunInput.Type;

export const ServerProcessDiagnosticsEntry = Schema.Struct({
  pid: PositiveInt,
  ppid: NonNegativeInt,
  pgid: Schema.Option(Schema.Int),
  status: TrimmedNonEmptyString,
  cpuPercent: Schema.Number,
  rssBytes: NonNegativeInt,
  elapsed: TrimmedNonEmptyString,
  command: TrimmedNonEmptyString,
  depth: NonNegativeInt,
  childPids: Schema.Array(PositiveInt),
});
export type ServerProcessDiagnosticsEntry = typeof ServerProcessDiagnosticsEntry.Type;

export const ServerProcessDiagnosticsResult = Schema.Struct({
  serverPid: PositiveInt,
  readAt: Schema.DateTimeUtc,
  processCount: NonNegativeInt,
  totalRssBytes: NonNegativeInt,
  totalCpuPercent: Schema.Number,
  processes: Schema.Array(ServerProcessDiagnosticsEntry),
  error: Schema.Option(
    Schema.Struct({
      message: TrimmedNonEmptyString,
    }),
  ),
});
export type ServerProcessDiagnosticsResult = typeof ServerProcessDiagnosticsResult.Type;

export const ServerProcessResourceHistoryInput = Schema.Struct({
  windowMs: NonNegativeInt,
  bucketMs: NonNegativeInt,
});
export type ServerProcessResourceHistoryInput = typeof ServerProcessResourceHistoryInput.Type;

export const ServerProcessResourceHistoryBucket = Schema.Struct({
  startedAt: Schema.DateTimeUtc,
  endedAt: Schema.DateTimeUtc,
  avgCpuPercent: Schema.Number,
  maxCpuPercent: Schema.Number,
  maxRssBytes: NonNegativeInt,
  maxProcessCount: NonNegativeInt,
});
export type ServerProcessResourceHistoryBucket = typeof ServerProcessResourceHistoryBucket.Type;

export const ServerProcessResourceHistorySummary = Schema.Struct({
  processKey: TrimmedNonEmptyString,
  pid: PositiveInt,
  ppid: NonNegativeInt,
  command: TrimmedNonEmptyString,
  depth: NonNegativeInt,
  isServerRoot: Schema.Boolean,
  firstSeenAt: Schema.DateTimeUtc,
  lastSeenAt: Schema.DateTimeUtc,
  currentCpuPercent: Schema.Number,
  avgCpuPercent: Schema.Number,
  maxCpuPercent: Schema.Number,
  cpuSecondsApprox: Schema.Number,
  currentRssBytes: NonNegativeInt,
  maxRssBytes: NonNegativeInt,
  sampleCount: NonNegativeInt,
});
export type ServerProcessResourceHistorySummary = typeof ServerProcessResourceHistorySummary.Type;

export const ServerProcessResourceHistoryResult = Schema.Struct({
  readAt: Schema.DateTimeUtc,
  windowMs: NonNegativeInt,
  bucketMs: NonNegativeInt,
  sampleIntervalMs: NonNegativeInt,
  retainedSampleCount: NonNegativeInt,
  totalCpuSecondsApprox: Schema.Number,
  buckets: Schema.Array(ServerProcessResourceHistoryBucket),
  topProcesses: Schema.Array(ServerProcessResourceHistorySummary),
  error: Schema.Option(
    Schema.Struct({
      message: TrimmedNonEmptyString,
    }),
  ),
});
export type ServerProcessResourceHistoryResult = typeof ServerProcessResourceHistoryResult.Type;

/** One process inside a {@link ServerThreadCpuUsageGroup}, from the latest read. */
export const ServerThreadCpuUsageProcess = Schema.Struct({
  pid: PositiveInt,
  command: TrimmedNonEmptyString,
  /** Percent of one core, as Activity Monitor shows it. */
  cpuPercent: Schema.Number,
  rssBytes: NonNegativeInt,
});
export type ServerThreadCpuUsageProcess = typeof ServerThreadCpuUsageProcess.Type;

const ServerThreadCpuUsageNumbers = {
  /** Percent of one core in the latest read; 0 once all its processes ended. */
  cpuPercent: Schema.Number,
  /** Percent of one core averaged over every read in the window. */
  avgCpuPercent: Schema.Number,
  rssBytes: NonNegativeInt,
  processCount: NonNegativeInt,
  /** Its busiest processes in the latest read it had any, busiest first. */
  topProcesses: Schema.Array(ServerThreadCpuUsageProcess),
};

/**
 * Where a share of the machine's CPU goes: a thread's agents and terminals,
 * Threadlines itself, or a provider process that serves several threads.
 */
export const ServerThreadCpuUsageGroup = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("thread"),
    threadId: ThreadId,
    ...ServerThreadCpuUsageNumbers,
  }),
  Schema.Struct({ kind: Schema.Literal("threadlines"), ...ServerThreadCpuUsageNumbers }),
  Schema.Struct({
    kind: Schema.Literal("shared"),
    provider: ProviderDriverKind,
    ...ServerThreadCpuUsageNumbers,
  }),
]);
export type ServerThreadCpuUsageGroup = typeof ServerThreadCpuUsageGroup.Type;

export const ServerThreadCpuUsageResult = Schema.Struct({
  readAt: Schema.DateTimeUtc,
  /** How far back `avgCpuPercent` reaches. */
  windowMs: NonNegativeInt,
  coreCount: PositiveInt,
  /** The whole machine's use, in percent of one core; null before two reads. */
  machineCpuPercent: Schema.NullOr(Schema.Number),
  groups: Schema.Array(ServerThreadCpuUsageGroup),
  error: Schema.Option(
    Schema.Struct({
      message: TrimmedNonEmptyString,
    }),
  ),
});
export type ServerThreadCpuUsageResult = typeof ServerThreadCpuUsageResult.Type;

export const ServerSignalProcessInput = Schema.Struct({
  pid: PositiveInt,
  signal: ServerProcessSignal,
});
export type ServerSignalProcessInput = typeof ServerSignalProcessInput.Type;

export const ServerSignalProcessResult = Schema.Struct({
  pid: PositiveInt,
  signal: ServerProcessSignal,
  signaled: Schema.Boolean,
  message: Schema.Option(TrimmedNonEmptyString),
});
export type ServerSignalProcessResult = typeof ServerSignalProcessResult.Type;

/**
 * A stretch when a server froze and couldn't answer anyone: Threadlines there
 * was busy with its own work, the computer's CPU was overloaded, or it stopped
 * answering for a reason the server can't tell. Reported once it is answering
 * again, for ten minutes. A computer's sleep is not a freeze.
 */
export const ServerStallCause = Schema.Literals(["busy", "overloaded", "unknown"]);
export type ServerStallCause = typeof ServerStallCause.Type;

export const ServerStall = Schema.Struct({
  /** Unique per stall on a server run, so a client tells each one once. */
  id: TrimmedNonEmptyString,
  cause: ServerStallCause,
  durationMs: NonNegativeInt,
  /** How long ago it ended when the server sent it, so clients need no clock of its. */
  agoMs: NonNegativeInt,
  /**
   * How long of it Threadlines spent inside database calls, when those held it
   * up (cause `busy`). A new field rather than a new cause, so older clients
   * still read the freeze, as Threadlines' own work.
   */
  databaseMs: Schema.optionalKey(NonNegativeInt),
  /**
   * The computer's 1-minute load and core count, when it was at or above its
   * cores: the reason for `overloaded`, and noted beside `databaseMs`. Windows
   * has no load average and sends `cpuBusyPercent` instead.
   */
  load: Schema.optionalKey(
    Schema.Struct({
      average1m: Schema.Number,
      cpuCount: PositiveInt,
    }),
  ),
  /** How busy the computer's CPU was around the freeze, when that was overloaded (Windows). */
  cpuBusyPercent: Schema.optionalKey(NonNegativeInt),
});
export type ServerStall = typeof ServerStall.Type;

export const ServerConfig = Schema.Struct({
  fleetIdleUpdates: Schema.optionalKey(Schema.Boolean),
  fleetBatchUpdates: Schema.optionalKey(Schema.Boolean),
  fleetUpdateProtocol: Schema.optionalKey(Schema.Literal(1)),
  environment: ExecutionEnvironmentDescriptor,
  auth: ServerAuthDescriptor,
  cwd: TrimmedNonEmptyString,
  keybindingsConfigPath: TrimmedNonEmptyString,
  keybindings: ResolvedKeybindingsConfig,
  /** Sent when `keybindings` leaves rules out for older apps: the whole list, in order. */
  allKeybindings: Schema.optionalKey(ResolvedKeybindingsConfigLenient),
  issues: ServerConfigIssues,
  providers: ServerProviders,
  availableEditors: Schema.Array(EditorId),
  observability: ServerObservability,
  settings: ServerSettings,
  /**
   * Monotonic counter bumped whenever source control host credentials change on
   * this server. Delivered through config snapshots so every connected client
   * drops cached pull request data and re-probes host auth without breaking
   * older clients.
   */
  sourceControlAuthRevision: Schema.optionalKey(NonNegativeInt),
  /**
   * False when this connection may decline an agent's requests but not approve
   * them or raise a chat's access. Absent when it may, and from older servers.
   */
  mayAllowRequests: Schema.optionalKey(Schema.Boolean),
});
export type ServerConfig = typeof ServerConfig.Type;

const ServerUpsertKeybindingReplaceTarget = Schema.Struct({
  key: KeybindingValue,
  command: KeybindingCommand,
  when: Schema.optional(KeybindingWhen),
});

export const ServerUpsertKeybindingInput = Schema.Struct({
  key: KeybindingValue,
  command: KeybindingCommand,
  when: Schema.optional(KeybindingWhen),
  replace: Schema.optional(ServerUpsertKeybindingReplaceTarget),
});
export type ServerUpsertKeybindingInput = typeof ServerUpsertKeybindingInput.Type;

export const ServerRemoveKeybindingInput = ServerUpsertKeybindingReplaceTarget;
export type ServerRemoveKeybindingInput = typeof ServerRemoveKeybindingInput.Type;

export const ServerUpsertKeybindingResult = Schema.Struct({
  keybindings: ResolvedKeybindingsConfig,
  allKeybindings: Schema.optionalKey(ResolvedKeybindingsConfigLenient),
  issues: ServerConfigIssues,
});
export type ServerUpsertKeybindingResult = typeof ServerUpsertKeybindingResult.Type;

export const ServerRemoveKeybindingResult = ServerUpsertKeybindingResult;
export type ServerRemoveKeybindingResult = typeof ServerRemoveKeybindingResult.Type;

export const ServerConfigUpdatedPayload = Schema.Struct({
  issues: ServerConfigIssues,
  providers: ServerProviders,
  settings: Schema.optional(ServerSettings),
});
export type ServerConfigUpdatedPayload = typeof ServerConfigUpdatedPayload.Type;

export const ServerConfigKeybindingsUpdatedPayload = Schema.Struct({
  keybindings: ResolvedKeybindingsConfig,
  allKeybindings: Schema.optionalKey(ResolvedKeybindingsConfigLenient),
  issues: ServerConfigIssues,
});
export type ServerConfigKeybindingsUpdatedPayload =
  typeof ServerConfigKeybindingsUpdatedPayload.Type;

export const ServerConfigProviderStatusesPayload = Schema.Struct({
  providers: ServerProviders,
});
export type ServerConfigProviderStatusesPayload = typeof ServerConfigProviderStatusesPayload.Type;

export const ServerConfigSettingsUpdatedPayload = Schema.Struct({
  settings: ServerSettings,
});
export type ServerConfigSettingsUpdatedPayload = typeof ServerConfigSettingsUpdatedPayload.Type;

export const ServerConfigStreamSnapshotEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("snapshot"),
  config: ServerConfig,
});
export type ServerConfigStreamSnapshotEvent = typeof ServerConfigStreamSnapshotEvent.Type;

export const ServerConfigStreamKeybindingsUpdatedEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("keybindingsUpdated"),
  payload: ServerConfigKeybindingsUpdatedPayload,
});
export type ServerConfigStreamKeybindingsUpdatedEvent =
  typeof ServerConfigStreamKeybindingsUpdatedEvent.Type;

export const ServerConfigStreamProviderStatusesEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("providerStatuses"),
  payload: ServerConfigProviderStatusesPayload,
});
export type ServerConfigStreamProviderStatusesEvent =
  typeof ServerConfigStreamProviderStatusesEvent.Type;

export const ServerConfigStreamSettingsUpdatedEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("settingsUpdated"),
  payload: ServerConfigSettingsUpdatedPayload,
});
export type ServerConfigStreamSettingsUpdatedEvent =
  typeof ServerConfigStreamSettingsUpdatedEvent.Type;

export const ServerConfigStreamEvent = Schema.Union([
  ServerConfigStreamSnapshotEvent,
  ServerConfigStreamKeybindingsUpdatedEvent,
  ServerConfigStreamProviderStatusesEvent,
  ServerConfigStreamSettingsUpdatedEvent,
]);
export type ServerConfigStreamEvent = typeof ServerConfigStreamEvent.Type;

export const ServerLifecycleReadyPayload = Schema.Struct({
  at: IsoDateTime,
  environment: ExecutionEnvironmentDescriptor,
});
export type ServerLifecycleReadyPayload = typeof ServerLifecycleReadyPayload.Type;

export const ServerLifecycleWelcomePayload = Schema.Struct({
  environment: ExecutionEnvironmentDescriptor,
  cwd: TrimmedNonEmptyString,
  projectName: TrimmedNonEmptyString,
  /** The project of the folder the server was started from. */
  bootstrapProjectId: Schema.optional(ProjectId),
});
export type ServerLifecycleWelcomePayload = typeof ServerLifecycleWelcomePayload.Type;

export const ServerLifecycleStreamWelcomeEvent = Schema.Struct({
  version: Schema.Literal(1),
  sequence: NonNegativeInt,
  type: Schema.Literal("welcome"),
  payload: ServerLifecycleWelcomePayload,
});
export type ServerLifecycleStreamWelcomeEvent = typeof ServerLifecycleStreamWelcomeEvent.Type;

export const ServerLifecycleStreamReadyEvent = Schema.Struct({
  version: Schema.Literal(1),
  sequence: NonNegativeInt,
  type: Schema.Literal("ready"),
  payload: ServerLifecycleReadyPayload,
});
export type ServerLifecycleStreamReadyEvent = typeof ServerLifecycleStreamReadyEvent.Type;

export const ServerLifecycleStreamEvent = Schema.Union([
  ServerLifecycleStreamWelcomeEvent,
  ServerLifecycleStreamReadyEvent,
]);
export type ServerLifecycleStreamEvent = typeof ServerLifecycleStreamEvent.Type;

export const ServerProviderUpdatedPayload = Schema.Struct({
  providers: ServerProviders,
});
export type ServerProviderUpdatedPayload = typeof ServerProviderUpdatedPayload.Type;

export const ServerProviderRateLimitResetCreditOutcome = Schema.Literals([
  "reset",
  "nothingToReset",
  "noCredit",
  "alreadyRedeemed",
]);
export type ServerProviderRateLimitResetCreditOutcome =
  typeof ServerProviderRateLimitResetCreditOutcome.Type;

export const ServerProviderRateLimitResetCreditConsumeInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  idempotencyKey: Schema.optionalKey(TrimmedNonEmptyString),
  creditId: Schema.optionalKey(TrimmedNonEmptyString),
  /** Account id shown when the user opened the reset dialog; rejects if the sign-in changed. */
  accountId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ServerProviderRateLimitResetCreditConsumeInput =
  typeof ServerProviderRateLimitResetCreditConsumeInput.Type;

export const ServerProviderRateLimitResetCreditConsumeResult = Schema.Struct({
  outcome: ServerProviderRateLimitResetCreditOutcome,
  providers: ServerProviders,
});
export type ServerProviderRateLimitResetCreditConsumeResult =
  typeof ServerProviderRateLimitResetCreditConsumeResult.Type;

/** Sets a provider's data-sharing choice (see `ServerProviderDataSharing`). */
export const ServerProviderDataSharingSetInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  enabled: Schema.Boolean,
});
export type ServerProviderDataSharingSetInput = typeof ServerProviderDataSharingSetInput.Type;

export const ServerProviderDataSharingSetResult = Schema.Struct({
  providers: ServerProviders,
});
export type ServerProviderDataSharingSetResult = typeof ServerProviderDataSharingSetResult.Type;

export class ServerProviderDataSharingError extends Schema.TaggedError<ServerProviderDataSharingError>()(
  "ServerProviderDataSharingError",
  {
    instanceId: ProviderInstanceId,
    reason: TrimmedNonEmptyString,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

/**
 * Which maintenance command the runner should run for the target instance.
 * Install and update share one request, one lock, and one progress state:
 * they are the same package-manager command with a different reason for
 * running it. Absent means `"update"` so older clients keep working.
 * `"repair"` reinstalls a CLI that is there but cannot start; it is only
 * offered when the advisory says `canRepair`.
 */
export const ServerProviderMaintenanceAction = Schema.Literals(["update", "install", "repair"]);
export type ServerProviderMaintenanceAction = typeof ServerProviderMaintenanceAction.Type;

/** `updateState.message` of a run that is still going long after most have finished. */
export const PROVIDER_MAINTENANCE_SLOW_MESSAGE =
  "This is taking longer than usual. A slow connection can do that.";

export const ServerProviderUpdateInput = Schema.Struct({
  provider: ProviderDriverKind,
  instanceId: Schema.optionalKey(ProviderInstanceId),
  action: Schema.optionalKey(ServerProviderMaintenanceAction),
  /**
   * Community agents only, and required for them: the recipe the user was
   * shown. Install names the one they confirmed; update names the newer
   * listing on the snapshot. Refused when the listing has moved on.
   */
  recipeDigest: Schema.optionalKey(AcpRegistryRecipeDigest),
});
export type ServerProviderUpdateInput = typeof ServerProviderUpdateInput.Type;

export const ServerProviderUpdateBlockerResolutionResult = Schema.Struct({
  providers: ServerProviders,
  stoppedProcessCount: NonNegativeInt,
  remainingProcessCount: NonNegativeInt,
  message: TrimmedNonEmptyString,
});
export type ServerProviderUpdateBlockerResolutionResult =
  typeof ServerProviderUpdateBlockerResolutionResult.Type;

export class ServerProviderRateLimitResetCreditError extends Schema.TaggedError<ServerProviderRateLimitResetCreditError>()(
  "ServerProviderRateLimitResetCreditError",
  {
    instanceId: ProviderInstanceId,
    reason: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Provider usage reset failed for ${this.instanceId}: ${this.reason}`;
  }
}

export class ServerProviderUpdateError extends Schema.TaggedError<ServerProviderUpdateError>()(
  "ServerProviderUpdateError",
  {
    provider: ProviderDriverKind,
    reason: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    // A community agent goes by its own name, and its reason says it.
    return this.provider === ACP_REGISTRY_DRIVER_KIND
      ? this.reason
      : `Provider update failed for ${this.provider}: ${this.reason}`;
  }
}
