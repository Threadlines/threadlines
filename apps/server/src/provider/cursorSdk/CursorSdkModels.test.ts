import { describe, expect, it } from "vitest";

import {
  mapCursorSdkModelsToServerModels,
  resolveCursorSdkModelSelection,
} from "./CursorSdkModels.ts";
import type { CursorSdkModelListItem } from "./CursorSdkProtocol.ts";

const SAMPLE_CATALOG: ReadonlyArray<CursorSdkModelListItem> = [
  {
    id: "default",
    displayName: "Auto",
    aliases: ["auto"],
  },
  {
    id: "claude-4.5-sonnet",
    displayName: "Claude 4.5 Sonnet",
    aliases: ["sonnet-4.5"],
    parameters: [
      {
        id: "effort",
        displayName: "Reasoning Effort",
        values: [
          { value: "low", displayName: "Low" },
          { value: "medium", displayName: "Medium" },
          { value: "high", displayName: "High" },
          { value: "extra-high", displayName: "Extra High" },
        ],
      },
      {
        id: "context_size",
        displayName: "Context Window",
        values: [
          { value: "200k", displayName: "200k" },
          { value: "1m", displayName: "1M" },
        ],
      },
      {
        id: "fast",
        displayName: "Fast Mode",
        values: [
          { value: "false", displayName: "Off" },
          { value: "true", displayName: "On" },
        ],
      },
      {
        id: "thinking",
        displayName: "Thinking",
        values: [
          { value: "false", displayName: "Off" },
          { value: "true", displayName: "On" },
        ],
      },
      {
        id: "custom_mode",
        displayName: "Custom Mode",
        values: [
          { value: "standard", displayName: "Standard" },
          { value: "deep", displayName: "Deep" },
        ],
      },
    ],
    variants: [
      {
        displayName: "Default",
        isDefault: true,
        isMaxMode: false,
        params: [
          { id: "effort", value: "medium" },
          { id: "context_size", value: "200k" },
          { id: "fast", value: "false" },
          { id: "thinking", value: "true" },
        ],
      },
      {
        displayName: "Max",
        isDefault: false,
        isMaxMode: true,
        params: [
          { id: "effort", value: "extra-high" },
          { id: "context_size", value: "1m" },
        ],
      },
    ],
  },
];

describe("CursorSdkModels", () => {
  it("maps SDK model catalog entries into canonical Threadlines ServerProviderModel descriptors", () => {
    const models = mapCursorSdkModelsToServerModels(SAMPLE_CATALOG);
    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({
      slug: "default",
      name: "Auto",
      isCustom: false,
      isDefault: true,
    });

    const sonnet = models[1]!;
    expect(sonnet.slug).toBe("claude-4.5-sonnet");
    expect(sonnet.name).toBe("Claude 4.5 Sonnet");
    const descriptors = sonnet.capabilities?.optionDescriptors ?? [];
    const ids = descriptors.map((d) => d.id);
    expect(ids).toEqual(["reasoning", "contextWindow", "fastMode", "thinking", "custom_mode"]);

    const reasoning = descriptors.find((d) => d.id === "reasoning");
    expect(reasoning?.type).toBe("select");
    if (reasoning?.type === "select") {
      expect(reasoning.options.map((o) => o.id)).toEqual(["low", "medium", "high", "xhigh"]);
      expect(reasoning.options.find((o) => o.isDefault)?.id).toBe("medium");
    }

    const thinking = descriptors.find((d) => d.id === "thinking");
    expect(thinking?.type).toBe("boolean");
    if (thinking?.type === "boolean") {
      expect(thinking.currentValue).toBe(true);
    }
  });

  it("resolves canonical selections back into raw SDK params and derives maxMode", () => {
    const maxResolved = resolveCursorSdkModelSelection(
      {
        model: "sonnet-4.5",
        options: [
          { id: "reasoning", value: "xhigh" },
          { id: "contextWindow", value: "1m" },
        ],
      },
      SAMPLE_CATALOG,
    );

    expect(maxResolved).toEqual({
      id: "claude-4.5-sonnet",
      params: [
        { id: "effort", value: "extra-high" },
        { id: "context_size", value: "1m" },
      ],
      maxMode: true,
    });

    const passthroughResolved = resolveCursorSdkModelSelection(
      {
        model: "sonnet-4.5",
        options: [
          { id: "fastMode", value: true },
          { id: "custom_mode", value: "deep" },
        ],
      },
      SAMPLE_CATALOG,
    );

    expect(passthroughResolved).toEqual({
      id: "claude-4.5-sonnet",
      params: [
        { id: "fast", value: "true" },
        { id: "custom_mode", value: "deep" },
      ],
    });
  });

  it("strips legacy bracket traits, maps auto to default, and works with an empty catalog", () => {
    expect(resolveCursorSdkModelSelection({ model: "auto" }, SAMPLE_CATALOG)).toEqual({
      id: "default",
    });

    expect(
      resolveCursorSdkModelSelection(
        { model: "claude-4.5-sonnet[reasoning=high]" },
        SAMPLE_CATALOG,
      ),
    ).toEqual({ id: "claude-4.5-sonnet" });

    expect(
      resolveCursorSdkModelSelection(
        {
          model: "custom-model",
          options: [{ id: "reasoning", value: "high" }],
        },
        [],
      ),
    ).toEqual({
      id: "custom-model",
    });
  });
});
