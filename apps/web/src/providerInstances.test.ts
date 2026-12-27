import {
  ACP_REGISTRY_DRIVER_KIND,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  deriveProviderInstanceEntries,
  providerAccountMark,
  resolveComposerProviderSelection,
} from "./providerInstances";

function provider(input: {
  provider: ProviderDriverKind;
  instanceId: string;
  enabled?: boolean;
  availability?: ServerProvider["availability"];
  displayName?: string;
  accentColor?: string;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: input.provider,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    enabled: input.enabled ?? true,
    installed: true,
    version: null,
    status: "ready",
    ...(input.availability ? { availability: input.availability } : {}),
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
}

describe("resolveComposerProviderSelection", () => {
  const codex = ProviderDriverKind.make("codex");
  const claude = ProviderDriverKind.make("claudeAgent");
  const select = (
    providers: ReadonlyArray<ServerProvider>,
    candidates: ReadonlyArray<string | null>,
    lockedProvider: ProviderDriverKind | null = null,
  ) =>
    resolveComposerProviderSelection({
      entries: deriveProviderInstanceEntries(providers),
      candidates,
      lockedProvider,
      fallbackDriverKind: codex,
    });

  it("moves off a saved instance that is turned off, and the agent goes with it", () => {
    // The thread was made with Codex's default model; Codex is now off.
    const providers = [
      provider({ provider: codex, instanceId: "codex", enabled: false }),
      provider({ provider: claude, instanceId: "claudeAgent" }),
    ];
    expect(select(providers, [null, null, "codex"])).toEqual({
      instanceId: "claudeAgent",
      driverKind: "claudeAgent",
    });
  });

  it("takes the user's pick first, and stays with the same agent when its instance is off", () => {
    const providers = [
      provider({ provider: codex, instanceId: "codex" }),
      provider({ provider: claude, instanceId: "claudeAgent" }),
      provider({ provider: claude, instanceId: "claude_work", enabled: false }),
      provider({ provider: claude, instanceId: "claude_openrouter" }),
    ];
    expect(select(providers, ["claude_openrouter", null, "codex"]).instanceId).toBe(
      "claude_openrouter",
    );
    // Another Claude account stands in, not the first agent that is on.
    expect(select(providers, [null, null, "claude_work"])).toEqual({
      instanceId: "claudeAgent",
      driverKind: "claudeAgent",
    });
  });

  it("keeps a thread bound to one agent on that agent", () => {
    const providers = [
      provider({ provider: claude, instanceId: "claudeAgent" }),
      provider({ provider: codex, instanceId: "codex" }),
    ];
    expect(select(providers, ["claudeAgent", null, "codex"], codex)).toEqual({
      instanceId: "codex",
      driverKind: "codex",
    });
  });
});

describe("providerAccountMark", () => {
  const NAVY = "#00347D";
  const codex = ProviderDriverKind.make("codex");
  const markOf = (input: Parameters<typeof provider>[0]) =>
    deriveProviderInstanceEntries([provider(input)]).map(providerAccountMark)[0];

  it.each([
    {
      account: "the agent's own, in the color the user picked",
      input: {
        provider: codex,
        instanceId: "codex",
        displayName: "Codex · Work",
        accentColor: NAVY,
      },
      mark: { letters: "W", color: NAVY },
    },
    {
      account: "the agent's own, with no color",
      input: { provider: codex, instanceId: "codex", displayName: "Codex · Work" },
      mark: null,
    },
    {
      account: "an extra one, with no color",
      input: { provider: codex, instanceId: "codex_side", displayName: "Side Project" },
      mark: { letters: "SP", color: undefined },
    },
    {
      account: "one whose name's words start with an emoji and a bracket",
      input: { provider: codex, instanceId: "codex_side", displayName: "🔵Side (Project)" },
      mark: { letters: "SP", color: undefined },
    },
    {
      account: "a community agent, whose logo is its own",
      input: { provider: ACP_REGISTRY_DRIVER_KIND, instanceId: "acp_quill", displayName: "Quill" },
      mark: null,
    },
    {
      account: "a community agent the user gave a color",
      input: {
        provider: ACP_REGISTRY_DRIVER_KIND,
        instanceId: "acp_quill",
        displayName: "Quill",
        accentColor: NAVY,
      },
      mark: { letters: "Q", color: NAVY },
    },
  ])("$account", ({ input, mark }) => {
    expect(markOf(input)).toEqual(mark);
  });
});
