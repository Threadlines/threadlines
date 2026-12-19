import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { RelayUsageToday } from "@threadlines/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { AnalyticsService } from "../telemetry/Services/AnalyticsService.ts";
import {
  makeRelayUsageTelemetry,
  RELAY_LIMIT_HIT_EVENT,
  RELAY_USAGE_DAILY_EVENT,
  RELAY_USAGE_THRESHOLD_EVENT,
  relayHostLimitReason,
  relayUsageBucket,
  relayUsagePercent,
  utcDayFromResetsAt,
} from "./RelayUsageTelemetry.ts";

const DAY_1_RESETS_AT = "2026-12-19T00:00:00.000Z"; // covers UTC day 2026-12-18
const DAY_2_RESETS_AT = "2026-12-20T00:00:00.000Z"; // covers UTC day 2026-12-19

function makeUsage(
  overrides: Omit<Partial<RelayUsageToday>, "hooks" | "hookLimit" | "relayBusy"> & {
    readonly hooks?: number | undefined;
    readonly hookLimit?: number | undefined;
    readonly relayBusy?: boolean | undefined;
  } = {},
): RelayUsageToday {
  const { hooks: _hooks, hookLimit: _hookLimit, relayBusy: _relayBusy, ...rest } = overrides;
  const hooks = "hooks" in overrides ? overrides.hooks : 0;
  const hookLimit = "hookLimit" in overrides ? overrides.hookLimit : 1_000;
  const relayBusy = "relayBusy" in overrides ? overrides.relayBusy : false;
  return {
    messages: 0,
    awakeSeconds: 0,
    messageLimit: 200_000,
    awakeSecondsLimit: 86_400,
    limited: false,
    resetsAt: DAY_1_RESETS_AT,
    ...rest,
    ...(hooks !== undefined ? { hooks } : {}),
    ...(hookLimit !== undefined ? { hookLimit } : {}),
    ...(relayBusy !== undefined ? { relayBusy } : {}),
  };
}

function makeConsentController(initial = true) {
  let enabled = initial;
  const listeners = new Set<() => void>();
  return {
    consent: {
      isEnabledSync: () => enabled,
      onDisabled: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    setEnabled: (next: boolean) => {
      const prev = enabled;
      enabled = next;
      if (prev && !next) {
        for (const listener of listeners) listener();
      }
    },
  };
}

describe("RelayUsageTelemetry helpers", () => {
  it("derives the UTC day covered by resetsAt", () => {
    assert.strictEqual(
      utcDayFromResetsAt("2026-12-19T00:00:00.000Z", "2026-12-18T12:00:00.000Z"),
      "2026-12-18",
    );
    assert.strictEqual(utcDayFromResetsAt("not-a-date", "2026-12-18T12:00:00.000Z"), "2026-12-18");
  });

  it("floors usage percent and maps buckets consistently", () => {
    assert.strictEqual(relayUsagePercent(0, 200_000), 0);
    assert.strictEqual(relayUsagePercent(199_999, 200_000), 99);
    assert.strictEqual(relayUsagePercent(200_000, 200_000), 100);
    assert.strictEqual(relayUsagePercent(250_000, 200_000), 100);
    assert.strictEqual(relayUsagePercent(10, 0), 0);

    assert.strictEqual(relayUsageBucket(0, false), "under_10");
    assert.strictEqual(relayUsageBucket(9, false), "under_10");
    assert.strictEqual(relayUsageBucket(10, false), "10_24");
    assert.strictEqual(relayUsageBucket(25, false), "25_49");
    assert.strictEqual(relayUsageBucket(50, false), "50_79");
    assert.strictEqual(relayUsageBucket(99, false), "80_99");
    assert.strictEqual(relayUsageBucket(99, true), "100_plus");
    assert.strictEqual(relayUsageBucket(100, false), "100_plus");
  });

  it("classifies host daily limit reasons", () => {
    assert.strictEqual(
      relayHostLimitReason({
        messages: 200_000,
        messageLimit: 200_000,
        awakeSeconds: 100,
        awakeSecondsLimit: 86_400,
      }),
      "messages",
    );
    assert.strictEqual(
      relayHostLimitReason({
        messages: 100,
        messageLimit: 200_000,
        awakeSeconds: 3_600,
        awakeSecondsLimit: 3_600,
      }),
      "awake_seconds",
    );
    assert.strictEqual(
      relayHostLimitReason({
        messages: 100,
        messageLimit: 200_000,
        awakeSeconds: 100,
        awakeSecondsLimit: 86_400,
      }),
      "unknown",
    );
  });
});

it.layer(NodeServices.layer)("RelayUsageTelemetry", (it) => {
  it.effect(
    "emits thresholds in order, distinguishes limit kinds, and flushes deltas on schedule, rollover, and shutdown",
    () =>
      Effect.gen(function* () {
        const recorded: Array<{
          readonly event: string;
          readonly properties: Readonly<Record<string, unknown>> | undefined;
        }> = [];
        const { consent } = makeConsentController(true);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const telemetry = yield* makeRelayUsageTelemetry({
              isDefaultRelay: true,
              interval: Duration.hours(1),
            });

            // Idle snapshot produces no events on flush.
            yield* telemetry.observe(makeUsage());
            yield* TestClock.adjust(Duration.hours(1));
            assert.deepStrictEqual(recorded, []);

            // Jumping straight to 85% emits both 50 and 80 in ascending order once.
            yield* telemetry.observe(
              makeUsage({ messages: 170_000, awakeSeconds: 1_200, hooks: 5 }),
            );
            yield* telemetry.observe(
              makeUsage({ messages: 175_000, awakeSeconds: 1_260, hooks: 5 }),
            );

            assert.deepStrictEqual(recorded, [
              {
                event: RELAY_USAGE_THRESHOLD_EVENT,
                properties: {
                  utcDay: "2026-12-18",
                  isDefaultRelay: true,
                  thresholdPercent: 50,
                  messages: 170_000,
                  messageLimit: 200_000,
                  usagePercent: 85,
                },
              },
              {
                event: RELAY_USAGE_THRESHOLD_EVENT,
                properties: {
                  utcDay: "2026-12-18",
                  isDefaultRelay: true,
                  thresholdPercent: 80,
                  messages: 170_000,
                  messageLimit: 200_000,
                  usagePercent: 85,
                },
              },
            ]);

            // Scheduled flush reports the day's delta and total.
            yield* TestClock.adjust(Duration.hours(1));
            assert.deepStrictEqual(recorded.at(-1), {
              event: RELAY_USAGE_DAILY_EVENT,
              properties: {
                utcDay: "2026-12-18",
                isDefaultRelay: true,
                messages: 175_000,
                messagesTotal: 175_000,
                messageLimit: 200_000,
                usagePercent: 87,
                usageBucket: "80_99",
                awakeSeconds: 1_260,
                awakeSecondsTotal: 1_260,
                hooks: 5,
                hooksTotal: 5,
                hookLimit: 1_000,
                limited: false,
                relayBusy: false,
              },
            });

            // Hitting host daily limit, shared relay busy, and daily hooks emits each once.
            yield* telemetry.observe(
              makeUsage({
                messages: 200_000,
                awakeSeconds: 1_500,
                hooks: 1_000,
                limited: true,
                relayBusy: true,
              }),
            );
            // Repeating the same limited snapshot emits no duplicate threshold or limit events.
            yield* telemetry.observe(
              makeUsage({
                messages: 200_000,
                awakeSeconds: 1_500,
                hooks: 1_000,
                limited: true,
                relayBusy: true,
              }),
            );

            assert.deepStrictEqual(recorded.slice(3), [
              {
                event: RELAY_USAGE_THRESHOLD_EVENT,
                properties: {
                  utcDay: "2026-12-18",
                  isDefaultRelay: true,
                  thresholdPercent: 100,
                  messages: 200_000,
                  messageLimit: 200_000,
                  usagePercent: 100,
                },
              },
              {
                event: RELAY_LIMIT_HIT_EVENT,
                properties: {
                  utcDay: "2026-12-18",
                  isDefaultRelay: true,
                  limitKind: "host_daily",
                  limitReason: "messages",
                  messages: 200_000,
                  messageLimit: 200_000,
                  usagePercent: 100,
                  hooks: 1_000,
                  hookLimit: 1_000,
                },
              },
              {
                event: RELAY_LIMIT_HIT_EVENT,
                properties: {
                  utcDay: "2026-12-18",
                  isDefaultRelay: true,
                  limitKind: "relay_busy",
                  messages: 200_000,
                  messageLimit: 200_000,
                  usagePercent: 100,
                  hooks: 1_000,
                  hookLimit: 1_000,
                },
              },
              {
                event: RELAY_LIMIT_HIT_EVENT,
                properties: {
                  utcDay: "2026-12-18",
                  isDefaultRelay: true,
                  limitKind: "hooks_daily",
                  messages: 200_000,
                  messageLimit: 200_000,
                  usagePercent: 100,
                  hooks: 1_000,
                  hookLimit: 1_000,
                },
              },
            ]);

            // UTC day rollover flushes day 1's remaining delta immediately and resets day 2.
            yield* telemetry.observe(
              makeUsage({
                resetsAt: DAY_2_RESETS_AT,
                messages: 100_000,
                awakeSeconds: 300,
                hooks: 0,
              }),
            );

            // A delayed snapshot from day 1 is ignored and never wipes day 2 dedup.
            yield* telemetry.observe(
              makeUsage({
                resetsAt: DAY_1_RESETS_AT,
                messages: 200_000,
                awakeSeconds: 1_500,
                limited: true,
              }),
            );
          }),
        ).pipe(
          Effect.provideService(AnalyticsService, {
            record: (event, properties) => Effect.sync(() => recorded.push({ event, properties })),
            flush: Effect.void,
            consent,
          }),
        );

        assert.deepStrictEqual(recorded.slice(7), [
          {
            event: RELAY_USAGE_DAILY_EVENT,
            properties: {
              utcDay: "2026-12-18",
              isDefaultRelay: true,
              messages: 25_000,
              messagesTotal: 200_000,
              messageLimit: 200_000,
              usagePercent: 100,
              usageBucket: "100_plus",
              awakeSeconds: 240,
              awakeSecondsTotal: 1_500,
              hooks: 995,
              hooksTotal: 1_000,
              hookLimit: 1_000,
              limited: true,
              relayBusy: true,
            },
          },
          {
            event: RELAY_USAGE_THRESHOLD_EVENT,
            properties: {
              utcDay: "2026-12-19",
              isDefaultRelay: true,
              thresholdPercent: 50,
              messages: 100_000,
              messageLimit: 200_000,
              usagePercent: 50,
            },
          },
          // Shutdown flushes day 2's pending usage.
          {
            event: RELAY_USAGE_DAILY_EVENT,
            properties: {
              utcDay: "2026-12-19",
              isDefaultRelay: true,
              messages: 100_000,
              messagesTotal: 100_000,
              messageLimit: 200_000,
              usagePercent: 50,
              usageBucket: "50_79",
              awakeSeconds: 300,
              awakeSecondsTotal: 300,
              hooks: 0,
              hooksTotal: 0,
              hookLimit: 1_000,
              limited: false,
              relayBusy: false,
            },
          },
        ]);
      }),
  );

  it.effect(
    "writes the watermark only on flush and deduplicates thresholds, limits, and deltas across clean restarts",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "relay-usage-watermark-" });
        const watermarkPath = path.join(tempDir, "relay-usage-telemetry.json");
        const recorded: Array<{
          readonly event: string;
          readonly properties: Readonly<Record<string, unknown>> | undefined;
        }> = [];
        const { consent } = makeConsentController(true);
        const analytics = {
          record: (event: string, properties?: Readonly<Record<string, unknown>>) =>
            Effect.sync(() => {
              recorded.push({ event, properties });
            }),
          flush: Effect.void,
          consent,
        };

        // First server process crosses 50%: watermark is not written until flush so a crash
        // before PostHog transmission does not permanently suppress the threshold event.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const telemetry = yield* makeRelayUsageTelemetry({
              isDefaultRelay: true,
              watermarkPath,
              interval: Duration.days(1),
            });
            yield* telemetry.observe(makeUsage({ messages: 110_000, awakeSeconds: 600, hooks: 3 }));
            assert.strictEqual(yield* fs.exists(watermarkPath), false);
          }),
        ).pipe(Effect.provideService(AnalyticsService, analytics));

        assert.strictEqual(yield* fs.exists(watermarkPath), true);
        assert.strictEqual(recorded.length, 2);
        assert.strictEqual(recorded[0]!.event, RELAY_USAGE_THRESHOLD_EVENT);
        assert.strictEqual(recorded[1]!.event, RELAY_USAGE_DAILY_EVENT);
        assert.strictEqual(recorded[1]!.properties?.messages, 110_000);

        // Second process restarts on the same UTC day with the same snapshot: no duplicates.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const telemetry = yield* makeRelayUsageTelemetry({
              isDefaultRelay: true,
              watermarkPath,
              interval: Duration.days(1),
            });
            yield* telemetry.observe(makeUsage({ messages: 110_000, awakeSeconds: 600, hooks: 3 }));
          }),
        ).pipe(Effect.provideService(AnalyticsService, analytics));

        assert.strictEqual(recorded.length, 2);

        // Third process receives additional frames on the same day: emits only the new delta.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const telemetry = yield* makeRelayUsageTelemetry({
              isDefaultRelay: true,
              watermarkPath,
              interval: Duration.days(1),
            });
            yield* telemetry.observe(makeUsage({ messages: 130_000, awakeSeconds: 750, hooks: 5 }));
          }),
        ).pipe(Effect.provideService(AnalyticsService, analytics));

        assert.strictEqual(recorded.length, 3);
        assert.deepStrictEqual(recorded[2], {
          event: RELAY_USAGE_DAILY_EVENT,
          properties: {
            utcDay: "2026-12-18",
            isDefaultRelay: true,
            messages: 20_000,
            messagesTotal: 130_000,
            messageLimit: 200_000,
            usagePercent: 65,
            usageBucket: "50_79",
            awakeSeconds: 150,
            awakeSecondsTotal: 750,
            hooks: 2,
            hooksTotal: 5,
            hookLimit: 1_000,
            limited: false,
            relayBusy: false,
          },
        });
      }),
  );

  it.effect(
    "excludes opted-out and discarded usage from totals, percentages, thresholds, and restarts",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "relay-usage-consent-" });
        const watermarkPath = path.join(tempDir, "relay-usage-telemetry.json");
        const recorded: Array<{
          readonly event: string;
          readonly properties: Readonly<Record<string, unknown>> | undefined;
        }> = [];
        const { consent, setEnabled } = makeConsentController(false);
        const analytics = {
          record: (event: string, properties?: Readonly<Record<string, unknown>>) =>
            Effect.sync(() => {
              recorded.push({ event, properties });
            }),
          flush: Effect.void,
          consent,
        };

        // Run 1: observe 110k while opted out, then opt in, observe 10k and toggle off/on.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const telemetry = yield* makeRelayUsageTelemetry({
              isDefaultRelay: true,
              watermarkPath,
              interval: Duration.days(1),
            });

            // Opted out: crosses 50% raw and accumulates frames, nothing emitted or written.
            yield* telemetry.observe(
              makeUsage({ messages: 110_000, awakeSeconds: 500, hooks: 4, limited: false }),
            );
            assert.strictEqual(yield* fs.exists(watermarkPath), false);
            assert.deepStrictEqual(recorded, []);

            // Opt in, accumulate 10k, then opt out (dropping the pending 10k) and opt back in.
            setEnabled(true);
            yield* telemetry.observe(makeUsage({ messages: 120_000, awakeSeconds: 560, hooks: 4 }));
            setEnabled(false);
            setEnabled(true);
            yield* telemetry.flush;
            assert.deepStrictEqual(recorded, []);
          }),
        ).pipe(Effect.provideService(AnalyticsService, analytics));

        // Run 2: restarting with the same 120k snapshot does not reconstruct discarded usage
        // or trigger a 50% threshold. Only the 45k frames observed while opted in are reported.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const telemetry = yield* makeRelayUsageTelemetry({
              isDefaultRelay: true,
              watermarkPath,
              interval: Duration.days(1),
            });

            yield* telemetry.observe(makeUsage({ messages: 120_000, awakeSeconds: 560, hooks: 4 }));
            yield* telemetry.observe(makeUsage({ messages: 165_000, awakeSeconds: 700, hooks: 6 }));
            yield* telemetry.flush;
          }),
        ).pipe(Effect.provideService(AnalyticsService, analytics));

        assert.deepStrictEqual(recorded, [
          {
            event: RELAY_USAGE_DAILY_EVENT,
            properties: {
              utcDay: "2026-12-18",
              isDefaultRelay: true,
              messages: 45_000,
              messagesTotal: 45_000,
              messageLimit: 200_000,
              usagePercent: 22,
              usageBucket: "10_24",
              awakeSeconds: 140,
              awakeSecondsTotal: 140,
              hooks: 2,
              hooksTotal: 2,
              hookLimit: 1_000,
              limited: false,
              relayBusy: false,
            },
          },
        ]);
      }),
  );

  it.effect(
    "captures consent at observe receipt so queued disabled observations are excluded after opt-in",
    () =>
      Effect.gen(function* () {
        const recorded: Array<{
          readonly event: string;
          readonly properties: Readonly<Record<string, unknown>> | undefined;
        }> = [];
        const { consent, setEnabled } = makeConsentController(true);
        const enteredFirstRecord = yield* Deferred.make<void>();
        const releaseFirstRecord = yield* Deferred.make<void>();
        let blockedOnce = false;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const telemetry = yield* makeRelayUsageTelemetry({
              isDefaultRelay: true,
              interval: Duration.days(1),
            });

            // First observe holds the semaphore inside analytics.record.
            const first = yield* Effect.forkChild(
              telemetry.observe(makeUsage({ messages: 100_000, awakeSeconds: 300 })),
            );
            yield* Deferred.await(enteredFirstRecord);

            // Disable consent, queue a second observe while disabled, then re-enable before releasing lock.
            setEnabled(false);
            const second = yield* Effect.forkChild(
              telemetry.observe(makeUsage({ messages: 165_000, awakeSeconds: 500 })),
            );
            yield* Effect.yieldNow;
            setEnabled(true);
            yield* Deferred.succeed(releaseFirstRecord, undefined);

            yield* Fiber.join(first);
            yield* Fiber.join(second);
            yield* telemetry.flush;
          }),
        ).pipe(
          Effect.provideService(AnalyticsService, {
            record: (event, properties) =>
              Effect.gen(function* () {
                if (!blockedOnce) {
                  blockedOnce = true;
                  yield* Deferred.succeed(enteredFirstRecord, undefined);
                  yield* Deferred.await(releaseFirstRecord);
                }
                recorded.push({ event, properties });
              }),
            flush: Effect.void,
            consent,
          }),
        );

        // The second observation was captured while opted out, so neither 80% nor the 65k delta is reported.
        assert.strictEqual(
          recorded.some(
            (entry) =>
              entry.event === RELAY_USAGE_THRESHOLD_EVENT &&
              entry.properties?.thresholdPercent === 80,
          ),
          false,
        );
        assert.strictEqual(
          recorded.some((entry) => entry.event === RELAY_USAGE_DAILY_EVENT),
          false,
        );
      }),
  );

  it.effect(
    "does not double-count messages when uncommitted awakeSeconds drops across a normal reconnect",
    () =>
      Effect.gen(function* () {
        const recorded: Array<{
          readonly event: string;
          readonly properties: Readonly<Record<string, unknown>> | undefined;
        }> = [];
        const { consent } = makeConsentController(true);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const telemetry = yield* makeRelayUsageTelemetry({
              isDefaultRelay: true,
              interval: Duration.days(1),
            });

            // Before control reconnect: hook event included 10s of uncommitted awakeSeconds.
            yield* telemetry.observe(makeUsage({ messages: 100_000, awakeSeconds: 610 }));
            // After control reconnect: uncommitted awakeSeconds was dropped, messages stayed 100k.
            yield* telemetry.observe(makeUsage({ messages: 100_000, awakeSeconds: 600 }));
            yield* telemetry.observe(makeUsage({ messages: 105_000, awakeSeconds: 620 }));
          }),
        ).pipe(
          Effect.provideService(AnalyticsService, {
            record: (event, properties) => Effect.sync(() => recorded.push({ event, properties })),
            flush: Effect.void,
            consent,
          }),
        );

        assert.deepStrictEqual(recorded, [
          {
            event: RELAY_USAGE_THRESHOLD_EVENT,
            properties: {
              utcDay: "2026-12-18",
              isDefaultRelay: true,
              thresholdPercent: 50,
              messages: 100_000,
              messageLimit: 200_000,
              usagePercent: 50,
            },
          },
          {
            event: RELAY_USAGE_DAILY_EVENT,
            properties: {
              utcDay: "2026-12-18",
              isDefaultRelay: true,
              messages: 105_000,
              messagesTotal: 105_000,
              messageLimit: 200_000,
              usagePercent: 52,
              usageBucket: "50_79",
              awakeSeconds: 620,
              awakeSecondsTotal: 620,
              hooks: 0,
              hooksTotal: 0,
              hookLimit: 1_000,
              limited: false,
              relayBusy: false,
            },
          },
        ]);
      }),
  );

  it.effect(
    "resets baselines cleanly on explicit host re-registration without losing deltas or duplicating thresholds",
    () =>
      Effect.gen(function* () {
        const recorded: Array<{
          readonly event: string;
          readonly properties: Readonly<Record<string, unknown>> | undefined;
        }> = [];
        const { consent } = makeConsentController(true);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const telemetry = yield* makeRelayUsageTelemetry({
              isDefaultRelay: false,
              interval: Duration.days(1),
            });

            yield* telemetry.observe(makeUsage({ messages: 105_000, awakeSeconds: 400 }));
            // Explicit reset after the host registered a fresh Durable Object on the same UTC day.
            yield* telemetry.resetHost;
            yield* telemetry.observe(makeUsage({ messages: 3_000, awakeSeconds: 60 }));
            // Climbing past 50% again on the same UTC day does not duplicate the 50% threshold.
            yield* telemetry.observe(makeUsage({ messages: 102_000, awakeSeconds: 200 }));
          }),
        ).pipe(
          Effect.provideService(AnalyticsService, {
            record: (event, properties) => Effect.sync(() => recorded.push({ event, properties })),
            flush: Effect.void,
            consent,
          }),
        );

        assert.deepStrictEqual(recorded, [
          {
            event: RELAY_USAGE_THRESHOLD_EVENT,
            properties: {
              utcDay: "2026-12-18",
              isDefaultRelay: false,
              thresholdPercent: 50,
              messages: 105_000,
              messageLimit: 200_000,
              usagePercent: 52,
            },
          },
          {
            event: RELAY_USAGE_DAILY_EVENT,
            properties: {
              utcDay: "2026-12-18",
              isDefaultRelay: false,
              messages: 105_000,
              messagesTotal: 105_000,
              messageLimit: 200_000,
              usagePercent: 52,
              usageBucket: "50_79",
              awakeSeconds: 400,
              awakeSecondsTotal: 400,
              hooks: 0,
              hooksTotal: 0,
              hookLimit: 1_000,
              limited: false,
              relayBusy: false,
            },
          },
          {
            event: RELAY_USAGE_DAILY_EVENT,
            properties: {
              utcDay: "2026-12-18",
              isDefaultRelay: false,
              messages: 102_000,
              messagesTotal: 102_000,
              messageLimit: 200_000,
              usagePercent: 51,
              usageBucket: "50_79",
              awakeSeconds: 200,
              awakeSecondsTotal: 200,
              hooks: 0,
              hooksTotal: 0,
              hookLimit: 1_000,
              limited: false,
              relayBusy: false,
            },
          },
        ]);
      }),
  );

  it.effect("emits relay_busy limit hit even with zero messages used by this computer", () =>
    Effect.gen(function* () {
      const recorded: Array<{
        readonly event: string;
        readonly properties: Readonly<Record<string, unknown>> | undefined;
      }> = [];
      const { consent } = makeConsentController(true);

      yield* Effect.scoped(
        Effect.gen(function* () {
          const telemetry = yield* makeRelayUsageTelemetry({
            isDefaultRelay: true,
            interval: Duration.days(1),
          });

          yield* telemetry.observe(
            makeUsage({
              messages: 0,
              awakeSeconds: 0,
              hooks: undefined,
              hookLimit: undefined,
              relayBusy: true,
            }),
          );
        }),
      ).pipe(
        Effect.provideService(AnalyticsService, {
          record: (event, properties) => Effect.sync(() => recorded.push({ event, properties })),
          flush: Effect.void,
          consent,
        }),
      );

      assert.deepStrictEqual(recorded, [
        {
          event: RELAY_LIMIT_HIT_EVENT,
          properties: {
            utcDay: "2026-12-18",
            isDefaultRelay: true,
            limitKind: "relay_busy",
            messages: 0,
            messageLimit: 200_000,
            usagePercent: 0,
          },
        },
      ]);
    }),
  );
});
