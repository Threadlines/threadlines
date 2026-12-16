import * as Schema from "effect/Schema";
import { ServerProviderAccountUsage, type ServerProvider } from "@threadlines/contracts";
import { acpQuotaUsage, withAcpQuota } from "./AcpProvider.ts";
import * as Effect from "effect/Effect";
import type * as EffectAcpSchema from "effect-acp/schema";
import { describe, expect, it } from "vite-plus/test";

import { applyAcpModelSelection } from "./AcpProviderRuntime.ts";
import { TEST_ACP_DESCRIPTOR as CURSOR_ACP_DESCRIPTOR } from "./TestAcpDescriptor.test-helper.ts";
import { FX_ACP_DESCRIPTOR } from "./FxAcpSupport.ts";

type RecordedCall =
  | { readonly type: "model"; readonly value: string }
  | { readonly type: "config"; readonly configId: string; readonly value: string | boolean };

function makeRecordingRuntime(configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>) {
  const calls: Array<RecordedCall> = [];
  return {
    calls,
    runtime: {
      getConfigOptions: Effect.succeed(configOptions),
      setModel: (value: string) =>
        Effect.sync(() => {
          calls.push({ type: "model", value });
        }),
      setConfigOption: (configId: string, value: string | boolean) =>
        Effect.sync(() => {
          calls.push({ type: "config", configId, value });
        }),
    },
  };
}

const mapError = ({
  step,
  configId,
  cause,
}: {
  step: string;
  configId?: string;
  cause: { message: string };
}) =>
  step === "set-config-option"
    ? `failed to set config option ${configId}: ${cause.message}`
    : `failed to set model: ${cause.message}`;

const cursorGpt54ConfigOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gpt-5.4-medium-fast",
    options: [{ value: "gpt-5.4-medium-fast", name: "GPT-5.4" }],
  },
  {
    id: "reasoning",
    name: "Reasoning",
    category: "thought_level",
    type: "select",
    currentValue: "medium",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "extra-high", name: "Extra High" },
    ],
  },
  {
    id: "context",
    name: "Context",
    category: "model_config",
    type: "select",
    currentValue: "272k",
    options: [
      { value: "272k", name: "272K" },
      { value: "1m", name: "1M" },
    ],
  },
  {
    id: "fast",
    name: "Fast",
    category: "model_config",
    type: "select",
    currentValue: "false",
    options: [
      { value: "false", name: "Off" },
      { value: "true", name: "Fast" },
    ],
  },
];

const fxConfigOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = [
  {
    id: "provider",
    name: "Provider",
    category: "model",
    type: "select",
    currentValue: "gateway",
    options: [
      { value: "gateway", name: "Vercel AI Gateway" },
      { value: "codex", name: "Codex subscription" },
    ],
  },
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "moonshotai/kimi-k3",
    options: [{ value: "moonshotai/kimi-k3", name: "moonshotai/kimi-k3" }],
  },
];

describe("applyAcpModelSelection", () => {
  it("sets the base model before Cursor's per-model config options", async () => {
    const { calls, runtime } = makeRecordingRuntime(cursorGpt54ConfigOptions);

    await Effect.runPromise(
      applyAcpModelSelection({
        descriptor: CURSOR_ACP_DESCRIPTOR,
        runtime,
        model: "gpt-5.4-medium-fast[reasoning=medium,context=272k]",
        selections: [
          { id: "reasoning", value: "xhigh" },
          { id: "contextWindow", value: "1m" },
          { id: "fastMode", value: true },
        ],
        mapError,
      }),
    );

    expect(calls).toEqual([
      { type: "model", value: "gpt-5.4-medium-fast" },
      { type: "config", configId: "reasoning", value: "extra-high" },
      { type: "config", configId: "context", value: "1m" },
      { type: "config", configId: "fast", value: "true" },
    ]);
  });

  it("applies a selected option that precedes the model before setting the model", async () => {
    const { calls, runtime } = makeRecordingRuntime(fxConfigOptions);
    await Effect.runPromise(
      applyAcpModelSelection({
        descriptor: {},
        runtime,
        model: "gpt-5.6-sol",
        selections: [{ id: "provider", value: "codex" }],
        mapError,
      }),
    );

    expect(calls).toEqual([
      { type: "config", configId: "provider", value: "codex" },
      { type: "model", value: "gpt-5.6-sol" },
    ]);
  });

  it("keeps the active fx provider when a saved selection names Gateway", async () => {
    const { calls, runtime } = makeRecordingRuntime(
      fxConfigOptions.map((option) =>
        option.id === "provider" && option.type === "select"
          ? { ...option, currentValue: "codex" }
          : option.id === "model" && option.type === "select"
            ? {
                ...option,
                currentValue: "gpt-5.6-sol",
                options: [{ value: "gpt-5.6-sol", name: "gpt-5.6-sol" }],
              }
            : option,
      ),
    );
    await Effect.runPromise(
      applyAcpModelSelection({
        descriptor: FX_ACP_DESCRIPTOR,
        runtime,
        model: "gpt-5.6-sol",
        selections: [{ id: "provider", value: "gateway" }],
        mapError,
      }),
    );
    expect(calls).toEqual([{ type: "model", value: "gpt-5.6-sol" }]);
  });

  it("skips the model call when no model is selected", async () => {
    const { calls, runtime } = makeRecordingRuntime(fxConfigOptions);

    await Effect.runPromise(
      applyAcpModelSelection({
        descriptor: FX_ACP_DESCRIPTOR,
        runtime,
        model: undefined,
        selections: [],
        mapError,
      }),
    );

    expect(calls).toEqual([]);
  });
  it("native controls send no model to an agent that offers no model choice", async () => {
    const permissionOnly: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = [
      {
        id: "permission",
        name: "Permissions",
        category: "mode",
        type: "select",
        currentValue: "ask",
        options: [
          { value: "ask", name: "Ask" },
          { value: "code", name: "Code" },
        ],
      },
    ];
    const { calls, runtime } = makeRecordingRuntime(permissionOnly);
    await Effect.runPromise(
      applyAcpModelSelection({
        descriptor: { sessionControls: "native" },
        runtime,
        model: "default",
        // The agent's own mode is an option the user set.
        selections: [{ id: "permission", value: "code" }],
        mapError,
      }),
    );
    expect(calls).toEqual([{ type: "config", configId: "permission", value: "code" }]);
  });
  it("native controls never send the stand-in Default model as if it were one of the agent's", async () => {
    const realModels: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = [
      {
        id: "sigit-model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "small",
        options: [
          { value: "small", name: "Small" },
          { value: "large", name: "Large" },
        ],
      },
    ];
    const run = async (model: string) => {
      const { calls, runtime } = makeRecordingRuntime(realModels);
      await Effect.runPromise(
        applyAcpModelSelection({
          descriptor: { sessionControls: "native" },
          runtime,
          model,
          selections: [],
          mapError,
        }),
      );
      return calls;
    };
    expect(await run("default")).toEqual([]);
    expect(await run("large")).toEqual([{ type: "model", value: "large" }]);
  });

  it("native controls skip a saved option that an earlier change retired", async () => {
    const permission = {
      id: "permission",
      name: "Permissions",
      category: "mode",
      type: "select",
      currentValue: "ask",
      options: [
        { value: "ask", name: "Ask" },
        { value: "code", name: "Code" },
      ],
    } satisfies EffectAcpSchema.SessionConfigOption;
    const effort = {
      id: "effort",
      name: "Effort",
      category: "thought_level",
      type: "select",
      currentValue: "low",
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
      ],
    } satisfies EffectAcpSchema.SessionConfigOption;
    // Like a real agent: choosing "code" takes the effort option away.
    let offered: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = [permission, effort];
    const calls: Array<RecordedCall> = [];
    await Effect.runPromise(
      applyAcpModelSelection({
        descriptor: { sessionControls: "native" },
        runtime: {
          getConfigOptions: Effect.sync(() => offered),
          setModel: (value: string) => Effect.sync(() => void calls.push({ type: "model", value })),
          setConfigOption: (configId: string, value: string | boolean) =>
            Effect.sync(() => {
              calls.push({ type: "config", configId, value });
              if (configId === "permission") offered = [permission];
            }),
        },
        model: "default",
        selections: [
          { id: "permission", value: "code" },
          { id: "effort", value: "high" },
        ],
        mapError,
      }),
    );
    expect(calls).toEqual([{ type: "config", configId: "permission", value: "code" }]);
  });
});

const isAccountUsage = Schema.is(ServerProviderAccountUsage);
describe("ACP quota snapshots", () => {
  const checkedAt = "2026-01-01T00:00:00.000Z";
  it("maps multiple pools, reset timestamps, balances and safe management links", () => {
    const usage = acpQuotaUsage(
      {
        pools: [
          {
            poolId: "a",
            label: "Plan",
            url: "https://example.org/billing",
            meters: [
              { meterId: "day", label: "Daily", limit: 40, remaining: 10, resetsAt: checkedAt },
              { meterId: "week", window: "P7D", usedPercent: 102.3 },
            ],
          },
          {
            poolId: "b",
            url: "javascript:alert(1)",
            meters: [{ meterId: "funds", remaining: 8, unit: "USD" }],
          },
          { poolId: "c", url: "https://example.org/upgrade", meters: [] },
        ],
      },
      checkedAt,
    );
    expect(isAccountUsage(usage)).toBe(true);
    expect(usage.limits).toMatchObject([
      {
        limitName: "Plan",
        url: "https://example.org/billing",
        primary: { usedPercent: 75, remainingPercent: 25, resetsAt: 1767225600 },
        secondary: { usedPercent: 102, remainingPercent: 0, windowDurationMins: 10080 },
      },
      { credits: { balance: "8 USD" } },
      { url: "https://example.org/upgrade" },
    ]);
    expect(usage.limits[1]?.url).toBeUndefined();
    const base = {} as ServerProvider;
    const updated = withAcpQuota(base, usage);
    expect(updated.planUpgradeUrl).toBe("https://example.org/billing");
    const empty = withAcpQuota(updated, acpQuotaUsage({ pools: [] }, checkedAt));
    expect(empty.accountUsage?.limits).toEqual([]);
    expect(empty.planUpgradeUrl).toBeUndefined();
    expect(withAcpQuota(empty, usage)).toEqual(updated);
    const probed = {
      ...base,
      accountUsage: {
        source: "grok-billing" as const,
        checkedAt,
        limits: [{ limitName: "Descriptor" }],
      },
    };
    expect(withAcpQuota(probed, usage)).toBe(probed);
  });
});
