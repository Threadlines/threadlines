/**
 * TokenUsageTelemetry - aggregates tokens processed through Threadlines in
 * memory and emits one PostHog event per `(provider, communityAgentId, model)`
 * once a day (and when the server stops).
 *
 * Follows the same live consent and opt-out rules as `DailyCounter`: opted-out
 * periods accumulate nothing, toggling telemetry off drops pending counts
 * immediately, and private/custom model slugs are collapsed before buffering.
 *
 * @module TokenUsageTelemetry
 */
import type { UsageTokenTotals } from "@threadlines/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { analyticsAgentProperties, analyticsModelProperties } from "./AnalyticsProperties.ts";
import { AnalyticsService } from "./Services/AnalyticsService.ts";

export const PROVIDER_TOKENS_PROCESSED_EVENT = "provider.tokens.processed";

export interface TokenUsageTelemetrySample {
  readonly provider: string;
  readonly communityAgentId?: string | undefined;
  readonly model: string | null | undefined;
  readonly totals: UsageTokenTotals;
}

/**
 * Snapshot of live consent state and opt-out generation taken before an async
 * usage lookup so work captured before opt-out is never recorded after a later
 * opt-in. `null` means telemetry was disabled when captured.
 */
export type TokenUsageConsentSnapshot = number | null;

export interface TokenUsageTelemetryShape {
  readonly captureConsent: () => TokenUsageConsentSnapshot;
  readonly record: (
    sample: TokenUsageTelemetrySample,
    consentSnapshot?: TokenUsageConsentSnapshot,
  ) => void;
  readonly flush: Effect.Effect<void>;
}

export class TokenUsageTelemetry extends Context.Service<
  TokenUsageTelemetry,
  TokenUsageTelemetryShape
>()("threadlines/telemetry/TokenUsageTelemetry") {
  static readonly layerTest = Layer.succeed(TokenUsageTelemetry, {
    captureConsent: () => null,
    record: () => {},
    flush: Effect.void,
  });
}

function sanitizeCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/** Total processed tokens under Threadlines' disjoint bucket contract (`reasoningTokens` sits inside `outputTokens`). */
export function processedTokenTotal(totals: UsageTokenTotals): number {
  return (
    totals.uncachedInputTokens +
    totals.cachedInputTokens +
    totals.cacheCreationTokens +
    totals.outputTokens
  );
}

/** Normalizes disjoint token buckets into a positive `UsageTokenTotals`, or `null` when zero. */
export function tokenTotalsFromDisjointInput(input: {
  readonly uncachedInputTokens?: unknown;
  readonly cachedInputTokens?: unknown;
  readonly cacheCreationTokens?: unknown;
  readonly outputTokens?: unknown;
  readonly reasoningTokens?: unknown;
}): UsageTokenTotals | null {
  const uncachedInputTokens = sanitizeCount(input.uncachedInputTokens);
  const cachedInputTokens = sanitizeCount(input.cachedInputTokens);
  const cacheCreationTokens = sanitizeCount(input.cacheCreationTokens);
  const outputTokens = sanitizeCount(input.outputTokens);
  const reasoningTokens = Math.min(outputTokens, sanitizeCount(input.reasoningTokens));
  const totals: UsageTokenTotals = {
    uncachedInputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens,
  };
  return processedTokenTotal(totals) > 0 ? totals : null;
}

/**
 * Normalizes providers whose `inputTokens` includes cached input (Codex, Muse,
 * `@cursor/sdk`) into Threadlines' disjoint buckets, or `null` when zero.
 */
export function tokenTotalsFromInclusiveInput(input: {
  readonly inputTokens?: unknown;
  readonly cachedInputTokens?: unknown;
  readonly cacheCreationTokens?: unknown;
  readonly outputTokens?: unknown;
  readonly reasoningTokens?: unknown;
}): UsageTokenTotals | null {
  const inputTokens = sanitizeCount(input.inputTokens);
  const cachedInputTokens = sanitizeCount(input.cachedInputTokens);
  const cacheCreationTokens = sanitizeCount(input.cacheCreationTokens);
  return tokenTotalsFromDisjointInput({
    uncachedInputTokens: Math.max(0, inputTokens - cachedInputTokens - cacheCreationTokens),
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens: input.outputTokens,
    reasoningTokens: input.reasoningTokens,
  });
}

interface MutableTokenTotals {
  uncachedInputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  reasoningTokens: number;
}

interface TokenBucketEntry {
  readonly dimensions: Readonly<Record<string, string>>;
  readonly totals: MutableTokenTotals;
}

export interface TokenUsageTelemetryLayerOptions {
  readonly interval?: Duration.Input;
}

const makeTokenUsageTelemetry = Effect.fnUntraced(function* (
  options?: TokenUsageTelemetryLayerOptions,
) {
  const analytics = yield* Effect.serviceOption(AnalyticsService);
  const buckets = new Map<string, TokenBucketEntry>();
  let clearGeneration = 0;

  const isAllowed = (): boolean => {
    if (Option.isNone(analytics)) return false;
    const consent = analytics.value.consent;
    return consent === undefined ? false : consent.isEnabledSync();
  };

  const unsubscribe =
    Option.isSome(analytics) && analytics.value.consent !== undefined
      ? analytics.value.consent.onDisabled(() => {
          clearGeneration += 1;
          buckets.clear();
        })
      : undefined;

  const flush = Effect.suspend(() => {
    if (!isAllowed()) {
      buckets.clear();
      return Effect.void;
    }
    if (buckets.size === 0) return Effect.void;
    const generation = clearGeneration;
    const entries = [...buckets.values()];
    buckets.clear();
    return Option.isNone(analytics)
      ? Effect.void
      : Effect.forEach(
          entries,
          ({ dimensions, totals }) =>
            Effect.suspend(() => {
              if (!isAllowed() || clearGeneration !== generation) {
                return Effect.void;
              }
              const totalTokens = processedTokenTotal(totals);
              if (totalTokens <= 0) return Effect.void;
              return analytics.value.record(PROVIDER_TOKENS_PROCESSED_EVENT, {
                ...dimensions,
                totalTokens,
                uncachedInputTokens: totals.uncachedInputTokens,
                cachedInputTokens: totals.cachedInputTokens,
                cacheCreationTokens: totals.cacheCreationTokens,
                outputTokens: totals.outputTokens,
                reasoningTokens: totals.reasoningTokens,
              });
            }),
          { discard: true },
        );
  });

  const interval = options?.interval ?? Duration.days(1);
  yield* flush.pipe(Effect.delay(interval), Effect.forever, Effect.forkScoped);
  if (unsubscribe !== undefined) {
    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
  }
  yield* Effect.addFinalizer(() => flush);

  return {
    captureConsent: () => (isAllowed() ? clearGeneration : null),
    record: (sample, consentSnapshot) => {
      if (consentSnapshot === null) return;
      if (!isAllowed()) return;
      if (consentSnapshot !== undefined && consentSnapshot !== clearGeneration) return;
      const normalized = tokenTotalsFromDisjointInput(sample.totals);
      if (normalized === null) return;
      const agentProps = analyticsAgentProperties({
        provider: sample.provider,
        communityAgentId: sample.communityAgentId,
      });
      const modelProps = analyticsModelProperties({
        model: sample.model,
        provider: sample.provider,
      });
      const key = `${agentProps.provider}\u0000${agentProps.communityAgentId ?? ""}\u0000${modelProps.model}\u0000${modelProps.modelKind}\u0000${modelProps.modelFamily}`;
      const existing = buckets.get(key);
      if (existing) {
        existing.totals.uncachedInputTokens += normalized.uncachedInputTokens;
        existing.totals.cachedInputTokens += normalized.cachedInputTokens;
        existing.totals.cacheCreationTokens += normalized.cacheCreationTokens;
        existing.totals.outputTokens += normalized.outputTokens;
        existing.totals.reasoningTokens += normalized.reasoningTokens;
      } else {
        buckets.set(key, {
          dimensions: { ...agentProps, ...modelProps },
          totals: { ...normalized },
        });
      }
    },
    flush,
  } satisfies TokenUsageTelemetryShape;
});

export const makeTokenUsageTelemetryLayer = (options?: TokenUsageTelemetryLayerOptions) =>
  Layer.effect(TokenUsageTelemetry, makeTokenUsageTelemetry(options));

export const TokenUsageTelemetryLive = makeTokenUsageTelemetryLayer();
