import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_MODEL,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelCapabilities,
} from "@threadlines/contracts";

import {
  buildProviderOptionSelectionsFromDescriptors,
  createModelCapabilities,
  codexModelRetirementNotice,
  createModelSelection,
  findReasoningOptionDescriptor,
  findReasoningSelection,
  getModelSelectionBooleanOptionValue,
  getModelSelectionStringOptionValue,
  getProviderOptionDescriptors,
  getProviderOptionBooleanSelectionValue,
  getProviderOptionStringSelectionValue,
  normalizeModelSlug,
  offersSelectedReasoning,
  resolveModelSlugForProvider,
  resolveSelectableModel,
  trimOrNull,
} from "./model.ts";

const codexCaps: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [
    {
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      options: [
        { id: "xhigh", label: "Extra High" },
        { id: "high", label: "High", isDefault: true },
      ],
      currentValue: "high",
    },
    {
      id: "fastMode",
      label: "Fast Mode",
      type: "boolean",
    },
  ],
});

const claudeCaps: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [
    {
      id: "effort",
      label: "Reasoning",
      type: "select",
      options: [
        { id: "medium", label: "Medium" },
        { id: "high", label: "High", isDefault: true },
      ],
      currentValue: "high",
    },
    {
      id: "contextWindow",
      label: "Context Window",
      type: "select",
      options: [
        { id: "200k", label: "200k" },
        { id: "1m", label: "1M", isDefault: true },
      ],
      currentValue: "1m",
    },
  ],
});

const openCodeCaps: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [
    {
      id: "variant",
      label: "Reasoning",
      type: "select",
      options: [
        { id: "low", label: "Low" },
        { id: "high", label: "High", isDefault: true },
        { id: "max", label: "Max" },
      ],
      currentValue: "high",
    },
  ],
});

describe("codexModelRetirementNotice", () => {
  it("warns ChatGPT users at the retirement date without changing API models", () => {
    expect(
      codexModelRetirementNotice("gpt-5.5", "chatgpt", Date.parse("2026-09-18")),
    ).toMatchObject({ retired: false, replacement: "gpt-6.3-astra" });
    expect(
      codexModelRetirementNotice("gpt-5.5", "chatgpt", Date.parse("2026-10-14")),
    ).toMatchObject({ retired: true });
    expect(
      codexModelRetirementNotice("gpt-5.3-codex-spark", "chatgpt", Date.parse("2026-09-18")),
    ).toMatchObject({ retired: true });
    expect(codexModelRetirementNotice("gpt-5.5", "apiKey")).toBeUndefined();
    expect(codexModelRetirementNotice("gpt-5.5", undefined)).toBeUndefined();
    expect(codexModelRetirementNotice("gpt-5.6-sol", "chatgpt")).toBeUndefined();
  });
});

describe("normalizeModelSlug", () => {
  it("maps known aliases to canonical slugs", () => {
    const claude = ProviderDriverKind.make("claudeAgent");
    for (const alias of ["6.3", "gpt-6.3", "astra", "6.3-astra"]) {
      expect(normalizeModelSlug(alias)).toBe("gpt-6.3-astra");
    }
    expect(normalizeModelSlug("5.6")).toBe("gpt-5.6-sol");
    expect(normalizeModelSlug("gpt-5.6")).toBe("gpt-5.6-sol");
    expect(normalizeModelSlug("sol")).toBe("gpt-5.6-sol");
    expect(normalizeModelSlug("terra")).toBe("gpt-5.6-terra");
    expect(normalizeModelSlug("luna")).toBe("gpt-5.6-luna");
    expect(normalizeModelSlug("gpt-5-codex")).toBe("gpt-5.5");
    expect(normalizeModelSlug("5.5")).toBe("gpt-5.5");
    expect(normalizeModelSlug("5.3")).toBe("gpt-5.3-codex");
    // A bare family name is Claude Code's to resolve, per account and to the
    // newest model, so it is passed along as written.
    expect(normalizeModelSlug("fable", claude)).toBe("fable");
    expect(normalizeModelSlug("sonnet", claude)).toBe("sonnet");
    expect(normalizeModelSlug("haiku", claude)).toBe("haiku");
    expect(normalizeModelSlug("opus", claude)).toBe("opus");
    expect(normalizeModelSlug("opus[1m]", claude)).toBe("opus[1m]");
    expect(normalizeModelSlug("fable-5.2", claude)).toBe("claude-fable-5-2");
    expect(normalizeModelSlug("claude-fable-5-2[1m]", claude)).toBe("claude-fable-5-2");
    expect(normalizeModelSlug("fable-5.1", claude)).toBe("claude-fable-5-1");
    expect(normalizeModelSlug("claude-fable-5-1[1m]", claude)).toBe("claude-fable-5-1");
    expect(normalizeModelSlug("fable-5", claude)).toBe("claude-fable-5");
    // A dotted version needs no entry of its own, so a model newer than
    // this build still resolves. Other providers keep the spelling.
    expect(normalizeModelSlug("fable-5.3", claude)).toBe("claude-fable-5-3");
    expect(normalizeModelSlug("claude-opus-7.1", claude)).toBe("claude-opus-7-1");
    expect(normalizeModelSlug("claude-opus-7-1[1m]", claude)).toBe("claude-opus-7-1[1m]");
    expect(normalizeModelSlug("fable-5.3")).toBe("fable-5.3");
    expect(normalizeModelSlug("sonnet-5.6", claude)).toBe("claude-sonnet-5-6");
    expect(normalizeModelSlug("claude-sonnet-5-6[1m]", claude)).toBe("claude-sonnet-5-6");
    expect(normalizeModelSlug("opus-5.6", claude)).toBe("claude-opus-5-6");
    expect(normalizeModelSlug("claude-opus-5-6[1m]", claude)).toBe("claude-opus-5-6");
    expect(normalizeModelSlug("sonnet-5.5", claude)).toBe("claude-sonnet-5-5");
    expect(normalizeModelSlug("claude-sonnet-5-5[1m]", claude)).toBe("claude-sonnet-5-5");
    expect(normalizeModelSlug("sonnet-5", claude)).toBe("claude-sonnet-5");
    expect(normalizeModelSlug("sonnet-4.6", claude)).toBe("claude-sonnet-4-6");
    expect(normalizeModelSlug("opus-5.5", claude)).toBe("claude-opus-5-5");
    expect(normalizeModelSlug("claude-opus-5-5[1m]", claude)).toBe("claude-opus-5-5");
    expect(normalizeModelSlug("opus-5", claude)).toBe("claude-opus-5");
    expect(normalizeModelSlug("claude-opus-5[1m]", claude)).toBe("claude-opus-5");
    expect(normalizeModelSlug("opus-4.8", claude)).toBe("claude-opus-4-8");
    expect(normalizeModelSlug("opus-4.7", claude)).toBe("claude-opus-4-7");
  });

  it("returns null for empty or missing values", () => {
    expect(normalizeModelSlug("")).toBeNull();
    expect(normalizeModelSlug("   ")).toBeNull();
    expect(normalizeModelSlug(null)).toBeNull();
    expect(normalizeModelSlug(undefined)).toBeNull();
  });
});

describe("resolveModelSlugForProvider", () => {
  it("returns defaults when the model is missing", () => {
    expect(resolveModelSlugForProvider(ProviderDriverKind.make("codex"), undefined)).toBe(
      DEFAULT_MODEL,
    );
    expect(resolveModelSlugForProvider(ProviderDriverKind.make("claudeAgent"), undefined)).toBe(
      "claude-sonnet-5",
    );
    expect(resolveModelSlugForProvider(ProviderDriverKind.make("ollama"), undefined)).toBe(
      DEFAULT_MODEL,
    );
  });

  it("preserves normalized unknown models", () => {
    expect(
      resolveModelSlugForProvider(ProviderDriverKind.make("codex"), "custom/internal-model"),
    ).toBe("custom/internal-model");
  });
});

describe("resolveSelectableModel", () => {
  it("resolves exact slugs, labels, and aliases", () => {
    const options = [
      { slug: "gpt-5.3-codex", name: "GPT-5.3 Codex" },
      { slug: "claude-sonnet-5", name: "Claude Sonnet 5" },
    ];
    expect(resolveSelectableModel(ProviderDriverKind.make("codex"), "gpt-5.3-codex", options)).toBe(
      "gpt-5.3-codex",
    );
    expect(resolveSelectableModel(ProviderDriverKind.make("codex"), "gpt-5.3 codex", options)).toBe(
      "gpt-5.3-codex",
    );
    expect(
      resolveSelectableModel(ProviderDriverKind.make("claudeAgent"), "sonnet-5", options),
    ).toBe("claude-sonnet-5");
    // A bare family name means what the provider says it means today: the
    // listed model that carries it as an alias, and no fixed one otherwise.
    expect(
      resolveSelectableModel(ProviderDriverKind.make("claudeAgent"), "sonnet", options),
    ).toBeNull();
    expect(
      resolveSelectableModel(ProviderDriverKind.make("claudeAgent"), "Sonnet", [
        ...options,
        { slug: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", aliases: ["sonnet"] },
      ]),
    ).toBe("claude-sonnet-5-5");
  });
});

describe("misc helpers", () => {
  it("trims strings to null", () => {
    expect(trimOrNull("  hi  ")).toBe("hi");
    expect(trimOrNull("   ")).toBeNull();
  });
});

describe("descriptor helpers", () => {
  it("lists reasoning levels lowest first, whatever order the provider gave", () => {
    const optionIds = (ids: ReadonlyArray<string>) => {
      const descriptor = createModelCapabilities({
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Reasoning",
            type: "select",
            options: ids.map((id) => ({ id, label: id })),
          },
        ],
      }).optionDescriptors?.[0];
      return descriptor?.type === "select" ? descriptor.options.map((option) => option.id) : [];
    };
    // Grok and Antigravity list High first.
    expect(optionIds(["high", "medium", "low", "minimal"])).toEqual([
      "minimal",
      "low",
      "medium",
      "high",
    ]);
    expect(optionIds(["max", "Extra_High", "none"])).toEqual(["none", "Extra_High", "max"]);
    // A list with anything that isn't a level keeps the provider's order.
    expect(optionIds(["high", "low", "default"])).toEqual(["high", "low", "default"]);
  });

  it("applies selection values to capability descriptors", () => {
    expect(
      getProviderOptionDescriptors({
        caps: claudeCaps,
        selections: [
          { id: "effort", value: "medium" },
          { id: "contextWindow", value: "200k" },
        ],
      }),
    ).toEqual([
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [
          { id: "medium", label: "Medium" },
          { id: "high", label: "High", isDefault: true },
        ],
        currentValue: "medium",
      },
      {
        id: "contextWindow",
        label: "Context Window",
        type: "select",
        options: [
          { id: "200k", label: "200k" },
          { id: "1m", label: "1M", isDefault: true },
        ],
        currentValue: "200k",
      },
    ]);
  });

  it("carries Ultracode between the old effort choice and its own switch", () => {
    const effortOptions = [
      { id: "high", label: "High", isDefault: true },
      { id: "xhigh", label: "Extra High" },
    ];
    const switchCaps = createModelCapabilities({
      optionDescriptors: [
        { id: "effort", label: "Reasoning", type: "select", options: effortOptions },
        { id: "ultracode", label: "Ultracode", type: "boolean" },
      ],
    });
    const legacyCaps = createModelCapabilities({
      optionDescriptors: [
        {
          id: "effort",
          label: "Reasoning",
          type: "select",
          options: [...effortOptions, { id: "ultracode", label: "Ultracode" }],
        },
      ],
    });

    // A thread saved before the split keeps Extra High plus Ultracode.
    expect(
      buildProviderOptionSelectionsFromDescriptors(
        getProviderOptionDescriptors({
          caps: switchCaps,
          selections: [{ id: "effort", value: "ultracode" }],
        }),
      ),
    ).toEqual([
      { id: "effort", value: "xhigh" },
      { id: "ultracode", value: true },
    ]);
    // An older CLI only knows the effort choice.
    expect(
      buildProviderOptionSelectionsFromDescriptors(
        getProviderOptionDescriptors({
          caps: legacyCaps,
          selections: [
            { id: "effort", value: "high" },
            { id: "ultracode", value: true },
          ],
        }),
      ),
    ).toEqual([{ id: "effort", value: "ultracode" }]);
  });

  it("recognizes thought_level as a reasoning option", () => {
    const antigravityCaps = createModelCapabilities({
      optionDescriptors: [
        {
          id: "thought_level",
          label: "Thinking Level",
          type: "select",
          options: [
            { id: "high", label: "High", isDefault: true },
            { id: "low", label: "Low" },
          ],
          currentValue: "high",
        },
      ],
    });
    expect(findReasoningOptionDescriptor(antigravityCaps.optionDescriptors ?? [])?.id).toBe(
      "thought_level",
    );
    expect(offersSelectedReasoning(antigravityCaps, [{ id: "thought_level", value: "low" }])).toBe(
      true,
    );
  });

  it("orders persistent above ultra and max in ascending reasoning levels", () => {
    const caps = createModelCapabilities({
      optionDescriptors: [
        {
          id: "reasoningEffort",
          label: "Reasoning",
          type: "select",
          options: [
            { id: "persistent", label: "Persistent" },
            { id: "ultra", label: "Ultra" },
            { id: "low", label: "Low" },
            { id: "max", label: "Max" },
          ],
          currentValue: "max",
        },
      ],
    });
    const descriptor = caps.optionDescriptors?.[0];
    expect(
      descriptor?.type === "select" ? descriptor.options.map((option) => option.id) : [],
    ).toEqual(["low", "max", "ultra", "persistent"]);
  });

  it("builds wire-format option selections from descriptors", () => {
    const descriptors = getProviderOptionDescriptors({
      caps: codexCaps,
      selections: [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: true },
      ],
    });

    expect(buildProviderOptionSelectionsFromDescriptors(descriptors)).toEqual([
      { id: "reasoningEffort", value: "high" },
      { id: "fastMode", value: true },
    ]);
  });

  it("tells whether a model still offers the reasoning level a selection names", () => {
    expect(offersSelectedReasoning(codexCaps, [{ id: "reasoningEffort", value: "high" }])).toBe(
      true,
    );
    expect(offersSelectedReasoning(openCodeCaps, [{ id: "variant", value: "max" }])).toBe(true);
    expect(findReasoningOptionDescriptor(openCodeCaps.optionDescriptors ?? [])?.id).toBe("variant");
    expect(findReasoningSelection([{ id: "variant", value: "max" }])).toEqual({
      id: "variant",
      value: "max",
    });
    // The level is gone, or the model lost the setting altogether.
    expect(offersSelectedReasoning(codexCaps, [{ id: "reasoningEffort", value: "ultra" }])).toBe(
      false,
    );
    expect(offersSelectedReasoning(openCodeCaps, [{ id: "variant", value: "medium" }])).toBe(false);
    expect(offersSelectedReasoning(null, [{ id: "reasoningEffort", value: "high" }])).toBe(false);
    // Naming none leaves the choice to the provider, whatever else is picked.
    expect(offersSelectedReasoning(codexCaps, [{ id: "fastMode", value: true }])).toBe(true);
    expect(offersSelectedReasoning(null, undefined)).toBe(true);
  });

  it("reads typed option selection values", () => {
    const selection = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
      { id: "reasoningEffort", value: "high" },
      { id: "fastMode", value: true },
    ]);

    expect(getProviderOptionStringSelectionValue(selection.options, "reasoningEffort")).toBe(
      "high",
    );
    expect(getProviderOptionStringSelectionValue(selection.options, "fastMode")).toBeUndefined();
    expect(getProviderOptionBooleanSelectionValue(selection.options, "fastMode")).toBe(true);
    expect(
      getProviderOptionBooleanSelectionValue(selection.options, "reasoningEffort"),
    ).toBeUndefined();
    expect(getModelSelectionStringOptionValue(selection, "reasoningEffort")).toBe("high");
    expect(getModelSelectionBooleanOptionValue(selection, "fastMode")).toBe(true);
  });
});
