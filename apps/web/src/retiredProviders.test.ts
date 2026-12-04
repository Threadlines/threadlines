import {
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadParticipantId,
  type ServerProvider,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import { deriveProviderInstanceEntries } from "./providerInstances";
import {
  isRetiredLegacyGrokThread,
  isRetiredProviderDriver,
  isRetiredProviderInstanceId,
  isUnavailableOrRetiredInstanceId,
  resolveRetiredGrokHandoffOptions,
} from "./retiredProviders";

function snapshot(input: {
  instanceId: string;
  driver: string;
  enabled?: boolean;
  availability?: ServerProvider["availability"];
  displayName?: string;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    ...(input.displayName ? { displayName: input.displayName } : {}),
    enabled: input.enabled ?? true,
    installed: true,
    version: null,
    status: "ready",
    ...(input.availability ? { availability: input.availability } : {}),
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [{ slug: "default-model", name: "Default Model", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  };
}

describe("retiredProviders", () => {
  it("identifies retired Grok driver kinds and instance ids", () => {
    expect(isRetiredProviderDriver("grok")).toBe(true);
    expect(isRetiredProviderDriver("cursor")).toBe(false);

    const providers = [
      snapshot({ instanceId: "cursor", driver: "cursor", displayName: "Grok Build" }),
      snapshot({
        instanceId: "grok_work_abc123",
        driver: "grok",
        availability: "unavailable",
      }),
    ];

    expect(isRetiredProviderInstanceId("grok", providers)).toBe(true);
    expect(isRetiredProviderInstanceId("grok_work_abc123", providers)).toBe(true);
    expect(isRetiredProviderInstanceId("cursor", providers)).toBe(false);
    expect(isUnavailableOrRetiredInstanceId("grok", providers)).toBe(true);
    expect(isUnavailableOrRetiredInstanceId("cursor", providers)).toBe(false);
  });

  it("detects legacy Grok threads with null or stopped Grok sessions", () => {
    const providers = [
      snapshot({ instanceId: "cursor", driver: "cursor", displayName: "Grok Build" }),
      snapshot({ instanceId: "codex", driver: "codex", displayName: "Codex" }),
    ];

    // Historical thread with session === null
    expect(
      isRetiredLegacyGrokThread({
        thread: {
          modelSelection: { instanceId: ProviderInstanceId.make("grok"), model: "grok-4" },
          session: null,
        },
        providers,
      }),
    ).toBe(true);

    // Stopped Grok session on extra account
    expect(
      isRetiredLegacyGrokThread({
        thread: {
          modelSelection: {
            instanceId: ProviderInstanceId.make("grok_work_123456"),
            model: "grok-4",
          },
          session: {
            provider: "grok",
            providerInstanceId: ProviderInstanceId.make("grok_work_123456"),
          },
        },
        providers,
      }),
    ).toBe(true);

    // Already handed off to Grok Build
    expect(
      isRetiredLegacyGrokThread({
        thread: {
          modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "auto" },
          session: {
            provider: "cursor",
            providerInstanceId: ProviderInstanceId.make("cursor"),
          },
        },
        providers,
      }),
    ).toBe(false);
  });

  it("keeps a mixed room unlocked when a live participant can still answer", () => {
    const providers = [snapshot({ instanceId: "codex", driver: "codex", displayName: "Codex" })];
    const mixedRoom = {
      modelSelection: { instanceId: ProviderInstanceId.make("grok"), model: "grok-4" },
      session: null,
      participants: [
        {
          id: ThreadParticipantId.make("p-codex"),
          handle: "codex",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6" },
          joinedAt: "2026-01-01T00:00:00.000Z",
          leftAt: null,
        },
      ],
    };

    expect(isRetiredLegacyGrokThread({ thread: mixedRoom, providers, roomsEnabled: true })).toBe(
      false,
    );
    expect(isRetiredLegacyGrokThread({ thread: mixedRoom, providers, roomsEnabled: false })).toBe(
      true,
    );
  });

  it("prefers enabled Grok Build for handoff and lists other live agents separately", () => {
    const entries = deriveProviderInstanceEntries([
      snapshot({ instanceId: "codex", driver: "codex", displayName: "Codex" }),
      snapshot({ instanceId: "cursor", driver: "cursor", displayName: "Grok Build" }),
      snapshot({ instanceId: "claudeAgent", driver: "claudeAgent", displayName: "Claude" }),
      snapshot({
        instanceId: "opencode",
        driver: "opencode",
        displayName: "OpenCode",
        enabled: false,
      }),
    ]);

    const options = resolveRetiredGrokHandoffOptions(entries);
    expect(options.grokBuildEntry?.instanceId).toBe("cursor");
    expect(options.preferredEntry?.instanceId).toBe("cursor");
    expect(options.otherLiveEntries.map((entry) => entry.instanceId)).toEqual([
      "codex",
      "claudeAgent",
    ]);
  });
});
