/** Account boundaries for Claude's per-model usage readings. */
import { describe, expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderScopedUsageWindow,
  ServerSettingsError,
} from "@threadlines/contracts";
import { hasWeeklyReading } from "@threadlines/shared/usageAccountSelection";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { childAgentRefusal } from "../../orchestration/childThreadAgents.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import {
  carryClaudeUsageAcrossChecks,
  checkClaudeProviderStatus,
  claudeChatAndUsageAccountsDiffer,
  claudeChatUsesStoredSignIn,
  claudeReportedModelsFromCache,
  probeClaudeCapabilities,
  readClaudeNormalSignInUsage,
  seedClaudeProviderUsage,
} from "../Layers/ClaudeProvider.ts";
import { type ClaudeUsageCheck, claudeUsageCheckFromGetUsage } from "../Layers/ClaudeUsage.ts";
import { mergeProviderSnapshot } from "../Layers/ProviderRegistry.ts";
import {
  ClaudeDriver,
  makeCachedClaudeProbeHandle,
  makeClaudeChatAuthStateHandler,
  makeClaudeRateLimitHandler,
  makeClaudeScopedWindowResolver,
  patchClaudeChatAuthState,
} from "./ClaudeDriver.ts";

const query = vi.hoisted(() => vi.fn());
vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@anthropic-ai/claude-agent-sdk")>()),
  query,
}));

const first = "first@example.invalid";
const second = "second@example.invalid";
const checkedAt = "2026-12-12T12:00:00Z";
const later = "2026-12-12T12:05:00Z";
const resetsAt = "2026-12-13T12:00:00Z";
const fable = { display_name: "Fable", utilization: 12, resets_at: resetsAt };

describe("Claude usage probe cache", () => {
  const instanceId = ProviderInstanceId.make("claude-work");
  const other = ProviderInstanceId.make("claude-personal");

  it.effect("shortens Windows reuse only while this account can switch", () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettingsService;
      const { read: check } = yield* makeCachedClaudeProbeHandle({
        instanceId,
        readStored: settings.readStored,
        platform: "win32",
        key: "usage",
        probe: () => Effect.map(DateTime.now, (now) => reading(DateTime.formatIso(now))),
        successful: (result) => result._tag === "Fresh",
      });
      const boot = yield* check;
      yield* TestClock.adjust("5 minutes");
      expect(yield* check).toBe(boot);
      yield* settings.updateSettings({ usageSwitchAccounts: [{ instanceId: other }] });
      yield* TestClock.adjust("5 minutes");
      expect(yield* check).toBe(boot);
      yield* settings.updateSettings({ usageSwitchAccounts: [{ instanceId }] });
      const optedIn = yield* check;
      expect(optedIn).not.toBe(boot);
      yield* TestClock.adjust("1 minute");
      expect(yield* check).toBe(optedIn);
      yield* TestClock.adjust("4 minutes");
      const polled = yield* check;
      expect(polled).not.toBe(optedIn);
      expect(polled).toMatchObject({
        usage: { checkedAt: DateTime.formatIso(yield* DateTime.now) },
      });
      yield* settings.updateSettings({ usageSwitchAccounts: [] });
      yield* TestClock.adjust("10 minutes");
      expect(yield* check).toBe(polled);
      yield* TestClock.adjust("5 minutes");
      expect(yield* check).not.toBe(polled);
    }).pipe(Effect.provide(ServerSettingsService.layerTest())),
  );

  it.effect.each(["win32", "linux"] as const)(
    "retains ordinary %s probe timing when opt-in cannot be read",
    (platform) =>
      Effect.gen(function* () {
        const { read: check } = yield* makeCachedClaudeProbeHandle({
          instanceId,
          readStored: Effect.fail(
            new ServerSettingsError({ settingsPath: "<memory>", detail: "Unavailable" }),
          ),
          platform,
          key: "usage",
          probe: () => Effect.map(DateTime.now, (now) => reading(DateTime.formatIso(now))),
          successful: (result) => result._tag === "Fresh",
        });
        const boot = yield* check;
        yield* TestClock.adjust("5 minutes");
        expect((yield* check) === boot).toBe(platform === "win32");
      }),
  );

  it.effect("retries a failed probe after 30 seconds even with switching enabled", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const { read: check } = yield* makeCachedClaudeProbeHandle({
        instanceId,
        readStored: (yield* ServerSettingsService).readStored,
        platform: "win32",
        key: "usage",
        probe: () => Effect.sync(() => (++attempts === 1 ? undefined : reading(later))),
        successful: (result) => result?._tag === "Fresh",
      });
      expect(yield* check).toBeUndefined();
      yield* TestClock.adjust("29 seconds");
      expect(yield* check).toBeUndefined();
      yield* TestClock.adjust("1 second");
      expect(yield* check).toEqual(reading(later));
    }).pipe(
      Effect.provide(ServerSettingsService.layerTest({ usageSwitchAccounts: [{ instanceId }] })),
    ),
  );
});

describe("Claude live limit reports", () => {
  const nowMs = Date.parse(checkedAt);
  const resetsAtSeconds = Date.parse(resetsAt) / 1000;
  const refusal = {
    status: "rejected",
    rateLimitType: "seven_day_overage_included",
    resetsAt: resetsAtSeconds,
    limitModel: "Fable",
  } as const;
  const week = { usedPercent: 56, remainingPercent: 44, windowDurationMins: 10_080 };
  /** Opus's own week, used up. */
  const opusSpent = {
    scopeLabel: "Opus",
    usedPercent: 100,
    remainingPercent: 0,
    resetsAt: resetsAtSeconds,
    windowDurationMins: 10_080,
  };
  const claudeWith = (
    scoped: ReadonlyArray<ServerProviderScopedUsageWindow>,
    usageEmail = first,
  ): ServerProvider => ({
    instanceId: ProviderInstanceId.make("claude-work"),
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: "2.1.330",
    status: "ready",
    auth: { status: "authenticated", type: "max", email: first, usageEmail },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    accountUsage: {
      source: "claude-oauth-usage",
      checkedAt,
      primaryLimitId: "claude",
      limits: [
        {
          limitId: "claude",
          secondary: week,
          scoped,
        },
      ],
    },
  });
  /** Sends the reports in order and says what the snapshot and the probes saw. */
  const report = (
    provider: ServerProvider,
    reports: ReadonlyArray<Parameters<ReturnType<typeof makeClaudeRateLimitHandler>>[0]>,
  ) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const current = yield* Ref.make(provider);
      const calls: Array<string> = [];
      const probeScope = yield* Scope.make("sequential");
      const handle = makeClaudeRateLimitHandler({
        getSnapshot: Ref.get(current),
        patchSnapshot: (patch) => Ref.update(current, (value) => patch(value) ?? value),
        invalidateUsageCaches: Effect.sync(() => void calls.push("invalidate")),
        refresh: Effect.sync(() => void calls.push("refresh")),
        lastProbeMsRef: yield* Ref.make(0),
        probeScope,
      });
      yield* Effect.forEach(reports, handle);
      yield* Effect.yieldNow;
      yield* Scope.close(probeScope, Exit.void);
      const scoped = (yield* Ref.get(current)).accountUsage?.limits[0]?.scoped;
      return { calls, used: scoped?.map((row) => row.usedPercent) };
    });

  it.effect.each([
    { listed: "with room", scoped: [{ ...week, scopeLabel: "Fable" }], used: [100] },
    { listed: "not at all", scoped: [opusSpent], used: [100, 100] },
  ])("shows a refused model listed $listed as spent without another check", ({ scoped, used }) =>
    Effect.gen(function* () {
      expect(yield* report(claudeWith(scoped), [refusal])).toEqual({ calls: [], used });
    }),
  );

  it.effect("reads usage again, once, when a refusal fits no window it knows", () =>
    Effect.gen(function* () {
      const { limitModel: _, ...unnamed } = refusal;
      expect(yield* report(claudeWith([opusSpent]), [unnamed, unnamed])).toEqual({
        calls: ["invalidate", "refresh"],
        used: [100],
      });
    }),
  );

  it.effect.each([
    { name: "another account's reading", provider: claudeWith([], second), info: refusal },
    {
      name: "a refusal that extra usage covers",
      provider: claudeWith([]),
      info: { ...refusal, overageStatus: "allowed" as const },
    },
    {
      name: "a reply that was let through",
      provider: claudeWith([]),
      info: { ...refusal, status: "allowed" as const },
    },
  ])("starts no check for $name", ({ provider, info }) =>
    Effect.gen(function* () {
      expect((yield* report(provider, [info])).calls).toEqual([]);
    }),
  );
});

describe("Claude chat-only token usage", () => {
  const tokenName =
    process.platform === "win32" ? "Claude_Code_OAuth_Token" : "CLAUDE_CODE_OAUTH_TOKEN";
  const environment = { [tokenName]: "synthetic-chat-token" };
  const version = ChildProcessSpawner.make(() =>
    Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode("2.1.321\n")),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    ),
  );

  it.effect("recognizes a chat token even when the probe reports no credentials", () =>
    Effect.gen(function* () {
      const status = yield* checkClaudeProviderStatus(
        { ...ClaudeDriver.defaultConfig(), binaryPath: "./mock-claude" },
        () =>
          Effect.succeed({
            email: undefined,
            subscriptionType: undefined,
            tokenSource: undefined,
            models: [],
            slashCommands: [],
          }),
        environment,
      );
      expect(status.auth).toMatchObject({ status: "authenticated", type: "longLivedOAuthToken" });
    }).pipe(
      Effect.provide(Path.layer),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, version),
    ),
  );

  it.effect("distinguishes a reported model alias from a CLI fallback after a restart", () =>
    Effect.gen(function* () {
      const status = yield* checkClaudeProviderStatus(
        { ...ClaudeDriver.defaultConfig(), binaryPath: "./mock-claude" },
        () =>
          Effect.succeed({
            email: first,
            subscriptionType: "max",
            tokenSource: "oauth",
            models: [
              {
                value: "fable",
                resolvedModel: "claude-fable-5-2[1m]",
                displayName: "Fable",
                description: "Fable 5.2",
              },
            ],
            slashCommands: [],
          }),
        {},
      );
      const saved = {
        ...status,
        driver: ProviderDriverKind.make("claudeAgent"),
        instanceId: ProviderInstanceId.make("account"),
      };
      const listed = saved.models.find((row) => row.slug === "claude-fable-5-2");
      expect(listed?.aliases).toContain("fable");
      expect(listed?.fallbackOnly).toBeUndefined();
      expect(saved.models.find((row) => row.slug === "claude-fable-5-1")?.fallbackOnly).toBe(true);
      expect(claudeReportedModelsFromCache(saved, saved)?.models.map((row) => row.slug)).toEqual([
        "claude-fable-5-2",
      ]);
    }).pipe(
      Effect.provide(Path.layer),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, version),
    ),
  );

  it.effect.each([
    [first, first.toUpperCase(), true],
    [first, second, undefined],
    [first, undefined, undefined],
    [undefined, first, undefined],
    [" ", " ", undefined],
  ] as const)("compares chat %j with the usage session %j", ([chat, owner, expected]) =>
    Effect.gen(function* () {
      query.mockReturnValueOnce({
        initializationResult: async () => ({ account: { email: owner } }),
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({
          rate_limits_available: true,
          rate_limits: { seven_day: { utilization: 25, resets_at: resetsAt } },
        }),
      });
      const settings = { ...ClaudeDriver.defaultConfig(), binaryPath: "./mock-claude" };
      const settle = makeClaudeScopedWindowResolver();
      settle(reading(checkedAt, [fable]), first);
      const check = settle(yield* readClaudeNormalSignInUsage(settings, environment), undefined);
      const status = yield* checkClaudeProviderStatus(
        settings,
        () =>
          Effect.succeed({
            email: chat,
            subscriptionType: "max",
            tokenSource: "oauth",
            models: [],
            slashCommands: [],
          }),
        environment,
        () => Effect.succeed(check),
        () => Effect.succeed(chat?.toUpperCase()),
      );
      expect(status.auth.type).toBe("longLivedOAuthToken");
      expect(claudeChatUsesStoredSignIn(status)).toBe(false);
      expect(status.auth.email).toBe(chat);
      expect(status.auth.usageEmail).toBeUndefined();
      expect(claudeChatAndUsageAccountsDiffer(status.auth)).toBe(false);
      expect(status.accountUsage?.limits[0]?.secondary?.usedPercent).toBe(25);
      expect(status.accountUsage?.matchesChatAccount).toBe(expected);
      expect(status.accountUsage?.limits[0]?.scoped?.[0]?.checkedAt).toBe(
        owner?.toLowerCase() === first ? checkedAt : undefined,
      );
      expect(JSON.stringify(status)).not.toContain("ownerEmail");
      if (owner === second) expect(JSON.stringify(status)).not.toContain(second);
    }).pipe(
      Effect.provide(Path.layer),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, version),
    ),
  );
});

function reading(at: string, models?: (typeof fable)[]) {
  return claudeUsageCheckFromGetUsage(
    {
      rate_limits_available: true,
      rate_limits: {
        seven_day: { utilization: 25, resets_at: resetsAt },
        ...(models ? { model_scoped: models } : {}),
      },
    },
    at,
  );
}

function expectNoFable(check: ClaudeUsageCheck) {
  expect(check).toMatchObject({ _tag: "Fresh", usage: { checkedAt: later } });
  expect(check).not.toHaveProperty("usage.limits.0.scoped");
}

describe("Claude capabilities probe", () => {
  it.effect("dates the plan's usage by when it asked, not by when the answer came", () =>
    Effect.gen(function* () {
      query.mockReturnValueOnce({
        initializationResult: async () => ({ account: { email: first } }),
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
          vi.setSystemTime(later);
          return {
            rate_limits_available: true,
            rate_limits: { seven_day: { utilization: 25, resets_at: resetsAt } },
          };
        },
      });
      vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(checkedAt) });
      const probe = yield* probeClaudeCapabilities(
        { ...ClaudeDriver.defaultConfig(), binaryPath: "./mock-claude" },
        {},
      );
      const askedAt = new Date(checkedAt).toISOString();
      expect(probe?.usage).toMatchObject({ _tag: "Fresh", usage: { checkedAt: askedAt } });
    }).pipe(Effect.ensuring(Effect.sync(() => vi.useRealTimers())), Effect.provide(Path.layer)),
  );

  it.effect("reads each model's default before it asks for the plan's usage", () =>
    Effect.gen(function* () {
      const asked: string[] = [];
      let model = "";
      query.mockReturnValueOnce({
        initializationResult: async () => ({
          account: { email: first, subscriptionType: "max", tokenSource: "oauth" },
          models: [
            {
              value: "opus",
              resolvedModel: "claude-opus-6",
              displayName: "Opus",
              description: "Opus 6",
            },
          ],
        }),
        applyFlagSettings: async (settings: { model: string }) => {
          model = settings.model;
          asked.push(model);
        },
        getSettings: async () => ({ applied: { model, effort: "medium" } }),
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
          asked.push("usage");
          return { rate_limits_available: true, rate_limits: null };
        },
      });
      const probe = yield* probeClaudeCapabilities(
        { ...ClaudeDriver.defaultConfig(), binaryPath: "./mock-claude" },
        {},
      );
      expect(asked).toEqual(["claude-opus-6", "usage"]);
      expect(probe?.email).toBe(first);
      expect(probe?.models).toEqual([
        {
          value: "opus",
          resolvedModel: "claude-opus-6",
          displayName: "Opus",
          description: "Opus 6",
          defaultEffort: "medium",
        },
      ]);
    }).pipe(Effect.provide(Path.layer)),
  );
});

describe("Claude per-model usage", () => {
  const known = reading(checkedAt, [fable]);
  const omitted = reading(later);
  const slot: ServerProvider = {
    instanceId: ProviderInstanceId.make("shared-slot"),
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: first },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
  };

  it("keeps live updates across case-only email changes without relabeling another login", () => {
    if (known._tag !== "Fresh") throw new Error("expected Fable usage");
    const previous = {
      ...slot,
      auth: { ...slot.auth, usageEmail: first.toUpperCase() },
      accountUsage: known.usage,
    };
    expect(claudeChatAndUsageAccountsDiffer(previous.auth)).toBe(false);
    expect(claudeChatAndUsageAccountsDiffer({ ...previous.auth, usageEmail: second })).toBe(true);
    expect(carryClaudeUsageAcrossChecks(previous, slot).accountUsage).toBeDefined();
    const other = { ...slot, auth: { ...slot.auth, email: second } };
    expect(carryClaudeUsageAcrossChecks(previous, other).accountUsage).toBeUndefined();
    const unknown = { ...slot, auth: { status: "unknown" as const } };
    expect(carryClaudeUsageAcrossChecks(previous, unknown).auth.usageEmail).toBe(
      first.toUpperCase(),
    );
  });

  it("retains each named model reading across partial replies only for the same login", () => {
    const partial = (field: string, at: string, used: number) =>
      claudeUsageCheckFromGetUsage(
        {
          rate_limits_available: true,
          rate_limits: {
            seven_day: { utilization: 25, resets_at: resetsAt },
            [field]: { utilization: used, resets_at: resetsAt },
          },
        },
        at,
      );
    const settle = makeClaudeScopedWindowResolver();
    settle(partial("seven_day_opus", checkedAt, 100), first);
    settle(partial("seven_day_sonnet", later, 20), first);
    const next = settle(omitted, first);
    if (next._tag !== "Fresh") throw new Error("missing usage");
    expect(next.usage.limits[0]?.scoped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ scopeLabel: "Opus", usedPercent: 100, checkedAt }),
        expect.objectContaining({ scopeLabel: "Sonnet", usedPercent: 20, checkedAt: later }),
      ]),
    );
    expectNoFable(settle(omitted, second));
  });

  it("keeps the same login's Fable allowance for display only after a partial check", () => {
    const settle = makeClaudeScopedWindowResolver();
    settle(known, first);
    expect(settle(omitted, first)).toMatchObject({
      _tag: "Fresh",
      usage: {
        checkedAt: later,
        pendingPlanRead: true,
        limits: [
          {
            secondary: { usedPercent: 25, checkedAt: later },
            scoped: [{ scopeLabel: "Fable", usedPercent: 12, checkedAt }],
          },
        ],
      },
    });
  });

  it.each([second, undefined, "  "])("discards Fable after a change to %j", (owner) => {
    const settle = makeClaudeScopedWindowResolver();
    settle(known, first);
    expectNoFable(settle(omitted, owner));
    expectNoFable(settle(omitted, first));
  });

  it("never reuses a reading without a proven usage owner", () => {
    const settle = makeClaudeScopedWindowResolver();
    settle(known, undefined);
    expectNoFable(settle(omitted, undefined));
    expectNoFable(settle(omitted, first));
  });

  it("forgets the previous account on sign-out", () => {
    const settle = makeClaudeScopedWindowResolver();
    settle(known, first);
    settle({ _tag: "Unavailable", reason: "signed_out" }, first);
    expectNoFable(settle(omitted, first));
  });

  it.each([first, second])("keeps startup data out of a fresh partial reading for %s", (email) => {
    if (known._tag !== "Fresh") throw new Error("expected Fable usage");
    const pending = seedClaudeProviderUsage(
      { ...slot, checkedAt: later, auth: { status: "unknown" } },
      { ...slot, accountUsage: known.usage },
    );
    expect(pending.accountUsage?.limits[0]?.scoped?.[0]?.scopeLabel).toBe("Fable");
    const settle = makeClaudeScopedWindowResolver();
    const check = settle(omitted, email);
    if (check._tag !== "Fresh") throw new Error("expected fresh plan usage");
    const provider = carryClaudeUsageAcrossChecks(pending, {
      ...slot,
      auth: { status: "authenticated", email, capabilities: { usage: { status: "verified" } } },
      checkedAt: later,
      accountUsage: check.usage,
    });
    expect(provider.accountUsage).toEqual(check.usage);
    expect(provider.accountUsage?.limits[0]?.scoped).toBeUndefined();
    expect(provider.accountUsage?.pendingPlanRead).toBe(true);
    expect(hasWeeklyReading(provider)).toBe(false);
    const complete = settle(reading(later, []), email);
    if (complete._tag !== "Fresh") throw new Error("expected complete usage");
    const refreshed = carryClaudeUsageAcrossChecks(provider, {
      ...provider,
      accountUsage: complete.usage,
    });
    expect(hasWeeklyReading(refreshed)).toBe(true);
  });

  it("keeps chat ownership proof with its own readings across checks and restarts", () => {
    const snapshot = (at: string, proven: boolean): ServerProvider => {
      const check = reading(at, [fable]);
      if (check._tag !== "Fresh") throw new Error("expected Fable usage");
      return {
        ...slot,
        auth: {
          ...slot.auth,
          type: "longLivedOAuthToken",
          capabilities: { usage: { status: "verified" } },
        },
        checkedAt: at,
        accountUsage: proven ? { ...check.usage, matchesChatAccount: true } : check.usage,
      };
    };
    // A newer window from another check must not borrow or lend proof of ownership.
    for (const proven of [false, true]) {
      const current = snapshot(checkedAt, proven);
      const previous = snapshot(later, !proven);
      const result = carryClaudeUsageAcrossChecks(previous, current).accountUsage;
      expect(result).toEqual(proven ? previous.accountUsage : current.accountUsage);
      expect(result?.matchesChatAccount).toBeUndefined();
    }
    const previous = snapshot(checkedAt, true);
    const pending = { ...slot, checkedAt: later, auth: { status: "unknown" as const } };
    for (const display of [
      carryClaudeUsageAcrossChecks(previous, pending),
      seedClaudeProviderUsage(pending, previous),
    ]) {
      expect(display.accountUsage?.limits[0]?.scoped?.[0]?.scopeLabel).toBe("Fable");
      expect(display.accountUsage?.matchesChatAccount).toBeUndefined();
    }
  });

  it("respects an explicit empty list on the same login", () => {
    const settle = makeClaudeScopedWindowResolver();
    settle(known, first);
    settle(reading(later, []), first);
    expectNoFable(settle(omitted, first));
  });
});

describe("Claude live chat auth patch and billing classification (#1494)", () => {
  const baseClaude: ServerProvider = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: "2.1.321",
    status: "warning",
    auth: { status: "unknown" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
  };

  const spawnerFor = (authStatusStdout?: string) =>
    ChildProcessSpawner.make((command) => {
      const args = "args" in command && Array.isArray(command.args) ? command.args : [];
      const stdout =
        args.includes("status") && authStatusStdout !== undefined ? authStatusStdout : "2.1.321\n";
      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.make(new TextEncoder().encode(stdout)),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      );
    });

  it("never promotes an unprobed or failed-check Claude snapshot to authenticated on live chat", () => {
    const timedOut: ServerProvider = {
      ...baseClaude,
      version: null,
      statusReason: "provider_probe_timeout",
      message: "Claude status check timed out after 30 seconds.",
    };
    const pending: ServerProvider = {
      ...baseClaude,
      installed: false,
      version: null,
      statusReason: "provider_probe_pending",
      message: "Claude provider status has not been checked in this session yet.",
    };
    const hydratedPending: ServerProvider = {
      ...baseClaude,
      status: "ready",
      statusReason: "provider_probe_pending",
      auth: { status: "authenticated", type: "max" },
    };
    const failedInit: ServerProvider = {
      ...baseClaude,
      message: "Could not verify Claude authentication status from initialization result.",
    };
    const signedOutByProbe: ServerProvider = {
      ...baseClaude,
      auth: { status: "unauthenticated" },
      message: "Claude is not signed in. Run `claude auth login` to sign in.",
    };
    const failedChatAfterTimeout = patchClaudeChatAuthState(timedOut, "unauthenticated");
    expect(failedChatAfterTimeout).not.toBeNull();
    const failedChatWhilePending = patchClaudeChatAuthState(pending, "unauthenticated");
    expect(failedChatWhilePending).not.toBeNull();
    const failedChatWhileHydratedPending = patchClaudeChatAuthState(
      hydratedPending,
      "unauthenticated",
    );
    expect(failedChatWhileHydratedPending).not.toBeNull();

    for (const snapshot of [timedOut, pending, hydratedPending, failedInit, signedOutByProbe]) {
      expect(patchClaudeChatAuthState(snapshot, "verified")).toBeNull();
      expect(childAgentRefusal(snapshot, "default")).not.toBeNull();
    }
    const freshReadyProbe: ServerProvider = {
      ...baseClaude,
      checkedAt: later,
      status: "ready",
      auth: {
        status: "authenticated",
        type: "max",
        capabilities: {
          chat: { status: "configured", detail: "Sign-in found; verified on the next chat." },
        },
      },
    };
    for (const failedPending of [failedChatWhilePending!, failedChatWhileHydratedPending!]) {
      const clearedPendingFailure = patchClaudeChatAuthState(failedPending, "verified");
      expect(clearedPendingFailure?.statusReason).toBe("provider_probe_pending");
      expect(clearedPendingFailure?.auth.status).toBe("unknown");
      expect(clearedPendingFailure?.auth.capabilities?.chat).toBeUndefined();
      expect(clearedPendingFailure?.message).toBeUndefined();
      const mergedPendingRecovery = mergeProviderSnapshot(clearedPendingFailure!, freshReadyProbe);
      expect(mergedPendingRecovery.status).toBe("ready");
      expect(mergedPendingRecovery.auth.status).toBe("authenticated");
      expect(mergedPendingRecovery.auth.type).toBe("max");
    }

    // An unprobed auth failure clears its stale unavailable marker back to
    // unknown (still refused for child threads) so the next real probe wins in
    // ProviderRegistry.mergeProviderSnapshot instead of staying stuck on warning.
    const clearedUnprobedFailure = patchClaudeChatAuthState(failedChatAfterTimeout!, "verified");
    expect(clearedUnprobedFailure).not.toBeNull();
    expect(clearedUnprobedFailure?.auth.status).toBe("unknown");
    expect(clearedUnprobedFailure?.auth.capabilities?.chat).toBeUndefined();
    expect(clearedUnprobedFailure?.message).toBeUndefined();
    expect(clearedUnprobedFailure?.status).toBe("warning");
    expect(childAgentRefusal(clearedUnprobedFailure!, "default")).not.toBeNull();
    expect(patchClaudeChatAuthState(clearedUnprobedFailure!, "verified")).toBeNull();

    const mergedAfterRecovery = mergeProviderSnapshot(clearedUnprobedFailure!, freshReadyProbe);
    expect(mergedAfterRecovery.status).toBe("ready");
    expect(mergedAfterRecovery.auth.status).toBe("authenticated");
    expect(mergedAfterRecovery.auth.type).toBe("max");
  });

  it("still repairs a previously probed Claude login after a live chat auth error or timeout", () => {
    const expiredProbed: ServerProvider = {
      ...baseClaude,
      auth: {
        status: "unauthenticated",
        type: "max",
        capabilities: {
          chat: { status: "unavailable", detail: "Chat sign-in expired. Sign in again." },
        },
      },
      message: "Claude sign-in expired. Sign in again, then retry.",
    };
    const repairedExpired = patchClaudeChatAuthState(expiredProbed, "verified");
    expect(repairedExpired).not.toBeNull();
    expect(repairedExpired?.status).toBe("ready");
    expect(repairedExpired?.auth.status).toBe("authenticated");
    expect(repairedExpired?.auth.type).toBe("max");
    expect(childAgentRefusal(repairedExpired!, "default")).toBeNull();

    const timedOutWithKnownLogin: ServerProvider = {
      ...baseClaude,
      statusReason: "provider_probe_timeout",
      auth: { status: "authenticated", type: "max" },
      message: "Claude status check timed out after 30 seconds.",
    };
    const repairedTimeout = patchClaudeChatAuthState(timedOutWithKnownLogin, "verified");
    expect(repairedTimeout).not.toBeNull();
    expect(repairedTimeout?.status).toBe("ready");
    expect(repairedTimeout?.statusReason).toBeUndefined();
    expect(repairedTimeout?.auth.capabilities?.chat?.status).toBe("verified");
  });

  it.effect.each([
    ["ANTHROPIC_API_KEY", { ANTHROPIC_API_KEY: "sk-ant-test" }],
    ["ANTHROPIC_AUTH_TOKEN", { ANTHROPIC_AUTH_TOKEN: "tok-test" }],
  ] as const)("marks %s in environment as per-use apiKey even without tokenSource", ([, env]) =>
    Effect.gen(function* () {
      const status = yield* checkClaudeProviderStatus(
        { ...ClaudeDriver.defaultConfig(), binaryPath: "./mock-claude" },
        () =>
          Effect.succeed({
            email: undefined,
            subscriptionType: "max",
            tokenSource: undefined,
            models: [],
            slashCommands: [],
          }),
        env,
      );
      expect(status.auth).toMatchObject({
        status: "authenticated",
        type: "apiKey",
        label: "Claude API Key",
      });
      const provider: ServerProvider = {
        ...status,
        driver: ProviderDriverKind.make("claudeAgent"),
        instanceId: ProviderInstanceId.make("claudeAgent"),
      };
      expect(childAgentRefusal(provider, "default")).toContain("billed per use");
    }).pipe(
      Effect.provide(Path.layer),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawnerFor()),
    ),
  );

  it.effect.each(["apiKeyHelper", "/login managed key"] as const)(
    "classifies SDK apiKeySource %j as per-use apiKey even when subscriptionType is present",
    (apiKeySource) =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          { ...ClaudeDriver.defaultConfig(), binaryPath: "./mock-claude" },
          () =>
            Effect.succeed({
              email: first,
              subscriptionType: "max",
              tokenSource: "none",
              apiKeySource,
              models: [],
              slashCommands: [],
            }),
          {},
        );
        expect(status.auth).toMatchObject({
          status: "authenticated",
          type: "apiKey",
          label: "Claude API Key",
        });
        const provider: ServerProvider = {
          ...status,
          driver: ProviderDriverKind.make("claudeAgent"),
          instanceId: ProviderInstanceId.make("claudeAgent"),
        };
        expect(childAgentRefusal(provider, "default")).toContain("billed per use");
      }).pipe(
        Effect.provide(Path.layer),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawnerFor()),
      ),
  );

  it.effect(
    "reads apiKey and subscriptionType from the claude auth status fallback even with tokenSource 'none'",
    () =>
      Effect.gen(function* () {
        const apiKeyStatus = yield* checkClaudeProviderStatus(
          { ...ClaudeDriver.defaultConfig(), binaryPath: "./mock-claude" },
          () =>
            Effect.succeed({
              email: undefined,
              subscriptionType: undefined,
              tokenSource: "none",
              apiKeySource: "none",
              models: [],
              slashCommands: [],
            }),
          {},
        ).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            spawnerFor('{"loggedIn":true,"authMethod":"api-key"}\n'),
          ),
        );
        expect(apiKeyStatus.auth).toMatchObject({
          status: "authenticated",
          type: "apiKey",
          label: "Claude API Key",
        });
        const apiKeyProvider: ServerProvider = {
          ...apiKeyStatus,
          driver: ProviderDriverKind.make("claudeAgent"),
          instanceId: ProviderInstanceId.make("claudeAgent"),
        };
        expect(childAgentRefusal(apiKeyProvider, "default")).toContain("billed per use");

        const planStatus = yield* checkClaudeProviderStatus(
          { ...ClaudeDriver.defaultConfig(), binaryPath: "./mock-claude" },
          () =>
            Effect.succeed({
              email: undefined,
              subscriptionType: undefined,
              tokenSource: "none",
              models: [],
              slashCommands: [],
            }),
          {},
        ).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            spawnerFor('{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}\n'),
          ),
        );
        expect(planStatus.auth).toMatchObject({
          status: "authenticated",
          type: "max",
          label: "Claude Max Subscription",
        });
      }).pipe(Effect.provide(Path.layer)),
  );

  it.effect(
    "invalidates cached failed probes and throttles background refreshes when live chat recovers auth",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(checkedAt));
        const settings = yield* ServerSettingsService;
        let probeAttempts = 0;
        const probeHandle = yield* makeCachedClaudeProbeHandle({
          instanceId: baseClaude.instanceId,
          readStored: settings.readStored,
          platform: "linux",
          key: "caps",
          probe: () => Effect.sync(() => (++probeAttempts === 1 ? undefined : "fresh")),
          successful: (result) => result !== undefined,
        });
        // Prime the 30-second failed-probe cache.
        expect(yield* probeHandle.read).toBeUndefined();
        expect(probeAttempts).toBe(1);

        const currentRef = yield* Ref.make<ServerProvider>(baseClaude);
        const lastProbeMsRef = yield* Ref.make(0);
        const probeScope = yield* Scope.make("sequential");
        const refreshResults: Array<string | undefined> = [];
        const onChatAuthStateChanged = makeClaudeChatAuthStateHandler({
          getSnapshot: Ref.get(currentRef),
          patchSnapshot: (patch) => Ref.update(currentRef, (current) => patch(current) ?? current),
          invalidateCapabilitiesCache: probeHandle.invalidate,
          refresh: Effect.gen(function* () {
            refreshResults.push(yield* probeHandle.read);
          }),
          lastProbeMsRef,
          probeScope,
        });

        // 1. Live reply while auth is unknown invalidates the 30s failed cache and refreshes.
        yield* onChatAuthStateChanged("verified");
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(probeAttempts).toBe(2);
        expect(refreshResults).toEqual(["fresh"]);

        // 2. Repeated reply within 15s is throttled.
        yield* onChatAuthStateChanged("verified");
        yield* Effect.yieldNow;
        expect(refreshResults).toHaveLength(1);

        // 3. Recovering a previously probed auth failure still refreshes billing
        // immediately even within the 15s throttle window, because subsequent
        // verified replies see authenticated status and will not re-enter.
        yield* Ref.set(currentRef, {
          ...baseClaude,
          auth: {
            status: "unauthenticated",
            type: "max",
            capabilities: {
              chat: { status: "unavailable", detail: "Chat sign-in expired. Sign in again." },
            },
          },
          message: "Claude sign-in expired. Sign in again, then retry.",
        });
        yield* onChatAuthStateChanged("verified");
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect((yield* Ref.get(currentRef)).auth.status).toBe("authenticated");
        expect(refreshResults).toHaveLength(2);
        expect(probeAttempts).toBe(3);

        // 4. Already authenticated or pending startup snapshots do not trigger refreshes.
        yield* TestClock.adjust("15 seconds");
        yield* onChatAuthStateChanged("verified");
        yield* Ref.set(currentRef, { ...baseClaude, statusReason: "provider_probe_pending" });
        yield* onChatAuthStateChanged("verified");
        yield* Effect.yieldNow;
        expect(refreshResults).toHaveLength(2);

        // 5. Clearing a known-login timeout via live chat still schedules a fresh check
        // even without advancing the clock past the throttle window.
        yield* Ref.set(currentRef, {
          ...baseClaude,
          statusReason: "provider_probe_timeout",
          auth: { status: "authenticated", type: "max" },
          message: "Claude status check timed out after 30 seconds.",
        });
        yield* onChatAuthStateChanged("verified");
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect((yield* Ref.get(currentRef)).statusReason).toBeUndefined();
        expect(refreshResults).toHaveLength(3);
        yield* Scope.close(probeScope, Exit.void);
      }).pipe(Effect.provide(ServerSettingsService.layerTest())),
  );
});
