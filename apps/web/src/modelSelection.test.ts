import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@threadlines/contracts";
import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@threadlines/contracts/settings";
import { describe, expect, it } from "vite-plus/test";
import { deriveProviderInstanceEntries } from "./providerInstances";
import { getDefaultServerModel } from "./providerModels";
import {
  getAppModelOptionsForInstance,
  getKeptModelOptionForPick,
  resolveListedModelForInstance,
  resolveDefaultTextGenerationBackupModelSelectionState,
  resolveAppModelSelectionForInstance,
  resolveAppModelSelectionState,
  resolveTextGenerationBackupModelSelectionState,
} from "./modelSelection";

function provider(input: {
  provider?: ProviderDriverKind;
  instanceId: string;
  models?: ReadonlyArray<
    | string
    | {
        readonly slug: string;
        readonly isDefault?: boolean;
        readonly isHidden?: boolean;
        readonly keptForExistingPicks?: boolean;
        readonly aliases?: ReadonlyArray<string>;
      }
  >;
}): ServerProvider {
  const driver =
    input.provider ??
    (input.instanceId.startsWith("claude_")
      ? ProviderDriverKind.make("claudeAgent")
      : ProviderDriverKind.make("codex"));
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: (input.models ?? []).map((entry) => {
      const slug = typeof entry === "string" ? entry : entry.slug;
      return {
        slug,
        name: slug,
        isCustom: false,
        ...(typeof entry !== "string" && entry.isDefault === true ? { isDefault: true } : {}),
        ...(typeof entry !== "string" && entry.isHidden === true ? { isHidden: true } : {}),
        ...(typeof entry !== "string" && entry.keptForExistingPicks === true
          ? { keptForExistingPicks: true }
          : {}),
        ...(typeof entry !== "string" && entry.aliases ? { aliases: entry.aliases } : {}),
        capabilities: {},
      };
    }),
    slashCommands: [],
    skills: [],
  };
}

function settingsWithProviderInstances(): UnifiedSettings {
  return {
    ...DEFAULT_UNIFIED_SETTINGS,
    providerInstances: {
      [ProviderInstanceId.make("claudeAgent")]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        config: { customModels: [] },
      },
      [ProviderInstanceId.make("claude_openrouter")]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        config: { customModels: ["openai/gpt-5.5"] },
      },
    },
  };
}

describe("instance-scoped model selection", () => {
  it.each([
    { pick: "gpt-5.3", expected: "gpt-5.3-codex" },
    { pick: "gpt-5-codex", expected: "gpt-5-codex" },
    { pick: "missing", expected: null },
  ])("matches a thread's $pick without picking an unrelated default", ({ pick, expected }) => {
    const [entry] = deriveProviderInstanceEntries([
      provider({
        instanceId: "codex",
        models: ["gpt-5.5", "gpt-5.3-codex", "gpt-5-codex"],
      }),
    ]);
    expect(resolveListedModelForInstance(DEFAULT_UNIFIED_SETTINGS, entry!, pick)).toBe(expected);
  });

  it("keeps custom models on the provider instance that declared them", () => {
    const providers = [
      provider({
        instanceId: "claudeAgent",
        models: ["claude-sonnet-4-6"],
      }),
      provider({
        instanceId: "claude_openrouter",
        models: ["claude-sonnet-4-6"],
      }),
    ];
    const entries = deriveProviderInstanceEntries(providers);
    const stock = entries.find((entry) => entry.instanceId === "claudeAgent")!;
    const openrouter = entries.find((entry) => entry.instanceId === "claude_openrouter")!;

    expect(
      getAppModelOptionsForInstance(settingsWithProviderInstances(), stock).map(
        (option) => option.slug,
      ),
    ).not.toContain("openai/gpt-5.5");
    expect(
      getAppModelOptionsForInstance(settingsWithProviderInstances(), openrouter).map(
        (option) => option.slug,
      ),
    ).toContain("openai/gpt-5.5");
  });

  it("deduplicates the official GPT-5.6 alias against the Sol built-in", () => {
    const providers = [
      provider({
        instanceId: "codex",
        models: ["gpt-5.6-sol"],
      }),
    ];
    const settings: UnifiedSettings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [ProviderInstanceId.make("codex")]: {
          driver: ProviderDriverKind.make("codex"),
          config: { customModels: ["gpt-5.6"] },
        },
      },
    };
    const codex = deriveProviderInstanceEntries(providers).find(
      (entry) => entry.instanceId === "codex",
    )!;

    expect(getAppModelOptionsForInstance(settings, codex)).toEqual([
      expect.objectContaining({ slug: "gpt-5.6-sol", isCustom: false }),
    ]);
  });

  // The Fable before the current one, say: Claude Code no longer lists it.
  // A thread or a setting already on it keeps it; nothing else is offered it.
  it("keeps a model the provider stopped listing for whoever already picked it", () => {
    const providers = [
      provider({
        provider: ProviderDriverKind.make("claudeAgent"),
        instanceId: "claudeAgent",
        models: [
          { slug: "claude-fable-5-3", isDefault: true, aliases: ["fable"] },
          { slug: "claude-fable-5-2", isHidden: true, keptForExistingPicks: true },
          { slug: "claude-opus-4-6", isHidden: true },
        ],
      }),
    ];
    const settings = settingsWithProviderInstances();
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const stock = deriveProviderInstanceEntries(providers).find(
      (entry) => entry.instanceId === instanceId,
    )!;
    const offered = (selectedModel?: string) =>
      getAppModelOptionsForInstance(settings, stock, selectedModel).map((option) => option.slug);
    const resolved = (selectedModel: string) =>
      resolveAppModelSelectionForInstance(instanceId, settings, providers, selectedModel);

    // Lists shown to the user leave it out; each picker adds its own pick.
    expect(offered()).toEqual(["claude-fable-5-3"]);
    expect(getKeptModelOptionForPick(stock, "claude-fable-5-3")).toBeUndefined();
    expect(getKeptModelOptionForPick(stock, "claude-fable-5-2")?.slug).toBe("claude-fable-5-2");

    // A pick of it keeps it, however the pick was spelled.
    expect(offered("claude-fable-5-2")).toEqual(["claude-fable-5-3", "claude-fable-5-2"]);
    expect(resolved("claude-fable-5-2")).toBe("claude-fable-5-2");
    expect(resolved("fable-5.2")).toBe("claude-fable-5-2");

    // A bare family name means the model Claude Code points it at today.
    expect(resolved("fable")).toBe("claude-fable-5-3");

    // A model hidden for any other reason is still not offered, picked or not.
    expect(offered("claude-opus-4-6")).toEqual(["claude-fable-5-3"]);
    expect(resolved("claude-opus-4-6")).toBe("claude-fable-5-3");
  });

  it("falls back when the selected model is hidden", () => {
    const providers = [
      provider({
        instanceId: "claudeAgent",
        models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      }),
    ];
    const settings: UnifiedSettings = {
      ...settingsWithProviderInstances(),
      providerModelPreferences: {
        [ProviderInstanceId.make("claudeAgent")]: {
          hiddenModels: ["claude-opus-4-6"],
          modelOrder: [],
        },
      },
    };

    expect(
      resolveAppModelSelectionForInstance(
        ProviderInstanceId.make("claudeAgent"),
        settings,
        providers,
        "claude-opus-4-6",
      ),
    ).toBe("claude-sonnet-4-6");
  });

  // Without a backup it lists, an older Claude Code would start on a Fable.
  it("picks the best backup Claude Code can run when it hasn't said its default", () => {
    const claude = ProviderDriverKind.make("claudeAgent");
    const picked = (...models: ReadonlyArray<string>) => {
      const providers = [provider({ provider: claude, instanceId: "claudeAgent", models })];
      const forInstance = resolveAppModelSelectionForInstance(
        ProviderInstanceId.make("claudeAgent"),
        settingsWithProviderInstances(),
        providers,
        null,
      );
      expect(getDefaultServerModel(providers, claude)).toBe(forInstance);
      return forInstance;
    };

    expect(
      picked("claude-fable-5-2", "claude-sonnet-5-5", "claude-sonnet-5", "claude-opus-5-5"),
    ).toBe("claude-opus-5-5");
    expect(picked("claude-fable-5-2", "claude-sonnet-5", "claude-sonnet-5-5")).toBe(
      "claude-sonnet-5-5",
    );
    expect(picked("claude-fable-5", "claude-sonnet-5")).toBe("claude-sonnet-5");
  });

  it("falls back instead of resolving a custom slug against the wrong instance", () => {
    const providers = [
      provider({
        instanceId: "claudeAgent",
        models: ["claude-sonnet-4-6"],
      }),
      provider({
        instanceId: "claude_openrouter",
        models: ["claude-sonnet-4-6"],
      }),
    ];

    expect(
      resolveAppModelSelectionForInstance(
        ProviderInstanceId.make("claudeAgent"),
        settingsWithProviderInstances(),
        providers,
        "openai/gpt-5.5",
      ),
    ).toBe("claude-sonnet-4-6");
  });

  it("clears backup text generation when only same-provider instances are available", () => {
    const providers = [
      provider({
        provider: ProviderDriverKind.make("codex"),
        instanceId: "codex",
        models: ["gpt-5.4-mini"],
      }),
      provider({
        provider: ProviderDriverKind.make("codex"),
        instanceId: "codex_work",
        models: ["gpt-5.4"],
      }),
    ];
    const primarySelection = resolveAppModelSelectionState(DEFAULT_UNIFIED_SETTINGS, providers);
    const settings: UnifiedSettings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      textGenerationBackupModelSelection: {
        instanceId: ProviderInstanceId.make("codex_work"),
        model: "gpt-5.4",
      },
    };

    expect(
      resolveTextGenerationBackupModelSelectionState(settings, providers, primarySelection),
    ).toBeNull();
  });

  it("never picks a community agent to write titles or commit messages", () => {
    const providers = [
      // Listed first, and the only other agent besides the writing model.
      provider({
        provider: ProviderDriverKind.make("acpRegistry"),
        instanceId: "acp_some-agent",
        models: ["default"],
      }),
      provider({
        provider: ProviderDriverKind.make("claudeAgent"),
        instanceId: "claudeAgent",
        models: ["claude-haiku-4-5"],
      }),
    ];

    // The default writing model (Codex) isn't here: the fallback skips the community agent.
    const primarySelection = resolveAppModelSelectionState(DEFAULT_UNIFIED_SETTINGS, providers);
    expect(primarySelection.instanceId).toBe("claudeAgent");
    // A saved choice of one is not honored either.
    expect(
      resolveAppModelSelectionState(
        {
          ...DEFAULT_UNIFIED_SETTINGS,
          textGenerationModelSelection: {
            instanceId: ProviderInstanceId.make("acp_some-agent"),
            model: "default",
          },
        },
        providers,
      ).instanceId,
    ).toBe("claudeAgent");
    // And it is no backup: nothing else is left on another provider.
    expect(
      resolveDefaultTextGenerationBackupModelSelectionState(
        DEFAULT_UNIFIED_SETTINGS,
        providers,
        primarySelection,
      ),
    ).toBeNull();
  });
});
