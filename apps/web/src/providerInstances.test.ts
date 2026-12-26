import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  deriveProviderInstanceEntries,
  resolveComposerProviderSelection,
} from "./providerInstances";

function provider(input: {
  provider: ProviderDriverKind;
  instanceId: string;
  enabled?: boolean;
  availability?: ServerProvider["availability"];
  displayName?: string;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: input.provider,
    ...(input.displayName ? { displayName: input.displayName } : {}),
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
