import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@threadlines/contracts";
import { createModelCapabilities } from "@threadlines/shared/model";
import { assert, describe, it } from "@effect/vitest";

import { hydrateCachedProvider, isCachedProviderCorrelated } from "./providerStatusCache.ts";

const emptyCapabilities = createModelCapabilities({ optionDescriptors: [] });
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CLAUDE_AGENT_DRIVER = ProviderDriverKind.make("claudeAgent");

const makeProvider = (
  provider: ProviderDriverKind,
  overrides?: Partial<ServerProvider>,
): ServerProvider => ({
  instanceId: defaultInstanceIdForDriver(provider),
  driver: provider,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-11T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

describe("providerStatusCache", () => {
  it("rejects cached snapshots that are not correlated to the fallback instance", () => {
    const fallbackCodex = makeProvider(CODEX_DRIVER, {
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
    });
    const legacyCachedCodex = {
      provider: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-04-10T12:00:00.000Z",
      models: [
        {
          slug: "cached-legacy-model",
          name: "Cached Legacy Model",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
      slashCommands: [],
      skills: [],
    } as unknown as ServerProvider;
    const mismatchedCachedCodex = makeProvider(CODEX_DRIVER, {
      instanceId: ProviderInstanceId.make("codex_personal"),
    });

    assert.strictEqual(
      isCachedProviderCorrelated({
        cachedProvider: legacyCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      false,
    );
    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: legacyCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      fallbackCodex,
    );
    assert.strictEqual(
      isCachedProviderCorrelated({
        cachedProvider: mismatchedCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      false,
    );
    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: mismatchedCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      fallbackCodex,
    );
  });

  it("strips stale chat ownership proof from cached usage and respects pending Claude driver usage", () => {
    const usageWithProof = {
      source: "claude-oauth-usage" as const,
      checkedAt: "2026-04-10T12:00:00.000Z",
      matchesChatAccount: true as const,
      limits: [],
      tokenUsage: {
        checkedAt: "2026-04-10T12:00:00.000Z",
        scope: "local" as const,
        dailyBuckets: [{ startDate: "2026-04-09", tokens: 1200 }],
        summary: { lifetimeTokens: 1200, peakDailyTokens: 1200 },
      },
    };
    const cachedCodex = makeProvider(CODEX_DRIVER, {
      accountUsage: usageWithProof,
    });
    const pendingCodex = makeProvider(CODEX_DRIVER, {
      status: "warning",
      statusReason: "provider_probe_pending",
      installed: false,
      auth: { status: "unknown" },
    });
    const hydratedCodex = hydrateCachedProvider({
      cachedProvider: cachedCodex,
      fallbackProvider: pendingCodex,
    });
    assert.strictEqual(hydratedCodex.accountUsage?.matchesChatAccount, undefined);
    assert.deepStrictEqual(hydratedCodex.accountUsage?.tokenUsage, usageWithProof.tokenUsage);

    const cachedClaude = makeProvider(CLAUDE_AGENT_DRIVER, {
      accountUsage: usageWithProof,
    });
    const pendingClaudeWithoutCalendar = makeProvider(CLAUDE_AGENT_DRIVER, {
      status: "warning",
      statusReason: "provider_probe_pending",
      installed: false,
      auth: { status: "unknown" },
    });
    assert.strictEqual(
      hydrateCachedProvider({
        cachedProvider: cachedClaude,
        fallbackProvider: pendingClaudeWithoutCalendar,
      }).accountUsage,
      undefined,
    );

    const seededUsage = {
      source: "claude-oauth-usage" as const,
      checkedAt: "2026-04-10T12:00:00.000Z",
      limits: [],
    };
    const pendingClaudeWithSeededUsage = makeProvider(CLAUDE_AGENT_DRIVER, {
      status: "warning",
      statusReason: "provider_probe_pending",
      installed: false,
      auth: { status: "unknown" },
      accountUsage: seededUsage,
    });
    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: cachedClaude,
        fallbackProvider: pendingClaudeWithSeededUsage,
      }).accountUsage,
      seededUsage,
    );
  });

  it("drops session-bound live chat auth capabilities when hydrating cached snapshots", () => {
    const cachedFailedClaude = makeProvider(CLAUDE_AGENT_DRIVER, {
      status: "warning",
      auth: {
        status: "unauthenticated",
        type: "max",
        email: "user@example.com",
        capabilities: {
          chat: { status: "unavailable", detail: "Chat sign-in expired. Sign in again." },
          usage: { status: "verified", detail: "Usage verified." },
        },
      },
    });
    const pendingClaude = makeProvider(CLAUDE_AGENT_DRIVER, {
      status: "warning",
      statusReason: "provider_probe_pending",
      installed: false,
      auth: { status: "unknown" },
    });
    const hydratedFailed = hydrateCachedProvider({
      cachedProvider: cachedFailedClaude,
      fallbackProvider: pendingClaude,
    });
    assert.strictEqual(hydratedFailed.auth.capabilities?.chat, undefined);
    assert.deepStrictEqual(hydratedFailed.auth.capabilities?.usage, {
      status: "verified",
      detail: "Usage verified.",
    });

    const cachedVerifiedClaude = makeProvider(CLAUDE_AGENT_DRIVER, {
      auth: {
        status: "authenticated",
        type: "max",
        email: "user@example.com",
        capabilities: {
          chat: { status: "verified", detail: "Verified by a live chat." },
        },
      },
    });
    const hydratedVerified = hydrateCachedProvider({
      cachedProvider: cachedVerifiedClaude,
      fallbackProvider: pendingClaude,
    });
    assert.strictEqual(hydratedVerified.auth.capabilities, undefined);
  });
});
