import { type ModelInfo as ClaudeModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { withClaudeModelDefaults } from "./ClaudeModelDefaults.ts";

const row = (value: string, resolvedModel?: string): ClaudeModelInfo => ({
  value,
  ...(resolvedModel ? { resolvedModel } : {}),
  displayName: value,
  description: value,
});

/** A session that answers as Claude Code does, for the models it `runs`. */
function claudeSession(runs: Record<string, { model: string; effort: string | null }>) {
  let applied = { model: "claude-opus-5-6", effort: "medium" as string | null };
  const applyFlagSettings = vi.fn(async (settings: { model?: string | null }) => {
    // Claude Code 2.1.354 stays on the model it was on, without an error,
    // when the account's policy rules the new one out.
    applied = runs[settings.model ?? ""] ?? applied;
  });
  return { applyFlagSettings, getSettings: vi.fn(async () => ({ effective: {}, applied })) };
}

const defaultsOf = (models: Awaited<ReturnType<typeof withClaudeModelDefaults>>) =>
  models.map((model) => [model.value, model.resolvedModel, model.defaultEffort]);

describe("withClaudeModelDefaults", () => {
  afterEach(() => vi.useRealTimers());

  it("reads the level each model runs at, asking once per model", async () => {
    const session = claudeSession({
      "claude-opus-6": { model: "claude-opus-6", effort: "medium" },
      "claude-fable-6": { model: "claude-fable-6", effort: "high" },
      "claude-haiku-4-5": { model: "claude-haiku-4-5", effort: null },
    });
    const models = await withClaudeModelDefaults(
      session,
      [
        row("default", "claude-opus-6"),
        row("opus", "claude-opus-6"),
        row("fable", "claude-fable-6"),
        row("haiku", "claude-haiku-4-5"),
      ],
      1_000,
    );
    expect(defaultsOf(models)).toEqual([
      ["default", "claude-opus-6", "medium"],
      ["opus", "claude-opus-6", "medium"],
      ["fable", "claude-fable-6", "high"],
      ["haiku", "claude-haiku-4-5", undefined],
    ]);
    // The level is cleared each time, so one saved in Claude Code is not read
    // as the model's default.
    expect(session.applyFlagSettings.mock.calls.map(([settings]) => settings)).toEqual([
      { model: "claude-opus-6", effortLevel: null },
      { model: "claude-fable-6", effortLevel: null },
      { model: "claude-haiku-4-5", effortLevel: null },
    ]);
  });

  it("takes Claude Code's word for whether the 1M window is a choice", async () => {
    const models = await withClaudeModelDefaults(
      claudeSession({
        "claude-opus-6[1m]": { model: "claude-opus-6", effort: "medium" },
        "claude-opus-4-6[1m]": { model: "claude-opus-4-6[1m]", effort: "high" },
      }),
      [row("opus[1m]", "claude-opus-6[1m]"), row("claude-opus-4-6[1m]")],
      1_000,
    );
    expect(defaultsOf(models)).toEqual([
      ["opus[1m]", "claude-opus-6", "medium"],
      ["claude-opus-4-6[1m]", "claude-opus-4-6[1m]", "high"],
    ]);
    expect(models.map((model) => model.listedModel)).toEqual(["claude-opus-6[1m]", undefined]);
  });

  it("reads one model from a list that names it with and without the suffix", async () => {
    const models = await withClaudeModelDefaults(
      claudeSession({
        "claude-opus-6": { model: "claude-opus-6", effort: "medium" },
        "claude-opus-6[1m]": { model: "claude-opus-6", effort: "medium" },
      }),
      [row("default", "claude-opus-6"), row("opus[1m]", "claude-opus-6[1m]")],
      1_000,
    );
    expect(defaultsOf(models)).toEqual([
      ["default", "claude-opus-6", "medium"],
      ["opus[1m]", "claude-opus-6", "medium"],
    ]);
  });

  it("does not take a refused 1M window for a model without the choice", async () => {
    const listed = [row("claude-opus-4-6"), row("claude-opus-4-6[1m]")];
    const models = await withClaudeModelDefaults(
      claudeSession({ "claude-opus-4-6": { model: "claude-opus-4-6", effort: "high" } }),
      listed,
      1_000,
    );
    expect(models[1]).toEqual(listed[1]);
  });

  it("leaves a row alone when the answer is about another model", async () => {
    const listed = [row("sonnet", "claude-sonnet-6"), row("opus")];
    expect(await withClaudeModelDefaults(claudeSession({}), listed, 1_000)).toEqual(listed);
  });

  it("keeps the other answers when Claude Code refuses one model", async () => {
    const session = claudeSession({
      "claude-fable-6": { model: "claude-fable-6", effort: "high" },
    });
    session.applyFlagSettings.mockRejectedValueOnce(new Error("refused"));
    const models = await withClaudeModelDefaults(
      session,
      [row("opus", "claude-opus-6"), row("fable", "claude-fable-6")],
      1_000,
    );
    expect(defaultsOf(models)).toEqual([
      ["opus", "claude-opus-6", undefined],
      ["fable", "claude-fable-6", "high"],
    ]);
  });

  it("returns the list as it came from a Claude Code that cannot say", async () => {
    const listed = [row("opus", "claude-opus-6")];
    const { applyFlagSettings } = claudeSession({});
    expect(await withClaudeModelDefaults({}, listed, 1_000)).toEqual(listed);
    for (const getSettings of [
      async () => undefined,
      async () => ({ effective: {} }),
      async () => Promise.reject(new Error("Unsupported control request subtype: get_settings")),
    ]) {
      expect(
        await withClaudeModelDefaults({ applyFlagSettings, getSettings }, listed, 1_000),
      ).toEqual(listed);
    }
  });

  it("returns the answers it has when Claude Code stops answering", async () => {
    vi.useFakeTimers();
    const session = claudeSession({
      "claude-opus-6": { model: "claude-opus-6", effort: "medium" },
    });
    const answer = session.applyFlagSettings.getMockImplementation();
    session.applyFlagSettings.mockImplementation((settings) =>
      settings.model === "claude-opus-6" && answer ? answer(settings) : new Promise(() => {}),
    );
    const reading = withClaudeModelDefaults(
      session,
      [
        row("opus", "claude-opus-6"),
        row("fable", "claude-fable-6"),
        row("sonnet", "claude-sonnet-6"),
      ],
      1_000,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(defaultsOf(await reading)).toEqual([
      ["opus", "claude-opus-6", "medium"],
      ["fable", "claude-fable-6", undefined],
      ["sonnet", "claude-sonnet-6", undefined],
    ]);
    expect(session.applyFlagSettings).toHaveBeenCalledTimes(2);
  });
});
