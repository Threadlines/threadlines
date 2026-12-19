/**
 * RelayUsageTelemetry - aggregates relay usage snapshots into daily PostHog
 * summaries and emits threshold and limit-hit events once per UTC day.
 *
 * Follows the same live consent and opt-out rules as `DailyCounter` and
 * `TokenUsageTelemetry`: opted-out periods accumulate nothing, toggling
 * telemetry off drops pending counts immediately, excluded activity never
 * leaks into totals or percentages, and no host IDs, device IDs, or custom
 * relay URLs ever leave the machine.
 *
 * @module RelayUsageTelemetry
 */
import type { RelayUsageToday } from "@threadlines/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as Scope from "effect/Scope";

import { AnalyticsService } from "../telemetry/Services/AnalyticsService.ts";

export const RELAY_USAGE_DAILY_EVENT = "relay.usage.daily";
export const RELAY_USAGE_THRESHOLD_EVENT = "relay.usage.threshold";
export const RELAY_LIMIT_HIT_EVENT = "relay.limit.hit";

export const RELAY_USAGE_THRESHOLDS = [50, 80, 100] as const;
export type RelayUsageThresholdPercent = (typeof RELAY_USAGE_THRESHOLDS)[number];

export type RelayUsageBucket = "under_10" | "10_24" | "25_49" | "50_79" | "80_99" | "100_plus";

export type RelayLimitKind = "host_daily" | "relay_busy" | "hooks_daily";
export type RelayHostLimitReason = "messages" | "awake_seconds" | "unknown";

const PersistedRelayUsageWatermark = Schema.Struct({
  utcDay: Schema.String,
  isDefaultRelay: Schema.Boolean,
  flushedMessages: Schema.Number,
  flushedAwakeSeconds: Schema.Number,
  flushedHooks: Schema.Number,
  excludedMessages: Schema.Number,
  excludedAwakeSeconds: Schema.Number,
  excludedHooks: Schema.Number,
  flushedLimited: Schema.Boolean,
  flushedRelayBusy: Schema.Boolean,
  crossedThresholds: Schema.Array(Schema.Literals([50, 80, 100])),
  hitLimits: Schema.Array(Schema.Literals(["host_daily", "relay_busy", "hooks_daily"])),
});
type PersistedRelayUsageWatermark = typeof PersistedRelayUsageWatermark.Type;

const PersistedWatermarkJson = Schema.fromJsonString(PersistedRelayUsageWatermark);
const decodeWatermark = Schema.decodeUnknownOption(PersistedWatermarkJson);
const encodeWatermark = Schema.encodeSync(PersistedWatermarkJson);

function nonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * Derives the UTC day (`YYYY-MM-DD`) covered by a relay usage window from its
 * `resetsAt` timestamp (next UTC midnight). Falls back to `fallbackIso` if
 * `resetsAt` is unreadable.
 */
export function utcDayFromResetsAt(resetsAt: string, fallbackIso: string): string {
  const parsed = Date.parse(resetsAt);
  if (Number.isFinite(parsed)) {
    return DateTime.formatIso(DateTime.makeUnsafe(parsed - 1)).slice(0, 10);
  }
  return fallbackIso.slice(0, 10);
}

/** Whole-percent share of `messageLimit` consumed (`0..100`), floored so 99.9% stays below 100. */
export function relayUsagePercent(messages: number, messageLimit: number): number {
  const safeMessages = nonNegativeInt(messages);
  const safeLimit = nonNegativeInt(messageLimit);
  if (safeLimit <= 0) return 0;
  return Math.min(100, Math.floor((safeMessages / safeLimit) * 100));
}

export function relayUsageBucket(usagePercent: number, limited: boolean): RelayUsageBucket {
  if (limited || usagePercent >= 100) return "100_plus";
  if (usagePercent >= 80) return "80_99";
  if (usagePercent >= 50) return "50_79";
  if (usagePercent >= 25) return "25_49";
  if (usagePercent >= 10) return "10_24";
  return "under_10";
}

export function relayHostLimitReason(input: {
  readonly messages: number;
  readonly messageLimit: number;
  readonly awakeSeconds: number;
  readonly awakeSecondsLimit: number;
}): RelayHostLimitReason {
  if (input.messageLimit > 0 && input.messages >= input.messageLimit) return "messages";
  if (input.awakeSecondsLimit > 0 && input.awakeSeconds >= input.awakeSecondsLimit) {
    return "awake_seconds";
  }
  return "unknown";
}

interface DayState {
  readonly utcDay: string;
  readonly isDefaultRelay: boolean;
  /** Raw relay counters already flushed or excluded (watermark for deltas). */
  flushedRawMessages: number;
  flushedRawAwakeSeconds: number;
  flushedRawHooks: number;
  /** Highest raw relay counters observed for the current host identity today. */
  latestRawMessages: number;
  latestRawAwakeSeconds: number;
  latestRawHooks: number;
  /** Portion of the current host's raw counters accrued while opted out or discarded on opt-out. */
  excludedMessages: number;
  excludedAwakeSeconds: number;
  excludedHooks: number;
  /** True when in-memory dedup or excluded baselines should be persisted on the next eligible flush. */
  watermarkDirty: boolean;
  messageLimit: number;
  awakeSecondsLimit: number;
  hookLimit: number | undefined;
  /** Limit flags observed while opted in during the current flush window. */
  eligibleLimited: boolean;
  eligibleRelayBusy: boolean;
  /** Limit flags already persisted from prior opted-in flushes today. */
  flushedLimited: boolean;
  flushedRelayBusy: boolean;
  readonly crossedThresholds: Set<RelayUsageThresholdPercent>;
  readonly hitLimits: Set<RelayLimitKind>;
}

function makeFreshDayState(utcDay: string, isDefaultRelay: boolean): DayState {
  return {
    utcDay,
    isDefaultRelay,
    flushedRawMessages: 0,
    flushedRawAwakeSeconds: 0,
    flushedRawHooks: 0,
    latestRawMessages: 0,
    latestRawAwakeSeconds: 0,
    latestRawHooks: 0,
    excludedMessages: 0,
    excludedAwakeSeconds: 0,
    excludedHooks: 0,
    watermarkDirty: false,
    messageLimit: 0,
    awakeSecondsLimit: 0,
    hookLimit: undefined,
    eligibleLimited: false,
    eligibleRelayBusy: false,
    flushedLimited: false,
    flushedRelayBusy: false,
    crossedThresholds: new Set(),
    hitLimits: new Set(),
  };
}

function fromPersistedWatermark(watermark: PersistedRelayUsageWatermark): DayState {
  const flushedRawMessages = nonNegativeInt(watermark.flushedMessages);
  const flushedRawAwakeSeconds = nonNegativeInt(watermark.flushedAwakeSeconds);
  const flushedRawHooks = nonNegativeInt(watermark.flushedHooks);
  const excludedMessages = Math.min(flushedRawMessages, nonNegativeInt(watermark.excludedMessages));
  const excludedAwakeSeconds = Math.min(
    flushedRawAwakeSeconds,
    nonNegativeInt(watermark.excludedAwakeSeconds),
  );
  const excludedHooks = Math.min(flushedRawHooks, nonNegativeInt(watermark.excludedHooks));
  const hitLimits = new Set<RelayLimitKind>(watermark.hitLimits);
  return {
    utcDay: watermark.utcDay,
    isDefaultRelay: watermark.isDefaultRelay,
    flushedRawMessages,
    flushedRawAwakeSeconds,
    flushedRawHooks,
    latestRawMessages: flushedRawMessages,
    latestRawAwakeSeconds: flushedRawAwakeSeconds,
    latestRawHooks: flushedRawHooks,
    excludedMessages,
    excludedAwakeSeconds,
    excludedHooks,
    watermarkDirty: false,
    messageLimit: 0,
    awakeSecondsLimit: 0,
    hookLimit: undefined,
    eligibleLimited: watermark.flushedLimited,
    eligibleRelayBusy: watermark.flushedRelayBusy,
    flushedLimited: watermark.flushedLimited,
    flushedRelayBusy: watermark.flushedRelayBusy,
    crossedThresholds: new Set<RelayUsageThresholdPercent>(watermark.crossedThresholds),
    hitLimits,
  };
}

function toPersistedWatermark(state: DayState): PersistedRelayUsageWatermark {
  return {
    utcDay: state.utcDay,
    isDefaultRelay: state.isDefaultRelay,
    flushedMessages: state.flushedRawMessages,
    flushedAwakeSeconds: state.flushedRawAwakeSeconds,
    flushedHooks: state.flushedRawHooks,
    excludedMessages: state.excludedMessages,
    excludedAwakeSeconds: state.excludedAwakeSeconds,
    excludedHooks: state.excludedHooks,
    flushedLimited: state.flushedLimited,
    flushedRelayBusy: state.flushedRelayBusy,
    crossedThresholds: RELAY_USAGE_THRESHOLDS.filter((t) => state.crossedThresholds.has(t)),
    hitLimits: (["host_daily", "relay_busy", "hooks_daily"] as const).filter((k) =>
      state.hitLimits.has(k),
    ),
  };
}

export interface RelayUsageTelemetryOptions {
  readonly isDefaultRelay: boolean;
  /** Optional path for restart-safe daily dedup watermark (only written on flush when analytics consent is on). */
  readonly watermarkPath?: string;
  readonly interval?: Duration.Input;
}

export interface RelayUsageTelemetry {
  readonly observe: (usage: RelayUsageToday) => Effect.Effect<void>;
  /** Call when this server registers a fresh relay host identity so per-host counters start from zero. */
  readonly resetHost: Effect.Effect<void>;
  readonly flush: Effect.Effect<void>;
}

export const makeRelayUsageTelemetry = (
  options: RelayUsageTelemetryOptions,
): Effect.Effect<RelayUsageTelemetry, never, Scope.Scope> =>
  Effect.gen(function* () {
    const analytics = yield* Effect.serviceOption(AnalyticsService);
    const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
    const path = yield* Effect.serviceOption(Path.Path);
    const lock = yield* Semaphore.make(1);
    const { isDefaultRelay, watermarkPath } = options;

    let clearGeneration = 0;
    let state: DayState | null = null;

    const isAllowed = (): boolean => {
      if (Option.isNone(analytics)) return false;
      const consent = analytics.value.consent;
      return consent === undefined ? false : consent.isEnabledSync();
    };

    // Hydrate today's persisted watermark so clean mid-day restarts do not
    // double-count already-flushed frames or re-fire threshold/limit events.
    if (watermarkPath !== undefined && Option.isSome(fileSystem)) {
      const raw = yield* fileSystem.value
        .readFileString(watermarkPath)
        .pipe(Effect.orElseSucceed(() => null));
      if (raw !== null) {
        const parsed = decodeWatermark(raw);
        if (Option.isSome(parsed) && parsed.value.isDefaultRelay === isDefaultRelay) {
          state = fromPersistedWatermark(parsed.value);
        }
      }
    }

    const persistWatermark = (current: DayState, generation: number): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (
          watermarkPath === undefined ||
          Option.isNone(fileSystem) ||
          !isAllowed() ||
          clearGeneration !== generation
        ) {
          return Effect.void;
        }
        const fs = fileSystem.value;
        const payload = encodeWatermark(toPersistedWatermark(current));
        const tmpPath = `${watermarkPath}.tmp`;
        const ensureDir = Option.isSome(path)
          ? fs.makeDirectory(path.value.dirname(watermarkPath), { recursive: true })
          : Effect.void;
        return ensureDir.pipe(
          Effect.andThen(fs.writeFileString(tmpPath, payload)),
          Effect.andThen(fs.rename(tmpPath, watermarkPath)),
          Effect.ignore,
        );
      });

    const unsubscribe =
      Option.isSome(analytics) && analytics.value.consent !== undefined
        ? analytics.value.consent.onDisabled(() => {
            clearGeneration += 1;
            if (state !== null) {
              const pendingMessages = Math.max(
                0,
                state.latestRawMessages - state.flushedRawMessages,
              );
              const pendingAwakeSeconds = Math.max(
                0,
                state.latestRawAwakeSeconds - state.flushedRawAwakeSeconds,
              );
              const pendingHooks = Math.max(0, state.latestRawHooks - state.flushedRawHooks);
              if (pendingMessages > 0 || pendingAwakeSeconds > 0 || pendingHooks > 0) {
                state.excludedMessages += pendingMessages;
                state.excludedAwakeSeconds += pendingAwakeSeconds;
                state.excludedHooks += pendingHooks;
                state.flushedRawMessages = state.latestRawMessages;
                state.flushedRawAwakeSeconds = state.latestRawAwakeSeconds;
                state.flushedRawHooks = state.latestRawHooks;
                state.watermarkDirty = true;
              }
              state.eligibleLimited = state.flushedLimited;
              state.eligibleRelayBusy = state.flushedRelayBusy;
            }
          })
        : undefined;

    const flushUnlocked = Effect.gen(function* () {
      if (!isAllowed() || state === null || Option.isNone(analytics)) return;
      const generation = clearGeneration;
      const current = state;
      const messagesDelta = Math.max(0, current.latestRawMessages - current.flushedRawMessages);
      const awakeSecondsDelta = Math.max(
        0,
        current.latestRawAwakeSeconds - current.flushedRawAwakeSeconds,
      );
      const hooksDelta = Math.max(0, current.latestRawHooks - current.flushedRawHooks);

      if (messagesDelta === 0 && awakeSecondsDelta === 0 && hooksDelta === 0) {
        // Persist dedup and opted-out exclusion baselines on clean flush/shutdown
        // without emitting an empty event, so restarting after opting back in
        // cannot reconstruct discarded counts.
        if (current.watermarkDirty && isAllowed() && clearGeneration === generation) {
          current.watermarkDirty = false;
          yield* persistWatermark(current, generation);
        }
        return;
      }

      const eligibleMessagesTotal = Math.max(
        0,
        current.latestRawMessages - current.excludedMessages,
      );
      const eligibleAwakeSecondsTotal = Math.max(
        0,
        current.latestRawAwakeSeconds - current.excludedAwakeSeconds,
      );
      const eligibleHooksTotal = Math.max(0, current.latestRawHooks - current.excludedHooks);
      const usagePercent = relayUsagePercent(eligibleMessagesTotal, current.messageLimit);
      const usageBucket = relayUsageBucket(usagePercent, current.eligibleLimited);

      if (!isAllowed() || clearGeneration !== generation) return;
      yield* analytics.value.record(RELAY_USAGE_DAILY_EVENT, {
        utcDay: current.utcDay,
        isDefaultRelay: current.isDefaultRelay,
        messages: messagesDelta,
        messagesTotal: eligibleMessagesTotal,
        messageLimit: current.messageLimit,
        usagePercent,
        usageBucket,
        awakeSeconds: awakeSecondsDelta,
        awakeSecondsTotal: eligibleAwakeSecondsTotal,
        hooks: hooksDelta,
        hooksTotal: eligibleHooksTotal,
        ...(current.hookLimit !== undefined ? { hookLimit: current.hookLimit } : {}),
        limited: current.eligibleLimited,
        relayBusy: current.eligibleRelayBusy,
      });

      if (!isAllowed() || clearGeneration !== generation) return;
      current.flushedRawMessages = current.latestRawMessages;
      current.flushedRawAwakeSeconds = current.latestRawAwakeSeconds;
      current.flushedRawHooks = current.latestRawHooks;
      current.flushedLimited = current.eligibleLimited;
      current.flushedRelayBusy = current.eligibleRelayBusy;
      current.watermarkDirty = false;
      yield* persistWatermark(current, generation);
    });

    const resetHostUnlocked = Effect.gen(function* () {
      if (state === null) return;
      const generation = isAllowed() ? clearGeneration : null;
      if (generation !== null) {
        yield* flushUnlocked;
      }
      state.flushedRawMessages = 0;
      state.flushedRawAwakeSeconds = 0;
      state.flushedRawHooks = 0;
      state.latestRawMessages = 0;
      state.latestRawAwakeSeconds = 0;
      state.latestRawHooks = 0;
      state.excludedMessages = 0;
      state.excludedAwakeSeconds = 0;
      state.excludedHooks = 0;
      state.watermarkDirty = true;
      if (generation !== null && isAllowed() && clearGeneration === generation) {
        state.watermarkDirty = false;
        yield* persistWatermark(state, generation);
      }
    });

    const observeUnlocked = (
      usage: RelayUsageToday,
      capturedGeneration: number | null,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const utcDay = utcDayFromResetsAt(usage.resetsAt, DateTime.formatIso(now));
        const messages = nonNegativeInt(usage.messages);
        const messageLimit = nonNegativeInt(usage.messageLimit);
        const awakeSeconds = nonNegativeInt(usage.awakeSeconds);
        const awakeSecondsLimit = nonNegativeInt(usage.awakeSecondsLimit);
        const hooks = usage.hooks === undefined ? undefined : nonNegativeInt(usage.hooks);
        const hookLimit =
          usage.hookLimit === undefined ? undefined : nonNegativeInt(usage.hookLimit);
        const limited = usage.limited === true;
        const relayBusy = usage.relayBusy === true;

        // Never roll backwards onto an older UTC day (e.g. a delayed snapshot
        // from before midnight), which would wipe today's dedup state.
        if (state !== null && utcDay < state.utcDay) {
          return;
        }

        if (state === null || state.utcDay !== utcDay || state.isDefaultRelay !== isDefaultRelay) {
          if (state !== null) {
            yield* flushUnlocked;
          }
          state = makeFreshDayState(utcDay, isDefaultRelay);
        }

        const current = state;
        current.messageLimit = messageLimit;
        current.awakeSecondsLimit = awakeSecondsLimit;
        if (hookLimit !== undefined) current.hookLimit = hookLimit;

        // Counters for one host identity are monotonic across normal reconnects;
        // a small dip (such as uncommitted awakeSeconds dropped when a control
        // socket closes) must never reset baselines or double-count messages.
        const nextRawMessages = Math.max(current.latestRawMessages, messages);
        const nextRawAwakeSeconds = Math.max(current.latestRawAwakeSeconds, awakeSeconds);
        const nextRawHooks =
          hooks === undefined ? current.latestRawHooks : Math.max(current.latestRawHooks, hooks);

        const consentValid =
          capturedGeneration !== null &&
          isAllowed() &&
          clearGeneration === capturedGeneration &&
          Option.isSome(analytics);

        if (!consentValid) {
          // Exclude activity observed while opted out from future eligible
          // totals, percentages, and deltas without emitting or writing disk.
          const excludedMessagesDelta = nextRawMessages - current.latestRawMessages;
          const excludedAwakeDelta = nextRawAwakeSeconds - current.latestRawAwakeSeconds;
          const excludedHooksDelta = nextRawHooks - current.latestRawHooks;
          current.excludedMessages += excludedMessagesDelta;
          current.excludedAwakeSeconds += excludedAwakeDelta;
          current.excludedHooks += excludedHooksDelta;
          current.latestRawMessages = nextRawMessages;
          current.flushedRawMessages = nextRawMessages;
          current.latestRawAwakeSeconds = nextRawAwakeSeconds;
          current.flushedRawAwakeSeconds = nextRawAwakeSeconds;
          current.latestRawHooks = nextRawHooks;
          current.flushedRawHooks = nextRawHooks;
          if (limited) current.hitLimits.add("host_daily");
          if (relayBusy) current.hitLimits.add("relay_busy");
          if (
            hookLimit !== undefined &&
            hookLimit > 0 &&
            hooks !== undefined &&
            hooks >= hookLimit
          ) {
            current.hitLimits.add("hooks_daily");
          }
          if (
            excludedMessagesDelta > 0 ||
            excludedAwakeDelta > 0 ||
            excludedHooksDelta > 0 ||
            limited ||
            relayBusy
          ) {
            current.watermarkDirty = true;
          }
          return;
        }

        const generation = capturedGeneration;
        current.latestRawMessages = nextRawMessages;
        current.latestRawAwakeSeconds = nextRawAwakeSeconds;
        current.latestRawHooks = nextRawHooks;
        if (limited) current.eligibleLimited = true;
        if (relayBusy) current.eligibleRelayBusy = true;

        const eligibleMessages = Math.max(0, current.latestRawMessages - current.excludedMessages);
        const eligibleHooks =
          hooks === undefined
            ? undefined
            : Math.max(0, current.latestRawHooks - current.excludedHooks);
        const usagePercent = relayUsagePercent(eligibleMessages, messageLimit);

        if (messageLimit > 0) {
          for (const threshold of RELAY_USAGE_THRESHOLDS) {
            if (usagePercent < threshold || current.crossedThresholds.has(threshold)) continue;
            if (!isAllowed() || clearGeneration !== generation) return;
            current.crossedThresholds.add(threshold);
            current.watermarkDirty = true;
            yield* analytics.value.record(RELAY_USAGE_THRESHOLD_EVENT, {
              utcDay: current.utcDay,
              isDefaultRelay: current.isDefaultRelay,
              thresholdPercent: threshold,
              messages: eligibleMessages,
              messageLimit,
              usagePercent,
            });
          }
        }

        const recordLimitHit = (
          limitKind: RelayLimitKind,
          extra?: Readonly<Record<string, unknown>>,
        ) =>
          Effect.gen(function* () {
            if (current.hitLimits.has(limitKind)) return;
            if (!isAllowed() || clearGeneration !== generation) return;
            current.hitLimits.add(limitKind);
            current.watermarkDirty = true;
            yield* analytics.value.record(RELAY_LIMIT_HIT_EVENT, {
              utcDay: current.utcDay,
              isDefaultRelay: current.isDefaultRelay,
              limitKind,
              messages: eligibleMessages,
              messageLimit,
              usagePercent,
              ...(eligibleHooks !== undefined ? { hooks: eligibleHooks } : {}),
              ...(hookLimit !== undefined ? { hookLimit } : {}),
              ...extra,
            });
          });

        if (limited) {
          yield* recordLimitHit("host_daily", {
            limitReason: relayHostLimitReason({
              messages,
              messageLimit,
              awakeSeconds,
              awakeSecondsLimit,
            }),
          });
        }
        if (relayBusy) {
          yield* recordLimitHit("relay_busy");
        }
        if (hookLimit !== undefined && hookLimit > 0 && hooks !== undefined && hooks >= hookLimit) {
          yield* recordLimitHit("hooks_daily");
        }
      });

    const flush = lock.withPermits(1)(flushUnlocked);
    const resetHost = lock.withPermits(1)(resetHostUnlocked);
    // Capture consent synchronously at receipt so an observation queued while
    // opted out (or before a disable toggle) cannot run as opted-in later.
    const observe = (usage: RelayUsageToday) =>
      Effect.suspend(() => {
        const capturedGeneration = isAllowed() ? clearGeneration : null;
        return lock.withPermits(1)(observeUnlocked(usage, capturedGeneration));
      });

    const interval = options.interval ?? Duration.days(1);
    yield* flush.pipe(Effect.delay(interval), Effect.forever, Effect.forkScoped);
    if (unsubscribe !== undefined) {
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
    }
    yield* Effect.addFinalizer(() => flush);

    return {
      observe,
      resetHost,
      flush,
    } satisfies RelayUsageTelemetry;
  });
