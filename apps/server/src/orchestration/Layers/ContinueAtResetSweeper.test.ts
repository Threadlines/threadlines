import {
  type OrchestrationCommand,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
  type UsageSwitchMode,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  ProjectionThreadSessionRepository,
  type ProjectionThreadContinueAtReset,
  type ProjectionThreadSession,
} from "../../persistence/Services/ProjectionThreadSessions.ts";
import { SystemWake } from "../../power/Services/SystemWake.ts";
import { ProviderRegistry } from "../../provider/Services/ProviderRegistry.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { AnalyticsService } from "../../telemetry/Services/AnalyticsService.ts";
import { OrchestrationCommandInvariantError } from "../Errors.ts";
import { ContinueAtResetSweeper } from "../Services/ContinueAtResetSweeper.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { makeContinueAtResetSweeperLive } from "./ContinueAtResetSweeper.ts";

const INSTANCE_ID = ProviderInstanceId.make("claudeAgent");
const PEER_ID = ProviderInstanceId.make("claude-other");
const THREAD_ID = ThreadId.make("thread-waiting");
const HOUR_MS = 60 * 60 * 1_000;
const NOW_MS = Date.now();
/** When the weekly limit the thread waits on resets. */
const WEEKLY_RESET_MS = NOW_MS + 40 * HOUR_MS;

function isoAt(ms: number): string {
  return new Date(ms).toISOString();
}

/**
 * Claude as a usage reading taken `readAgoMs` ago shows it: the plan's
 * session and weekly windows, and one model's own weekly window.
 */
function claude(input: {
  readonly sessionUsedPercent?: number;
  /** Null: the reading leaves the model's window out. */
  readonly modelUsedPercent: number | null;
  readonly readAgoMs: number;
}) {
  const window = (usedPercent: number, resetsAtMs: number, windowDurationMins: number) => ({
    usedPercent,
    remainingPercent: 100 - usedPercent,
    resetsAt: Math.round(resetsAtMs / 1_000),
    windowDurationMins,
    checkedAt: isoAt(NOW_MS - input.readAgoMs),
  });
  return {
    instanceId: INSTANCE_ID,
    driver: ProviderDriverKind.make("claudeAgent"),
    continuation: { groupKey: "shared" },
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: [],
    accountUsage: {
      source: "claude-oauth-usage",
      checkedAt: isoAt(NOW_MS - input.readAgoMs),
      limits: [
        {
          limitId: "claude",
          primary: window(input.sessionUsedPercent ?? 20, NOW_MS + 2 * HOUR_MS, 5 * 60),
          secondary: window(56, WEEKLY_RESET_MS, 7 * 24 * 60),
          scoped:
            input.modelUsedPercent === null
              ? []
              : [
                  {
                    scopeLabel: "Fable",
                    ...window(input.modelUsedPercent, WEEKLY_RESET_MS, 7 * 24 * 60),
                  },
                ],
        },
      ],
    },
  } as unknown as ServerProvider;
}

/** Initial snapshots know which history they share before they know login or usage. */
function probing(instanceId: ProviderInstanceId): ServerProvider {
  return {
    ...claude({ modelUsedPercent: null, readAgoMs: 0 }),
    instanceId,
    status: "warning",
    statusReason: "provider_probe_pending",
    installed: false,
    auth: { status: "unknown" },
  };
}

/**
 * Antigravity as a reading taken `readAgoMs` ago shows it: limits that each
 * cover one family of models, Gemini's weekly and the Claude & GPT pool's.
 */
function antigravity(input: {
  readonly geminiUsedPercent: number;
  readonly sharedUsedPercent: number;
  /** When the Claude & GPT pool resets; by default with Gemini's week. */
  readonly sharedResetMs?: number;
  readonly readAgoMs: number;
}) {
  const family = (
    scopeLabel: string,
    scopeModels: Array<string>,
    usedPercent: number,
    resetsAt = WEEKLY_RESET_MS,
  ) => ({
    scopeLabel,
    scopeModels,
    usedPercent,
    remainingPercent: 100 - usedPercent,
    resetsAt,
    windowDurationMins: 7 * 24 * 60,
    checkedAt: isoAt(NOW_MS - input.readAgoMs),
  });
  return {
    instanceId: INSTANCE_ID,
    driver: ProviderDriverKind.make("antigravity"),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: [],
    accountUsage: {
      source: "grok-billing",
      checkedAt: isoAt(NOW_MS - input.readAgoMs),
      limits: [
        {
          limitId: "antigravity",
          scoped: [
            family("Gemini", ["Gemini"], input.geminiUsedPercent),
            family("Claude & GPT", ["Claude", "GPT"], input.sharedUsedPercent, input.sharedResetMs),
          ],
        },
      ],
    },
  } as unknown as ServerProvider;
}

describe("ContinueAtResetSweeper", () => {
  let runtime: ManagedRuntime.ManagedRuntime<ContinueAtResetSweeper, unknown> | null = null;

  afterEach(async () => {
    await runtime?.dispose();
    runtime = null;
  });

  /**
   * One thread waiting on the weekly limit, by default 40 hours from reset. `held`
   * is the reading the server has; `fresh` is what a check made now returns.
   */
  async function createHarness(
    initial: ServerProvider,
    options?: {
      readonly continueFails?: boolean;
      readonly switchAccount?: UsageSwitchMode;
      readonly resetDue?: boolean;
      readonly enrolled?: readonly ProviderInstanceId[];
      readonly backups?: readonly ProviderInstanceId[];
      readonly postponeOnFire?: boolean;
    },
  ) {
    const readings = { held: initial, fresh: initial };
    const peers: ServerProvider[] = [];
    const waiting: Array<ProjectionThreadContinueAtReset> = [
      {
        threadId: THREAD_ID,
        lastErrorAt: isoAt(NOW_MS - HOUR_MS),
        providerInstanceId: INSTANCE_ID,
        continueAtReset: options?.switchAccount
          ? {
              resetsAt: isoAt(WEEKLY_RESET_MS),
              at: isoAt(NOW_MS - 1),
              accountSwitch: options.switchAccount,
            }
          : options?.resetDue
            ? { resetsAt: isoAt(NOW_MS - 60_000), at: isoAt(NOW_MS) }
            : { resetsAt: isoAt(WEEKLY_RESET_MS), at: isoAt(WEEKLY_RESET_MS + 60_000) },
      },
    ];
    const dispatched: Array<OrchestrationCommand> = [];
    const sessionReads: ThreadId[] = [];
    const reported: string[] = [];
    const logger = Logger.make(({ message }) => {
      const event = Array.isArray(message) ? message[0] : message;
      if (typeof event === "string" && event.startsWith("thread.continue-at-reset.continued")) {
        reported.push(event);
      }
    });
    const layer = makeContinueAtResetSweeperLive({ continueSpacing: 0 }).pipe(
      Layer.provide(
        Layer.mock(ProjectionThreadSessionRepository)({
          listContinueAtReset: () => Effect.sync(() => [...waiting]),
          getByThreadId: ({ threadId }) =>
            Effect.sync(() => {
              sessionReads.push(threadId);
              const row = waiting.find((entry) => entry.threadId === threadId);
              if (!row) return Option.none();
              return Option.some<ProjectionThreadSession>({
                ...row,
                status: "error",
                providerName: "claudeAgent",
                providerSessionId: null,
                providerThreadId: null,
                runtimeMode: "full-access",
                checkoutCwd: null,
                activeTurnId: null,
                pendingBackgroundTaskCount: 0,
                awaitedBackgroundTaskCount: 0,
                awaitedBackgroundTasks: [],
                leftRunningTasks: [],
                otherAgentsLeftRunningTasks: [],
                lastError: "Usage limit",
                updatedAt: row.lastErrorAt,
              });
            }),
        }),
      ),
      Layer.provide(
        Layer.mock(ProviderRegistry)({
          getProviders: Effect.sync(() => [readings.held, ...peers]),
          refreshInstance: () =>
            Effect.sync(() => {
              readings.held = readings.fresh;
              return [readings.held];
            }),
        }),
      ),
      Layer.provide(
        ServerSettingsService.layerTest({
          usageSwitchAccounts: (options?.enrolled ?? [INSTANCE_ID, PEER_ID]).map((instanceId) => ({
            instanceId,
          })),
          usageSwitchBackups: (options?.backups ?? []).map((instanceId) => ({
            instanceId,
            model: "backup-model",
          })),
        }),
      ),
      Layer.provide(
        Layer.mock(OrchestrationEngineService)({
          dispatch: (command) =>
            Effect.suspend(() => {
              dispatched.push(command);
              if (options?.continueFails === true) {
                return Effect.fail(
                  new OrchestrationCommandInvariantError({
                    commandType: command.type,
                    detail: "test dispatch failure",
                  }),
                );
              }
              if (command.type === "thread.continue-at-reset.fire") {
                if (options?.postponeOnFire) {
                  waiting[0] = {
                    ...waiting[0]!,
                    continueAtReset: {
                      resetsAt: isoAt(WEEKLY_RESET_MS),
                      at: isoAt(WEEKLY_RESET_MS + HOUR_MS),
                    },
                  };
                } else {
                  waiting.length = 0;
                }
              }
              return Effect.succeed({ sequence: dispatched.length });
            }),
        }),
      ),
      Layer.provide(Layer.succeed(SystemWake, SystemWake.of({ fullyAwake: Effect.succeed(true) }))),
      Layer.provide(
        Layer.mock(AnalyticsService)({
          record: (event) =>
            Effect.sync(() => {
              reported.push(event);
            }),
        }),
      ),
      Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
      Layer.provideMerge(
        Layer.effectDiscard(TestClock.setTime(NOW_MS)).pipe(Layer.provideMerge(TestClock.layer())),
      ),
    );
    runtime = ManagedRuntime.make(layer);
    const sweeper = await runtime.runPromise(Effect.service(ContinueAtResetSweeper));
    const sweep = () => runtime!.runPromise(sweeper.sweepNow());
    /** A new reading arrives, as the periodic check brings one. */
    const read = (provider: ServerProvider) => {
      readings.held = provider;
      readings.fresh = provider;
    };
    return { readings, dispatched, sweep, read, peers, reported, sessionReads };
  }

  it.each(["scheduled", "early", "switch fallback", "backup's"])(
    "does not report a continuation when a %s attempt leaves the same failure waiting",
    async (kind) => {
      const early = kind === "early";
      const { dispatched, sweep, read, reported, sessionReads } = await createHarness(
        claude({ modelUsedPercent: early ? 100 : 1, readAgoMs: HOUR_MS }),
        {
          resetDue: kind === "scheduled" || kind === "backup's",
          ...(kind === "switch fallback" ? { switchAccount: "orReset" as const } : {}),
          ...(kind === "backup's" ? { enrolled: [PEER_ID], backups: [INSTANCE_ID] } : {}),
          postponeOnFire: true,
        },
      );
      if (early) {
        expect(await sweep()).toBe(0);
        read(claude({ modelUsedPercent: 1, readAgoMs: 0 }));
      }
      expect(await sweep()).toBe(0);
      expect(dispatched).toMatchObject([{ type: "thread.continue-at-reset.fire" }]);
      expect(reported).toEqual([]);
      expect(sessionReads).toEqual([THREAD_ID]);
    },
  );

  it("reports an unenrolled reset without rereading the session", async () => {
    const { sweep, reported, sessionReads } = await createHarness(
      claude({ modelUsedPercent: 1, readAgoMs: 0 }),
      { resetDue: true, enrolled: [PEER_ID] },
    );
    expect(await sweep()).toBe(1);
    expect(sessionReads).toEqual([]);
    expect(reported).toEqual([
      "thread.continue-at-reset.continued",
      "provider.turn.usage_limit_continued",
    ]);
  });

  it("uses the failure's switch receipt despite the spent limit and unrelated probes", async () => {
    const { dispatched, sweep, peers } = await createHarness(
      claude({ modelUsedPercent: 100, sessionUsedPercent: 100, readAgoMs: 0 }),
      { switchAccount: "only" },
    );
    peers.push(probing(ProviderInstanceId.make("unenrolled")), {
      ...probing(PEER_ID),
      continuation: { groupKey: "other-history" },
    });
    expect(await sweep()).toBe(1);
    expect(dispatched).toMatchObject([
      {
        type: "thread.continue-at-reset.fire",
        threadId: THREAD_ID,
        commandId: `server:usage-switch:${THREAD_ID}:${isoAt(NOW_MS - HOUR_MS)}`,
      },
    ]);
  });

  it("fires the pending switch on the next pass after the source probe finishes", async () => {
    const { dispatched, sweep, peers, read } = await createHarness(probing(INSTANCE_ID), {
      switchAccount: "only",
    });
    peers.push({ ...claude({ modelUsedPercent: 1, readAgoMs: 0 }), instanceId: PEER_ID });
    expect(await sweep()).toBe(0);
    expect(dispatched).toEqual([]);
    await runtime!.runPromise(TestClock.adjust("30 seconds"));
    read(claude({ modelUsedPercent: 100, readAgoMs: 0 }));
    expect(await sweep()).toBe(1);
    expect(dispatched).toMatchObject([{ type: "thread.continue-at-reset.fire" }]);
  });

  it("keeps a due reset while the only enrolled account is still probing", async () => {
    const { dispatched, sweep, read } = await createHarness(probing(INSTANCE_ID), {
      resetDue: true,
      enrolled: [INSTANCE_ID],
    });
    expect(await sweep()).toBe(0);
    expect(dispatched).toEqual([]);
    await runtime!.runPromise(TestClock.adjust("30 seconds"));
    read(claude({ modelUsedPercent: 1, readAgoMs: 0 }));
    expect(await sweep()).toBe(1);
    expect(dispatched).toMatchObject([
      {
        type: "thread.continue-at-reset.fire",
        commandId: `server:continue-at-reset:${THREAD_ID}:${isoAt(NOW_MS - HOUR_MS)}:${isoAt(NOW_MS)}`,
      },
    ]);
  });

  it("leaves a due reset for the next sweep if an enrolled peer is still probing", async () => {
    const { dispatched, sweep, peers } = await createHarness(
      claude({ modelUsedPercent: 1, readAgoMs: 0 }),
      { resetDue: true },
    );
    peers.push(probing(PEER_ID));
    expect(await sweep()).toBe(0);
    expect(dispatched).toEqual([]);
    await runtime!.runPromise(TestClock.adjust("30 seconds"));
    peers[0] = { ...claude({ modelUsedPercent: 1, readAgoMs: 0 }), instanceId: PEER_ID };
    expect(await sweep()).toBe(1);
    expect(dispatched).toMatchObject([{ type: "thread.continue-at-reset.fire" }]);
  });

  it.each([
    { wait: { switchAccount: "only" }, name: "holds a due switch", continued: 0 },
    { wait: { resetDue: true }, name: "does not hold a due reset", continued: 1 },
  ] as const)("$name while a listed backup is still probing", async ({ wait, continued }) => {
    const { sweep, peers } = await createHarness(claude({ modelUsedPercent: 1, readAgoMs: 0 }), {
      ...wait,
      enrolled: [INSTANCE_ID],
      backups: [PEER_ID],
    });
    peers.push({ ...probing(PEER_ID), continuation: { groupKey: "other-history" } });

    expect(await sweep()).toBe(continued);
  });

  const LISTED = ProviderInstanceId.make("listed-backup");
  const elsewhere = { groupKey: "other-history" };
  it.each([
    {
      name: "an included peer of a chat on a backup",
      enrolled: [PEER_ID],
      backups: [INSTANCE_ID],
      others: [probing(PEER_ID)],
    },
    {
      name: "an included login that shares a listed backup's history",
      enrolled: [INSTANCE_ID, PEER_ID, LISTED],
      backups: [LISTED],
      others: [
        {
          ...claude({ modelUsedPercent: 1, readAgoMs: 0 }),
          instanceId: LISTED,
          continuation: elsewhere,
        },
        { ...probing(PEER_ID), continuation: elsewhere },
      ],
    },
  ])("holds a due switch while $name is still probing", async ({ enrolled, backups, others }) => {
    const { sweep, peers } = await createHarness(claude({ modelUsedPercent: 1, readAgoMs: 0 }), {
      switchAccount: "only",
      enrolled,
      backups,
    });
    peers.push(...others);

    expect(await sweep()).toBe(0);
  });

  it("bounds the wait for a stuck probe before deciding the reset fallback", async () => {
    const { dispatched, sweep, peers } = await createHarness(
      claude({ modelUsedPercent: 100, readAgoMs: 0 }),
      { switchAccount: "orReset" },
    );
    peers.push(probing(PEER_ID));
    expect(await sweep()).toBe(0);
    await runtime!.runPromise(TestClock.adjust("89 seconds"));
    expect(await sweep()).toBe(0);
    expect(dispatched).toEqual([]);
    await runtime!.runPromise(TestClock.adjust("1 second"));
    expect(await sweep()).toBe(1);
    expect(dispatched).toMatchObject([{ type: "thread.continue-at-reset.fire" }]);
  });

  it("continues a waiting thread once its spent limit shows room again before the reset time", async () => {
    // The model's own weekly limit stopped the thread; the plan still has room.
    const { dispatched, sweep, read } = await createHarness(
      claude({ modelUsedPercent: 100, readAgoMs: HOUR_MS }),
    );

    // Still spent, and the reset is 40 hours off: nothing to do yet.
    expect(await sweep()).toBe(0);
    expect(dispatched).toEqual([]);

    // The user spent a limit reset; the next usage reading shows room.
    read(claude({ modelUsedPercent: 3, readAgoMs: 0 }));
    expect(await sweep()).toBe(1);
    expect(dispatched).toMatchObject([
      { type: "thread.continue-at-reset.fire", threadId: THREAD_ID, resetEarly: true },
    ]);

    expect(await sweep()).toBe(0);
    expect(dispatched).toHaveLength(1);
  });

  it("goes by a fresh reading before continuing early", async () => {
    const { readings, dispatched, sweep } = await createHarness(
      claude({ modelUsedPercent: 100, readAgoMs: HOUR_MS }),
    );
    expect(await sweep()).toBe(0);

    // The reading the server holds shows room, but a check made now does not.
    readings.held = claude({ modelUsedPercent: 3, readAgoMs: 60_000 });
    readings.fresh = claude({ modelUsedPercent: 100, readAgoMs: 0 });
    expect(await sweep()).toBe(0);
    expect(await sweep()).toBe(0);
    expect(dispatched).toEqual([]);
  });

  it("tries an early continue once, and leaves a failed one to the reset time", async () => {
    const { dispatched, sweep, read } = await createHarness(
      claude({ modelUsedPercent: 100, readAgoMs: HOUR_MS }),
      { continueFails: true },
    );
    expect(await sweep()).toBe(0);
    read(claude({ modelUsedPercent: 3, readAgoMs: 0 }));
    expect(await sweep()).toBe(0);
    expect(await sweep()).toBe(0);
    expect(dispatched).toHaveLength(1);
  });

  it("needs the spent window read again, and lately, before it counts as reset", async () => {
    const { dispatched, sweep, read } = await createHarness(
      claude({ modelUsedPercent: 100, readAgoMs: HOUR_MS }),
    );
    expect(await sweep()).toBe(0);

    // A reading without the model's window says nothing about its limit.
    read(claude({ modelUsedPercent: null, readAgoMs: 0 }));
    expect(await sweep()).toBe(0);
    // Nor does one from a while ago that the server still holds.
    read(claude({ modelUsedPercent: 3, readAgoMs: HOUR_MS / 2 }));
    expect(await sweep()).toBe(0);
    expect(dispatched).toEqual([]);
  });

  it("waits for the reset time when another limit is the one that cleared", async () => {
    // The reading never showed the weekly limit the thread waits on, only a
    // spent session window: that one clearing says nothing about the wait.
    const { dispatched, sweep, read } = await createHarness(
      claude({ sessionUsedPercent: 100, modelUsedPercent: 40, readAgoMs: HOUR_MS }),
    );
    expect(await sweep()).toBe(0);
    read(claude({ sessionUsedPercent: 2, modelUsedPercent: 41, readAgoMs: 0 }));
    expect(await sweep()).toBe(0);
    expect(dispatched).toEqual([]);
  });

  it("continues a thread on one family of models while another family stays spent", async () => {
    // The thread waits on Gemini's week; Claude & GPT's pool is spent until another time.
    const sharedResetMs = NOW_MS + 2 * HOUR_MS;
    const { dispatched, sweep, read } = await createHarness(
      antigravity({
        geminiUsedPercent: 100,
        sharedUsedPercent: 100,
        sharedResetMs,
        readAgoMs: HOUR_MS,
      }),
    );
    expect(await sweep()).toBe(0);
    // Gemini reset early; the other family staying spent doesn't stop a Gemini thread.
    read(
      antigravity({ geminiUsedPercent: 4, sharedUsedPercent: 100, sharedResetMs, readAgoMs: 0 }),
    );
    expect(await sweep()).toBe(1);
    expect(dispatched).toMatchObject([{ type: "thread.continue-at-reset.fire", resetEarly: true }]);
  });

  it("waits when the reading can't tell which family stopped the thread", async () => {
    // Both families were spent until the reset the thread waits for.
    const { dispatched, sweep, read } = await createHarness(
      antigravity({ geminiUsedPercent: 100, sharedUsedPercent: 100, readAgoMs: HOUR_MS }),
    );
    expect(await sweep()).toBe(0);
    read(antigravity({ geminiUsedPercent: 4, sharedUsedPercent: 100, readAgoMs: 0 }));
    expect(await sweep()).toBe(0);
    expect(dispatched).toEqual([]);
  });
});
