/**
 * Usage reporting contract.
 *
 * Each environment scans the provider CLIs' own on-disk session records
 * (`~/.claude/projects/**\/*.jsonl`, `~/.codex/sessions/**\/*.jsonl`, OpenCode's
 * database, and so on) rather than Threadlines' orchestration projections, so
 * usage stays complete even for turns that were driven by the CLI, an editor
 * extension, or another tool entirely. `ccusage` takes the same approach. An
 * agent that keeps no record of its own (fx) is counted from the turn usage
 * Threadlines writes down for it.
 *
 * Environments return pre-aggregated `(day, provider, model)` buckets, plus
 * `(hour, provider, model)` buckets for the trailing hours. Raw transcript
 * records never cross the wire.
 *
 * Cost semantics: every `costUsd` in this module is the *API list-price
 * equivalent* of the tokens, not billed spend. Subscription plans bill on their
 * own terms and the transcripts carry no invoice, so a figure here answers
 * "what would this have cost on the API" and nothing else. UI copy must say so.
 *
 * @module usage
 */
import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

/**
 * Bumped whenever the shape of {@link UsageSummary} changes incompatibly. A
 * client merging several environments renders partial coverage when one reports
 * an older version rather than failing the whole page.
 */
export const USAGE_CONTRACT_VERSION = 1 as const;

export const UsageProviderKind = Schema.Literals([
  "claude",
  "codex",
  "grok",
  "pi",
  "muse",
  "opencode",
  "fx",
  "antigravity",
]);
export type UsageProviderKind = typeof UsageProviderKind.Type;

/**
 * The providers a client that sends no `providers` list knows: the ones from
 * before the list existed. A server answers such a client with only these, so
 * a provider added later never fails its decode.
 */
export const USAGE_LEGACY_PROVIDER_KINDS: readonly UsageProviderKind[] = [
  "claude",
  "codex",
  "grok",
  "pi",
];

/**
 * Which of a summary's `sources` a bucket's records came from, as an index.
 * A provider can have several sources (OpenCode keeps a database per account),
 * and two environments can share only some of them, so the merge drops a
 * duplicate by source rather than by provider. Absent from servers that
 * predate it.
 */
const UsageBucketSource = Schema.optional(NonNegativeInt);

/**
 * A calendar day in the reporting time zone, formatted `YYYY-MM-DD`.
 *
 * Days are bucketed server-side so a turn always lands on the day the user
 * experienced it, not the UTC day.
 */
const USAGE_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const UsageDay = TrimmedNonEmptyString.check(Schema.isPattern(USAGE_DAY_PATTERN)).pipe(
  Schema.brand("UsageDay"),
);
export type UsageDay = typeof UsageDay.Type;

/**
 * Window lengths the UI offers. The scan cache retains 90 days, so a longer
 * window would cold-scan every time.
 */
export const USAGE_WINDOW_DAY_OPTIONS = [7, 30, 90] as const;

export const UsageWindowDays = Schema.Literals(USAGE_WINDOW_DAY_OPTIONS);
export type UsageWindowDays = typeof UsageWindowDays.Type;

/** Longest window the server will scan, in days. Matches the cache retention. */
export const USAGE_MAX_WINDOW_DAYS = 90 as const;

/**
 * Why a bucket's cost is what it is.
 *
 * - `providerReported` — the transcript carried an explicit cost figure.
 * - `modelPriced` — we matched the model against the LiteLLM rate table.
 * - `unpriced` — tokens are known, rates are not. Counted in token totals,
 *   excluded from cost.
 */
export const UsageCostSource = Schema.Literals(["providerReported", "modelPriced", "unpriced"]);
export type UsageCostSource = typeof UsageCostSource.Type;

/**
 * Token counts for a bucket.
 *
 * `cachedInputTokens` and `cacheCreationTokens` are disjoint from
 * `uncachedInputTokens`; summing all three gives total input. `reasoningTokens`
 * is a *subset* of `outputTokens` (Codex reports it that way, and Anthropic
 * folds thinking into output), so it must never be added on top.
 */
export const UsageTokenTotals = Schema.Struct({
  uncachedInputTokens: NonNegativeInt,
  cachedInputTokens: NonNegativeInt,
  cacheCreationTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  reasoningTokens: NonNegativeInt,
});
export type UsageTokenTotals = typeof UsageTokenTotals.Type;

/**
 * One `(day, provider, model)` cell.
 *
 * `costUsd` is the API list-price equivalent of these tokens, not money spent.
 * `unpricedRecords` counts records whose tokens are included in the token
 * totals but which contributed nothing to `costUsd`.
 */
export const UsageBucket = Schema.Struct({
  day: UsageDay,
  provider: UsageProviderKind,
  model: TrimmedNonEmptyString,
  totals: UsageTokenTotals,
  costUsd: Schema.Number,
  /**
   * What the cached input would have cost at full input rates minus what it
   * actually cost. Requires the rate table, so it is computed alongside cost
   * rather than derived on the client.
   */
  cacheSavingsUsd: Schema.Number,
  costSource: UsageCostSource,
  /** Distinct assistant responses, after de-duplication. */
  records: NonNegativeInt,
  unpricedRecords: NonNegativeInt,
  /** Distinct transcript sessions that contributed to this cell. */
  sessions: NonNegativeInt,
  source: UsageBucketSource,
});
export type UsageBucket = typeof UsageBucket.Type;

/**
 * How many trailing hours a summary breaks out by hour: the last day, and the
 * day before it to compare against. Servers keep one extra hour so a client
 * whose clock runs slightly behind still finds its whole range.
 */
export const USAGE_RECENT_HOURS = 48 as const;

/**
 * One `(hour, provider, model)` cell of the trailing hours.
 *
 * Leaner than a day bucket: the hourly view shows tokens, cost and responses,
 * and leaves cost provenance and savings to the daily figures.
 */
export const UsageHourBucket = Schema.Struct({
  /**
   * Start of the hour as epoch milliseconds. Absolute rather than zoned, so
   * environments in different time zones merge exactly; clients label it in
   * their own zone.
   */
  hourStartMs: NonNegativeInt,
  provider: UsageProviderKind,
  model: TrimmedNonEmptyString,
  totals: UsageTokenTotals,
  /** API list-price equivalent, like every cost in this module. */
  costUsd: Schema.Number,
  records: NonNegativeInt,
  source: UsageBucketSource,
});
export type UsageHourBucket = typeof UsageHourBucket.Type;

/**
 * Identifies the physical transcript directory a source read from.
 *
 * Two environments on one machine (worktree servers, for example) resolve the
 * same provider home and would otherwise double count. The client drops
 * duplicate fingerprints before merging.
 */
export const UsageSourceFingerprint = Schema.Struct({
  hostId: TrimmedNonEmptyString,
  provider: UsageProviderKind,
  resolvedHomePath: TrimmedNonEmptyString,
  /**
   * Filesystem identity of the transcript directory, as `device:inode`.
   *
   * Hostname and path alone are not enough: every Mac resolves
   * `/Users/<user>/.claude`, so two machines that happen to share a hostname
   * would look like one source and have one of them silently dropped. The
   * device/inode pair is stable for two servers reading the same directory and
   * effectively never collides across machines. Empty when it cannot be read.
   */
  volumeId: Schema.String,
});
export type UsageSourceFingerprint = typeof UsageSourceFingerprint.Type;

export const UsageSourceStatus = Schema.Literals(["ok", "missing", "partial", "failed"]);
export type UsageSourceStatus = typeof UsageSourceStatus.Type;

export const UsageSource = Schema.Struct({
  fingerprint: UsageSourceFingerprint,
  status: UsageSourceStatus,
  /**
   * When this directory was last walked, as an ISO instant. Warm scans reuse
   * memoised per-file results, so this is the only honest freshness signal the
   * client has for a source.
   */
  lastScannedAt: Schema.String,
  scannedFiles: NonNegativeInt,
  skippedFiles: NonNegativeInt,
  /**
   * Distinct transcript sessions seen under this directory. Buckets also carry
   * per-bucket session counts, but a session spans days and models, so summing
   * those overcounts; this is the figure clients should total.
   */
  distinctSessions: NonNegativeInt,
  message: Schema.NullOr(TrimmedNonEmptyString),
});
export type UsageSource = typeof UsageSource.Type;

export const UsagePricingStatus = Schema.Literals(["fresh", "cached", "unavailable"]);
export type UsagePricingStatus = typeof UsagePricingStatus.Type;

/**
 * Provenance for the rate table, so the UI can be honest about how good the
 * cost figures are.
 */
export const UsagePricing = Schema.Struct({
  status: UsagePricingStatus,
  source: TrimmedNonEmptyString,
  fetchedAt: Schema.NullOr(Schema.String),
  knownModels: NonNegativeInt,
});
export type UsagePricing = typeof UsagePricing.Type;

export const UsageSummaryInput = Schema.Struct({
  /** Inclusive first day of the window, in `timeZone`. */
  sinceDay: UsageDay,
  /** Inclusive last day of the window, in `timeZone`. */
  untilDay: UsageDay,
  /**
   * IANA zone the client wants days bucketed in. A fixed offset would be wrong
   * for any window that crosses a DST boundary, and the viewer's machine is
   * often not the machine holding the transcripts.
   */
  timeZone: TrimmedNonEmptyString,
  /**
   * The providers this client can show. The server leaves out the rest, so a
   * provider added after the client was built never fails its decode. Plain
   * strings, so a client newer than the server can name ones the server does
   * not know. Absent means {@link USAGE_LEGACY_PROVIDER_KINDS}.
   */
  providers: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type UsageSummaryInput = typeof UsageSummaryInput.Type;

export const UsageSummary = Schema.Struct({
  contractVersion: Schema.Number,
  readAt: Schema.String,
  timeZone: TrimmedNonEmptyString,
  sinceDay: UsageDay,
  untilDay: UsageDay,
  buckets: Schema.Array(UsageBucket),
  /**
   * The last {@link USAGE_RECENT_HOURS} hours of the window, by hour. Optional
   * because servers from before the field omit it; a client tells that apart
   * from a quiet day (an empty array) and says the machine is not counted.
   */
  hourlyBuckets: Schema.optional(Schema.Array(UsageHourBucket)),
  sources: Schema.Array(UsageSource),
  pricing: UsagePricing,
  /** Wall-clock cost of the scan, surfaced in diagnostics. */
  scanDurationMs: NonNegativeInt,
});
export type UsageSummary = typeof UsageSummary.Type;

/** One attributed source (agent, skill, plugin, or MCP server) in a usage breakdown. */
export const UsageBreakdownSourceItem = Schema.Struct({
  name: TrimmedNonEmptyString,
  /** Share of the weighted usage attributed to this source, 0-100. */
  pct: Schema.Number,
});
export type UsageBreakdownSourceItem = typeof UsageBreakdownSourceItem.Type;

/** One provider-suggested change for reducing limit usage. */
export const UsageBreakdownRecommendation = Schema.Struct({
  key: TrimmedNonEmptyString,
  /** Share of the weighted usage this touches, 0-100. */
  pct: Schema.Number,
  title: TrimmedNonEmptyString,
  detail: Schema.optional(TrimmedNonEmptyString),
});
export type UsageBreakdownRecommendation = typeof UsageBreakdownRecommendation.Type;

/**
 * What used a provider's limits over one window, as the provider's own
 * `/usage` reports it from this machine's transcripts. Approximate: it
 * leaves out other devices and the provider's own apps.
 */
export const UsageBreakdownWindow = Schema.Struct({
  requestCount: NonNegativeInt,
  sessionCount: NonNegativeInt,
  /**
   * Habits behind the usage (`long_context`, `high_parallel`, ...), as the
   * provider names them. They overlap: shares don't add up to 100. Kept open
   * so a key a newer provider adds still arrives; clients show the ones they
   * can describe.
   */
  behaviors: Schema.Array(
    Schema.Struct({
      key: TrimmedNonEmptyString,
      /** Share of the weighted usage, 0-100. */
      pct: Schema.Number,
      /** Requests in the window that showed it. */
      count: NonNegativeInt,
    }),
  ),
  agents: Schema.optional(Schema.Array(UsageBreakdownSourceItem)),
  skills: Schema.optional(Schema.Array(UsageBreakdownSourceItem)),
  plugins: Schema.optional(Schema.Array(UsageBreakdownSourceItem)),
  mcpServers: Schema.optional(Schema.Array(UsageBreakdownSourceItem)),
  recommendations: Schema.optional(Schema.Array(UsageBreakdownRecommendation)),
});
export type UsageBreakdownWindow = typeof UsageBreakdownWindow.Type;

/** One provider instance's breakdown, or why there is none. */
export const ProviderUsageBreakdown = Schema.Union([
  Schema.Struct({
    instanceId: ProviderInstanceId,
    status: Schema.Literal("ready"),
    /** When the provider read it; readings are reused for a few minutes. */
    readAt: Schema.String,
    /** The last 24 hours. */
    day: UsageBreakdownWindow,
    /** The last 7 days. */
    week: UsageBreakdownWindow,
  }),
  /** The provider didn't report one: no subscription, a CLI without the
   *  report, or a failed read. */
  Schema.Struct({ instanceId: ProviderInstanceId, status: Schema.Literal("unavailable") }),
]);
export type ProviderUsageBreakdown = typeof ProviderUsageBreakdown.Type;

export const UsageBreakdownsResult = Schema.Struct({
  /** One per provider instance with its own history on this machine. */
  breakdowns: Schema.Array(ProviderUsageBreakdown),
});
export type UsageBreakdownsResult = typeof UsageBreakdownsResult.Type;

export class UsageReadError extends Schema.TaggedError<UsageReadError>()("UsageReadError", {
  reason: Schema.Literals(["scanFailed", "invalidWindow"]),
  /** Stable, bounded description. The underlying failure travels in `cause`. */
  detail: TrimmedNonEmptyString,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Usage read failed (${this.reason}): ${this.detail}`;
  }
}
