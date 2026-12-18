import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { AnalyticsService } from "./Services/AnalyticsService.ts";
import {
  makeTokenUsageTelemetryLayer,
  PROVIDER_TOKENS_PROCESSED_EVENT,
  TokenUsageTelemetry,
  tokenTotalsFromDisjointInput,
  tokenTotalsFromInclusiveInput,
} from "./TokenUsageTelemetry.ts";

describe("TokenUsageTelemetry", () => {
  it.effect(
    "aggregates token totals by sanitized agent and model and flushes on schedule and shutdown",
    () =>
      Effect.gen(function* () {
        const recorded: Array<{
          readonly event: string;
          readonly properties: Readonly<Record<string, unknown>> | undefined;
        }> = [];

        const analyticsLayer = Layer.succeed(AnalyticsService, {
          record: (event, properties) => Effect.sync(() => recorded.push({ event, properties })),
          flush: Effect.void,
          consent: {
            isEnabledSync: () => true,
            onDisabled: () => () => {},
          },
        });

        const telemetryLayer = makeTokenUsageTelemetryLayer({ interval: Duration.hours(1) }).pipe(
          Layer.provideMerge(analyticsLayer),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const telemetry = yield* TokenUsageTelemetry;

            telemetry.record({
              provider: "codex",
              model: "gpt-5.4",
              totals: {
                uncachedInputTokens: 1_000,
                cachedInputTokens: 500,
                cacheCreationTokens: 0,
                outputTokens: 300,
                reasoningTokens: 100,
              },
            });
            telemetry.record({
              provider: "codex",
              model: "openai/gpt-5.4[reasoning=high]",
              totals: {
                uncachedInputTokens: 200,
                cachedInputTokens: 800,
                cacheCreationTokens: 50,
                outputTokens: 100,
                reasoningTokens: 40,
              },
            });
            // Private gateway model collapses to "custom" before buffering.
            telemetry.record({
              provider: "acpRegistry",
              communityAgentId: "pi-acp",
              model: "corp-gateway/secret-payroll-model",
              totals: {
                uncachedInputTokens: 400,
                cachedInputTokens: 0,
                cacheCreationTokens: 0,
                outputTokens: 100,
                reasoningTokens: 0,
              },
            });

            yield* TestClock.adjust(Duration.hours(1));

            assert.deepStrictEqual(recorded, [
              {
                event: PROVIDER_TOKENS_PROCESSED_EVENT,
                properties: {
                  provider: "codex",
                  model: "gpt-5.4",
                  modelKind: "known",
                  modelFamily: "gpt",
                  totalTokens: 2_950,
                  uncachedInputTokens: 1_200,
                  cachedInputTokens: 1_300,
                  cacheCreationTokens: 50,
                  outputTokens: 400,
                  reasoningTokens: 140,
                },
              },
              {
                event: PROVIDER_TOKENS_PROCESSED_EVENT,
                properties: {
                  provider: "acpRegistry",
                  communityAgentId: "pi-acp",
                  model: "custom",
                  modelKind: "custom",
                  modelFamily: "other",
                  totalTokens: 500,
                  uncachedInputTokens: 400,
                  cachedInputTokens: 0,
                  cacheCreationTokens: 0,
                  outputTokens: 100,
                  reasoningTokens: 0,
                },
              },
            ]);

            // Tokens recorded before scope close flush on server shutdown.
            telemetry.record({
              provider: "claudeAgent",
              model: "claude-opus-4-6",
              totals: {
                uncachedInputTokens: 100,
                cachedInputTokens: 900,
                cacheCreationTokens: 250,
                outputTokens: 150,
                reasoningTokens: 50,
              },
            });
          }).pipe(Effect.provide(telemetryLayer)),
        );

        assert.deepStrictEqual(recorded.at(-1), {
          event: PROVIDER_TOKENS_PROCESSED_EVENT,
          properties: {
            provider: "claudeAgent",
            model: "claude-opus-4-6",
            modelKind: "known",
            modelFamily: "claude",
            totalTokens: 1_400,
            uncachedInputTokens: 100,
            cachedInputTokens: 900,
            cacheCreationTokens: 250,
            outputTokens: 150,
            reasoningTokens: 50,
          },
        });
      }),
  );

  it.effect(
    "drops pending tokens on opt-out and rejects stale consent snapshots after opt-in",
    () =>
      Effect.gen(function* () {
        const recorded: Array<{
          readonly event: string;
          readonly properties: Readonly<Record<string, unknown>> | undefined;
        }> = [];
        let enabled = false;
        const listeners = new Set<() => void>();
        const setEnabled = (next: boolean) => {
          const prev = enabled;
          enabled = next;
          if (prev && !next) {
            for (const listener of listeners) listener();
          }
        };

        const analyticsLayer = Layer.succeed(AnalyticsService, {
          record: (event, properties) => Effect.sync(() => recorded.push({ event, properties })),
          flush: Effect.void,
          consent: {
            isEnabledSync: () => enabled,
            onDisabled: (listener) => {
              listeners.add(listener);
              return () => {
                listeners.delete(listener);
              };
            },
          },
        });

        const telemetryLayer = makeTokenUsageTelemetryLayer({ interval: Duration.hours(1) }).pipe(
          Layer.provideMerge(analyticsLayer),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const telemetry = yield* TokenUsageTelemetry;

            // Opted out: ignored, and consent snapshot is null.
            const optedOutSnapshot = telemetry.captureConsent();
            assert.equal(optedOutSnapshot, null);
            telemetry.record({
              provider: "codex",
              model: "gpt-5.4",
              totals: {
                uncachedInputTokens: 500,
                cachedInputTokens: 0,
                cacheCreationTokens: 0,
                outputTokens: 50,
                reasoningTokens: 0,
              },
            });

            setEnabled(true);
            const beforeOptOutSnapshot = telemetry.captureConsent();
            assert.equal(typeof beforeOptOutSnapshot, "number");
            telemetry.record({
              provider: "codex",
              model: "gpt-5.4",
              totals: {
                uncachedInputTokens: 1_000,
                cachedInputTokens: 0,
                cacheCreationTokens: 0,
                outputTokens: 100,
                reasoningTokens: 0,
              },
            });

            // Opting out drops pending buckets and invalidates prior snapshots.
            setEnabled(false);
            setEnabled(true);

            // Async lookup that started before opt-out must not record under the new opt-in.
            telemetry.record(
              {
                provider: "cursor",
                model: "grok-4.7-build-fast",
                totals: {
                  uncachedInputTokens: 700,
                  cachedInputTokens: 0,
                  cacheCreationTokens: 0,
                  outputTokens: 70,
                  reasoningTokens: 0,
                },
              },
              beforeOptOutSnapshot,
            );
            telemetry.record(
              {
                provider: "cursor",
                model: "grok-4.7-build-fast",
                totals: {
                  uncachedInputTokens: 700,
                  cachedInputTokens: 0,
                  cacheCreationTokens: 0,
                  outputTokens: 70,
                  reasoningTokens: 0,
                },
              },
              optedOutSnapshot,
            );

            const freshSnapshot = telemetry.captureConsent();
            telemetry.record(
              {
                provider: "pi",
                model: "anthropic/claude-sonnet-4-5",
                totals: {
                  uncachedInputTokens: 300,
                  cachedInputTokens: 0,
                  cacheCreationTokens: 0,
                  outputTokens: 40,
                  reasoningTokens: 0,
                },
              },
              freshSnapshot,
            );
            yield* telemetry.flush;
          }).pipe(Effect.provide(telemetryLayer)),
        );

        assert.deepStrictEqual(recorded, [
          {
            event: PROVIDER_TOKENS_PROCESSED_EVENT,
            properties: {
              provider: "pi",
              model: "claude-sonnet-4-5",
              modelKind: "known",
              modelFamily: "claude",
              totalTokens: 340,
              uncachedInputTokens: 300,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 40,
              reasoningTokens: 0,
            },
          },
        ]);
      }),
  );

  it.effect(
    "flushes TokenUsageTelemetry into AnalyticsService before AnalyticsService shuts down",
    () =>
      Effect.gen(function* () {
        const order: Array<string> = [];

        const analyticsLayer = Layer.effect(
          AnalyticsService,
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                order.push("analytics.finalizer");
              }),
            );
            return {
              record: (event) =>
                Effect.sync(() => {
                  order.push(`record:${event}`);
                }),
              flush: Effect.void,
              consent: {
                isEnabledSync: () => true,
                onDisabled: () => () => {},
              },
            };
          }),
        );

        const combinedLayer = makeTokenUsageTelemetryLayer({ interval: Duration.days(1) }).pipe(
          Layer.provideMerge(analyticsLayer),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const telemetry = yield* TokenUsageTelemetry;
            telemetry.record({
              provider: "codex",
              model: "gpt-5.4",
              totals: {
                uncachedInputTokens: 100,
                cachedInputTokens: 0,
                cacheCreationTokens: 0,
                outputTokens: 20,
                reasoningTokens: 0,
              },
            });
          }).pipe(Effect.provide(combinedLayer)),
        );

        assert.deepStrictEqual(order, [
          `record:${PROVIDER_TOKENS_PROCESSED_EVENT}`,
          "analytics.finalizer",
        ]);
      }),
  );

  it("normalizes disjoint and inclusive token inputs cleanly", () => {
    assert.equal(
      tokenTotalsFromDisjointInput({
        uncachedInputTokens: 0,
        cachedInputTokens: -5,
        cacheCreationTokens: Number.NaN,
        outputTokens: 0,
        reasoningTokens: 10,
      }),
      null,
    );

    assert.deepStrictEqual(
      tokenTotalsFromInclusiveInput({
        inputTokens: 1_000,
        cachedInputTokens: 400,
        cacheCreationTokens: 100,
        outputTokens: 200,
        reasoningTokens: 250,
      }),
      {
        uncachedInputTokens: 500,
        cachedInputTokens: 400,
        cacheCreationTokens: 100,
        outputTokens: 200,
        reasoningTokens: 200,
      },
    );

    // Cached input exceeding total input clamps uncached to 0.
    assert.deepStrictEqual(
      tokenTotalsFromInclusiveInput({
        inputTokens: 100,
        cachedInputTokens: 250,
        outputTokens: 50,
      }),
      {
        uncachedInputTokens: 0,
        cachedInputTokens: 250,
        cacheCreationTokens: 0,
        outputTokens: 50,
        reasoningTokens: 0,
      },
    );
  });
});
