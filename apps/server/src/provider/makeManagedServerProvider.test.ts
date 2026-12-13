import { describe, it, assert } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@threadlines/contracts";
import { createModelCapabilities } from "@threadlines/shared/model";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { mergeProviderSnapshot } from "./Layers/ProviderRegistry.ts";
import { makeManagedServerProvider } from "./makeManagedServerProvider.ts";
import type { ProviderMaintenanceCapabilities } from "./providerMaintenance.ts";

const emptyCapabilities = createModelCapabilities({ optionDescriptors: [] });
const fastModeCapabilities = createModelCapabilities({
  optionDescriptors: [
    {
      id: "fastMode",
      label: "Fast Mode",
      type: "boolean",
    },
  ],
});

interface TestSettings {
  readonly enabled: boolean;
}

const maintenanceCapabilities = {
  provider: ProviderDriverKind.make("codex"),
  packageName: "@openai/codex",
  update: {
    command: "npm install -g @openai/codex@latest",

    executable: "npm",

    args: ["install", "-g", "@openai/codex@latest"],

    lockKey: "npm-global",
  },
  install: null,
  manualUpdateCommand: null,
  advisoryMessage: null,
} as const;

const initialSnapshot: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "warning",
  auth: { status: "unknown" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  message: "Checking provider availability...",
  models: [],
  slashCommands: [],
  skills: [],
};

const refreshedSnapshot: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:01.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

const enrichedSnapshot: ServerProvider = {
  ...refreshedSnapshot,
  checkedAt: "2026-04-10T00:00:02.000Z",
  models: [
    {
      slug: "composer-2",
      name: "Composer 2",
      isCustom: false,
      capabilities: fastModeCapabilities,
    },
  ],
};

const refreshedSnapshotSecond: ServerProvider = {
  ...refreshedSnapshot,
  checkedAt: "2026-04-10T00:00:03.000Z",
  message: "Refreshed provider availability again.",
};

const timedOutSnapshot: ServerProvider = {
  ...initialSnapshot,
  checkedAt: "2026-04-10T00:00:01.000Z",
  message: "Provider status check timed out.",
  statusReason: "provider_probe_timeout",
};

const enrichedSnapshotSecond: ServerProvider = {
  ...refreshedSnapshotSecond,
  checkedAt: "2026-04-10T00:00:04.000Z",
  models: [
    {
      slug: "gpt-5.4",
      name: "GPT-5.4",
      isCustom: false,
      capabilities: emptyCapabilities,
    },
  ],
};

describe("makeManagedServerProvider", () => {
  it.effect("exposes the installation manager discovered during refresh", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let capabilities: ProviderMaintenanceCapabilities = maintenanceCapabilities;
        const provider = yield* makeManagedServerProvider<TestSettings>({
          get maintenanceCapabilities() {
            return capabilities;
          },
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.never,
          haveSettingsChanged: () => false,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Effect.sync(() => {
            capabilities = {
              ...maintenanceCapabilities,
              update: { ...maintenanceCapabilities.update, command: "native update" },
            };
            return refreshedSnapshot;
          }),
        });
        yield* provider.refresh;
        assert.strictEqual(provider.maintenanceCapabilities.update?.command, "native update");
      }),
    ),
  );
  it.effect(
    "runs the initial provider check in the background and streams the refreshed snapshot",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const checkCalls = yield* Ref.make(0);
          const releaseCheck = yield* Deferred.make<void>();
          const provider = yield* makeManagedServerProvider<TestSettings>({
            maintenanceCapabilities,
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Ref.update(checkCalls, (count) => count + 1).pipe(
              Effect.flatMap(() => Deferred.await(releaseCheck)),
              Effect.as(refreshedSnapshot),
            ),
            refreshInterval: "1 hour",
          });

          const initial = yield* provider.getSnapshot;
          assert.deepStrictEqual(initial, initialSnapshot);

          const updatesFiber = yield* Stream.take(provider.streamChanges, 1).pipe(
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          assert.strictEqual(yield* Ref.get(checkCalls), 1);

          yield* Deferred.succeed(releaseCheck, undefined);

          const updates = Array.from(yield* Fiber.join(updatesFiber));
          const latest = yield* provider.getSnapshot;

          assert.deepStrictEqual(updates, [refreshedSnapshot]);
          assert.deepStrictEqual(latest, refreshedSnapshot);
          assert.strictEqual(yield* Ref.get(checkCalls), 1);
        }),
      ),
  );

  it.effect("reruns the provider check when streamed settings change", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const settingsRef = yield* Ref.make<TestSettings>({ enabled: true });
        const settingsChanges = yield* PubSub.unbounded<TestSettings>();
        const checkCalls = yield* Ref.make(0);
        const releaseInitialCheck = yield* Deferred.make<void>();
        const releaseSettingsCheck = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          maintenanceCapabilities,
          getSettings: Ref.get(settingsRef),
          streamSettings: Stream.fromPubSub(settingsChanges),
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Deferred.await(releaseInitialCheck).pipe(Effect.as(refreshedSnapshot))
                : Deferred.await(releaseSettingsCheck).pipe(Effect.as(refreshedSnapshotSecond)),
            ),
          ),
          refreshInterval: "1 hour",
        });

        const updatesFiber = yield* Stream.take(provider.streamChanges, 2).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        yield* Deferred.succeed(releaseInitialCheck, undefined);
        yield* Ref.set(settingsRef, { enabled: false });
        yield* PubSub.publish(settingsChanges, { enabled: false });
        yield* Deferred.succeed(releaseSettingsCheck, undefined);

        const updates = Array.from(yield* Fiber.join(updatesFiber));
        const latest = yield* provider.getSnapshot;

        assert.deepStrictEqual(updates, [refreshedSnapshot, refreshedSnapshotSecond]);
        assert.deepStrictEqual(latest, refreshedSnapshotSecond);
        assert.strictEqual(yield* Ref.get(checkCalls), 2);
      }),
    ),
  );

  it.effect("quietly retries a recoverable timeout before the normal refresh interval", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const checkCalls = yield* Ref.make(0);
        const releaseInitialCheck = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          maintenanceCapabilities,
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Deferred.await(releaseInitialCheck).pipe(Effect.as(timedOutSnapshot))
                : Effect.succeed(refreshedSnapshot),
            ),
          ),
          refreshInterval: "1 hour",
          shouldRetrySnapshot: (snapshot) => snapshot.statusReason === "provider_probe_timeout",
          retryDelay: "1 minute",
        });

        const updatesFiber = yield* Stream.take(provider.streamChanges, 2).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        assert.strictEqual(yield* Ref.get(checkCalls), 1);

        yield* Deferred.succeed(releaseInitialCheck, undefined);
        yield* TestClock.adjust("1 minute");
        yield* Effect.yieldNow;

        const updates = Array.from(yield* Fiber.join(updatesFiber));
        const latest = yield* provider.getSnapshot;

        assert.deepStrictEqual(updates, [timedOutSnapshot, refreshedSnapshot]);
        assert.deepStrictEqual(latest, refreshedSnapshot);
        assert.strictEqual(yield* Ref.get(checkCalls), 2);
      }),
    ),
  );

  it.effect("runs the lighter scheduled check on the interval and the full one when asked", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const calls = yield* Ref.make<ReadonlyArray<string>>([]);
        const record = (kind: string) =>
          Ref.update(calls, (current) => [...current, kind]).pipe(Effect.as(refreshedSnapshot));
        const provider = yield* makeManagedServerProvider<TestSettings>({
          maintenanceCapabilities,
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: record("full"),
          scheduledCheckProvider: record("scheduled"),
          refreshInterval: "5 minutes",
        });
        yield* Effect.yieldNow;

        yield* TestClock.adjust("5 minutes");
        yield* Effect.yieldNow;
        yield* provider.refresh;

        // Startup and a refresh someone asked for are full; the interval is not.
        assert.deepStrictEqual(yield* Ref.get(calls), ["full", "scheduled", "full"]);
      }),
    ),
  );

  it.effect("publishes newly observed quota times without discarding or repeating enrichment", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const start = refreshedSnapshot.checkedAt;
        yield* TestClock.setTime(Date.parse(start));
        const window = { usedPercent: 25, remainingPercent: 75 };
        let planAt = start;
        let weeklyAt = start;
        let enrichments = 0;
        const provider = yield* makeManagedServerProvider<TestSettings>({
          maintenanceCapabilities,
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: () => false,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Effect.gen(function* () {
            const checkedAt = DateTime.formatIso(yield* DateTime.now);
            return {
              ...refreshedSnapshot,
              checkedAt,
              accountUsage: {
                source: "codex-rate-limits" as const,
                checkedAt: planAt,
                tokenUsage: { checkedAt, dailyBuckets: [], summary: {} },
                limits: [
                  {
                    primary: { ...window, checkedAt: planAt },
                    secondary: { ...window, checkedAt: weeklyAt },
                    scoped: [{ ...window, checkedAt: start, scopeLabel: "Other model" }],
                  },
                ],
              },
            };
          }),
          enrichSnapshot: ({ updateSnapshot }) => {
            enrichments += 1;
            return updateSnapshot((current) => ({ ...current, models: enrichedSnapshot.models }));
          },
          refreshInterval: "5 minutes",
        });
        yield* provider.streamSnapshots!.pipe(
          Stream.filter((snapshot) => snapshot.models.length > 0),
          Stream.runHead,
        );
        const boot = yield* provider.getSnapshot;
        const changes = yield* Ref.make<ServerProvider[]>([]);
        yield* provider.streamChanges.pipe(
          Stream.runForEach((snapshot) => Ref.update(changes, (all) => [...all, snapshot])),
          Effect.forkChild,
        );
        // A new provider check and token calendar cannot refresh cached plan limits.
        yield* TestClock.adjust("5 minutes");
        assert.strictEqual(yield* provider.getSnapshot, boot);
        planAt = new Date(Date.parse(start) + 10 * 60_000).toISOString();
        yield* TestClock.adjust("5 minutes");
        const fresh = yield* provider.getSnapshot;
        assert.strictEqual(fresh.accountUsage?.checkedAt, planAt);
        assert.strictEqual(fresh.accountUsage?.limits[0]?.primary?.checkedAt, planAt);
        assert.strictEqual(fresh.accountUsage?.limits[0]?.secondary?.checkedAt, start);
        assert.strictEqual(fresh.accountUsage?.limits[0]?.scoped?.[0]?.checkedAt, start);
        assert.deepStrictEqual(fresh.models, enrichedSnapshot.models);
        assert.ok(fresh.checkedAt > boot.checkedAt);

        weeklyAt = new Date(Date.parse(start) + 15 * 60_000).toISOString();
        yield* TestClock.adjust("5 minutes");
        const weekly = yield* provider.getSnapshot;
        assert.strictEqual(weekly.accountUsage?.checkedAt, planAt);
        assert.strictEqual(weekly.accountUsage?.limits[0]?.secondary?.checkedAt, weeklyAt);
        yield* TestClock.adjust("5 minutes");
        assert.strictEqual(yield* provider.getSnapshot, weekly);
        assert.deepStrictEqual(yield* Ref.get(changes), [fresh, weekly]);
        assert.strictEqual(enrichments, 1);

        // Neither a cached window nor a cached plan can undo a newer reading.
        weeklyAt = start;
        yield* TestClock.adjust("5 minutes");
        assert.strictEqual(yield* provider.getSnapshot, weekly);
        planAt = start;
        yield* TestClock.adjust("35 minutes");
        assert.strictEqual(yield* provider.getSnapshot, weekly);
        assert.deepStrictEqual(yield* Ref.get(changes), [fresh, weekly]);
        assert.strictEqual(enrichments, 2);
      }),
    ),
  );

  it.effect("streams supplemental snapshot updates after the base provider check completes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const releaseEnrichment = yield* Deferred.make<void>();
        const releaseCheck = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          maintenanceCapabilities,
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Deferred.await(releaseCheck).pipe(Effect.as(refreshedSnapshot)),
          enrichSnapshot: ({ publishSnapshot }) =>
            Deferred.await(releaseEnrichment).pipe(
              Effect.flatMap(() => publishSnapshot(enrichedSnapshot)),
            ),
          refreshInterval: "1 hour",
        });

        const updatesFiber = yield* Stream.take(provider.streamChanges, 2).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        yield* Deferred.succeed(releaseCheck, undefined);

        yield* Deferred.succeed(releaseEnrichment, undefined);

        const updates = Array.from(yield* Fiber.join(updatesFiber));
        const latest = yield* provider.getSnapshot;

        assert.deepStrictEqual(updates, [refreshedSnapshot, enrichedSnapshot]);
        assert.deepStrictEqual(latest, enrichedSnapshot);
      }),
    ),
  );

  it.effect(
    "dates an enrichment after its check, so the plain snapshot arriving last can't undo it",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // A missing CLI's install offer is folded in at the check's own time.
          const withInstallOffer: ServerProvider = {
            ...refreshedSnapshot,
            message: "Install offered.",
          };
          const releaseCheck = yield* Deferred.make<void>();
          const provider = yield* makeManagedServerProvider<TestSettings>({
            maintenanceCapabilities,
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Deferred.await(releaseCheck).pipe(Effect.as(refreshedSnapshot)),
            enrichSnapshot: ({ publishSnapshot }) => publishSnapshot(withInstallOffer),
            refreshInterval: "1 hour",
          });
          const updatesFiber = yield* Stream.take(provider.streamChanges, 2).pipe(
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          yield* Deferred.succeed(releaseCheck, undefined);
          const [plain, enriched] = Array.from(yield* Fiber.join(updatesFiber));
          assert.ok(enriched!.checkedAt > plain!.checkedAt);
          // The registry reads a new instance and streams it at once; the plain
          // copy may be merged second.
          assert.strictEqual(mergeProviderSnapshot(enriched, plain!).message, "Install offered.");
        }),
      ),
  );

  it.effect("opens a late subscriber on the newest snapshot, then the changes after it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        // The check and its enrichment finish before anyone follows the provider.
        const provider = yield* makeManagedServerProvider<TestSettings>({
          maintenanceCapabilities,
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Effect.succeed(refreshedSnapshot),
          enrichSnapshot: ({ publishSnapshot }) => publishSnapshot(enrichedSnapshot),
          refreshInterval: "1 hour",
        });
        while ((yield* provider.getSnapshot).models !== enrichedSnapshot.models) {
          yield* Effect.yieldNow;
        }
        const followed = yield* Stream.take(provider.streamSnapshots!, 2).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* provider.patchSnapshot((current) => ({ ...current, message: "patched" }));
        const [opened, changed] = Array.from(yield* Fiber.join(followed));
        assert.deepStrictEqual(opened, enrichedSnapshot);
        assert.strictEqual(changed!.message, "patched");
      }),
    ),
  );

  it.effect("ignores stale enrichment callbacks after a newer refresh advances generation", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const publishCallbacks: Array<(snapshot: ServerProvider) => Effect.Effect<void>> = [];
        const refreshCount = yield* Ref.make(0);
        const firstCallbackReady = yield* Deferred.make<void>();
        const secondCallbackReady = yield* Deferred.make<void>();
        const allowFirstRefresh = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          maintenanceCapabilities,
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(refreshCount, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Deferred.await(allowFirstRefresh).pipe(Effect.as(refreshedSnapshot))
                : Effect.succeed(refreshedSnapshotSecond),
            ),
          ),
          enrichSnapshot: ({ publishSnapshot }) =>
            Effect.gen(function* () {
              publishCallbacks.push(publishSnapshot);
              if (publishCallbacks.length === 1) {
                yield* Deferred.succeed(firstCallbackReady, undefined).pipe(Effect.ignore);
              } else if (publishCallbacks.length === 2) {
                yield* Deferred.succeed(secondCallbackReady, undefined).pipe(Effect.ignore);
              }
            }),
          refreshInterval: "1 hour",
        });

        const updatesFiber = yield* Stream.take(provider.streamChanges, 3).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        yield* Deferred.succeed(allowFirstRefresh, undefined);
        yield* Deferred.await(firstCallbackReady);

        yield* provider.refresh;
        yield* Deferred.await(secondCallbackReady);

        yield* publishCallbacks[0]!(enrichedSnapshot);
        yield* publishCallbacks[1]!(enrichedSnapshotSecond);

        const updates = Array.from(yield* Fiber.join(updatesFiber));
        const latest = yield* provider.getSnapshot;

        assert.deepStrictEqual(updates, [
          refreshedSnapshot,
          refreshedSnapshotSecond,
          enrichedSnapshotSecond,
        ]);
        assert.deepStrictEqual(latest, enrichedSnapshotSecond);
      }),
    ),
  );

  it.effect("keeps a patch that lands while a check or its enrichment is running", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const releaseCheck = yield* Deferred.make<void>();
        const releaseEnrichment = yield* Deferred.make<void>();
        const usage = (usedPercent: number): NonNullable<ServerProvider["accountUsage"]> => ({
          source: "claude-oauth-usage",
          checkedAt: "2026-04-10T00:00:00.000Z",
          limits: [
            { limitId: "claude", primary: { usedPercent, remainingPercent: 100 - usedPercent } },
          ],
        });
        const provider = yield* makeManagedServerProvider<TestSettings>({
          maintenanceCapabilities,
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Deferred.await(releaseCheck).pipe(Effect.as(refreshedSnapshot)),
          // The check itself read no usage: what the snapshot already holds stands.
          reconcileSnapshot: (previous, next) =>
            previous.accountUsage ? { ...next, accountUsage: previous.accountUsage } : next,
          enrichSnapshot: ({ updateSnapshot }) =>
            Deferred.await(releaseEnrichment).pipe(
              Effect.flatMap(() =>
                updateSnapshot((current) => ({ ...current, message: "enriched" })),
              ),
            ),
          refreshInterval: "1 hour",
        });
        const settled = yield* Stream.take(provider.streamChanges, 4).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        // Lands while the check is still running.
        yield* provider.patchSnapshot((current) => ({ ...current, accountUsage: usage(10) }));
        yield* Deferred.succeed(releaseCheck, undefined);
        while ((yield* provider.getSnapshot).version === null) yield* Effect.yieldNow;
        // Lands while the enrichment that started from the checked snapshot runs.
        yield* provider.patchSnapshot((current) => ({ ...current, accountUsage: usage(20) }));
        yield* Deferred.succeed(releaseEnrichment, undefined);
        const updates = Array.from(yield* Fiber.join(settled));

        assert.deepStrictEqual(updates[1], { ...refreshedSnapshot, accountUsage: usage(10) });
        const latest = yield* provider.getSnapshot;
        // Dated after the check it enriched (see the test above).
        assert.ok(latest.checkedAt > refreshedSnapshot.checkedAt);
        assert.deepStrictEqual(latest, {
          ...refreshedSnapshot,
          accountUsage: usage(20),
          message: "enriched",
          checkedAt: latest.checkedAt,
        });
      }),
    ),
  );
});
