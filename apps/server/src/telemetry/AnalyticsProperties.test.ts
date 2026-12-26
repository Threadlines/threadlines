import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@threadlines/contracts";

import { BUILT_IN_DRIVERS } from "../provider/builtInDrivers.ts";
import {
  analyticsAgentProperties,
  classifyProviderFailure,
  normalizeAnalyticsModel,
  normalizeDevicePlatform,
  normalizePairedDeviceKind,
  providerReadinessProperties,
  providerTurnClientAnalyticsProperties,
  providerTurnClientFromSentFrom,
} from "./AnalyticsProperties.ts";

const providerSnapshot = (
  driver: string,
  overrides: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(driver),
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-02T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

describe("AnalyticsProperties", () => {
  it("keeps known public model slugs", () => {
    assert.deepStrictEqual(normalizeAnalyticsModel(" GPT-5.4 "), {
      model: "gpt-5.4",
      modelKind: "known",
      modelFamily: "gpt",
    });
    assert.strictEqual(
      normalizeAnalyticsModel("claude-4.6-opus-high-thinking").model,
      "claude-4-6-opus-high-thinking",
    );
    assert.deepStrictEqual(normalizeAnalyticsModel("opus-4.6"), {
      model: "claude-opus-4-6",
      modelKind: "known",
      modelFamily: "claude",
    });
    assert.deepStrictEqual(normalizeAnalyticsModel("claude-opus-5-5[1m]"), {
      model: "claude-opus-5-5",
      modelKind: "known",
      modelFamily: "claude",
    });
    assert.strictEqual(
      normalizeAnalyticsModel("gpt-5.4[reasoning=xhigh,fast=true,context=1m]").model,
      "gpt-5.4",
    );
    assert.strictEqual(
      normalizeAnalyticsModel("openrouter/anthropic/claude-opus-5.5:batch").model,
      "claude-opus-5-5",
    );
  });

  it("redacts custom and provider-prefixed model strings", () => {
    assert.deepStrictEqual(normalizeAnalyticsModel("openai/private-gpt-5-prod"), {
      model: "custom",
      modelKind: "custom",
      modelFamily: "gpt",
    });
    assert.deepStrictEqual(normalizeAnalyticsModel("my-internal-model"), {
      model: "custom",
      modelKind: "custom",
      modelFamily: "other",
    });
    const privateNames = [
      // A public name behind a gateway nobody knows, or an Azure deployment.
      "acme-gateway/claude-sonnet-5-5",
      "acme-gateway/deepseek-v4-pro",
      "acme-gateway/big-pickle",
      "azure/gpt-5.4",
      "openrouter/acme/claude-sonnet-5-5",
      "openrouter/acme/deepseek-v4-pro",
      // A user's own model added under a public provider's name, or named
      // like a public one with no provider at all.
      "openai/gpt-5.4-acme-payroll",
      "gpt-5.4-acme-payroll",
      "gpt-4o-acme-payroll",
      "gpt-5x-sol",
      "gpt-oss-120b-acme",
      "google/gemini-2.5-acme-payroll",
      "gemini-4-acme",
      "muse-acme-payroll",
      "muse-4242-1717",
      "gpt-5-4242-1717",
      "grok-4-12-34-56-78",
      "mistral/mistral-small-12-34-56-78",
      "deepseek-v4-0101-0202-0303",
      "qwen3-12-34-56-78",
      "llama-4-12-34-56-78",
      "claude-sonnet-4-20999999",
      "claude-mythos-5-acme",
      "o3-acme",
      "deepseek-v4-4242",
      "qwen3-acme-payroll",
      "glm-5.3-acme",
      "kimi-k3-acme",
      "minimax-m3-acme",
      "llama-4-acme",
      // Private bracket traits or unknown colon modifiers.
      "gpt-5.4[acme=secret]",
      "cloudflare-workers-ai/@cf/openai/gpt-oss-120b[acme=secret]",
      "claude-opus-5-5[acme]",
      "gpt-5.4:acme",
      // Bare single English words from the catalog stay custom without a provider.
      "apex",
      "fusion",
      "openai/gpt-5.4-123456789012",
      // Whatever made a long name private may be past the cut.
      `gpt-5-${"a".repeat(96)}:acme`,
    ];
    for (const name of privateNames) {
      assert.strictEqual(normalizeAnalyticsModel(name).model, "custom", name);
    }
  });

  it("names public models across OpenCode, fx, Pi, and community agents", () => {
    // A user-added model under a public provider stays custom everywhere.
    assert.strictEqual(
      normalizeAnalyticsModel("deepseek/deepseek-acme-payroll", "pi").model,
      "custom",
    );
    assert.strictEqual(
      normalizeAnalyticsModel("deepseek/deepseek-acme-payroll", "opencode").model,
      "custom",
    );
    // Azure stays custom outside built-in Pi.
    assert.strictEqual(normalizeAnalyticsModel("azure/gpt-5.4", "opencode").model, "custom");
    assert.strictEqual(normalizeAnalyticsModel("azure/gpt-5.4", "pi").model, "gpt-5.4");
  });

  it("names a community agent by its registry id", () => {
    assert.deepStrictEqual(
      analyticsAgentProperties({ provider: "acpRegistry", communityAgentId: "pi-acp" }),
      { provider: "acpRegistry", communityAgentId: "pi-acp" },
    );
    assert.deepStrictEqual(analyticsAgentProperties({ provider: "codex" }), {
      provider: "codex",
    });
    assert.deepStrictEqual(
      analyticsAgentProperties({ provider: "acpRegistry", communityAgentId: "/Users/someone" }),
      { provider: "acpRegistry" },
    );
    assert.deepStrictEqual(
      analyticsAgentProperties({
        provider: "acpRegistry",
        communityAgentId: "pi-acp",
        prefix: "source",
      }),
      { sourceProvider: "acpRegistry", sourceCommunityAgentId: "pi-acp" },
    );
  });

  it("categorizes provider failures without exposing raw messages", () => {
    assert.strictEqual(
      classifyProviderFailure({ message: "API Error: 429 rate limit exceeded" }),
      "rate_limit",
    );
    assert.strictEqual(
      classifyProviderFailure({ errorClass: "authentication_error", message: "raw detail" }),
      "auth",
    );
    assert.strictEqual(
      classifyProviderFailure({ message: "Context window exceeded for this request" }),
      "context_length",
    );
    // The agent's own code beats both the error class and the wording.
    assert.strictEqual(
      classifyProviderFailure({
        category: "context_length",
        errorClass: "authentication_error",
        message: "Please sign in again",
      }),
      "context_length",
    );
    // A stop reason alone still names the failure.
    assert.strictEqual(classifyProviderFailure({ reason: "rate_limit" }), "rate_limit");
  });

  it("categorizes the failures providers actually report", () => {
    const cases = [
      // Folder names are arbitrary words; only the provider's wording counts.
      ['Path "/Users/someone/model" does not exist', "missing_directory"],
      ['Path "/Users/someone/auth-login-fix" does not exist', "missing_directory"],
      [
        "Provider adapter process error (claudeAgent) for thread t1: This thread's folder no longer exists: /Users/someone/network-tools",
        "missing_directory",
      ],
      // A refused connection is a network fault, not a model refusing.
      ["connection refused by the proxy", "network"],
      // A generic internal error defers to the cause it wraps.
      ["Internal error: connection refused", "network"],
      ["Internal error: spawn /usr/local/bin/claude ENOENT", "not_installed"],
    ] as const;
    for (const [message, category] of cases) {
      assert.strictEqual(
        classifyProviderFailure({ errorClass: "provider_error", message }),
        category,
        message,
      );
    }
    assert.strictEqual(
      classifyProviderFailure({ errorClass: "provider_error", message: "Something odd happened" }),
      "provider_error",
    );
  });

  it("summarizes whether an agent is ready without account details", () => {
    const codexSignedIn = providerSnapshot("codex", {
      auth: { status: "authenticated", email: "someone@example.com", label: "ChatGPT Pro" },
    });
    const claudeSignedOut = providerSnapshot("claudeAgent", {
      status: "warning",
      auth: { status: "unauthenticated" },
    });
    assert.deepStrictEqual(providerReadinessProperties([codexSignedIn, claudeSignedOut]), {
      anyAgentInstalled: true,
      anyAgentSignedIn: true,
      anyAgentReady: true,
      anyAgentCheckTimedOut: false,
      claudeEnabled: true,
      claudeInstalled: true,
      claudeSignedIn: "no",
      codexEnabled: true,
      codexInstalled: true,
      codexSignedIn: "yes",
    });

    // Nothing usable: Codex missing, Claude turned off in Settings.
    assert.deepStrictEqual(
      providerReadinessProperties([
        providerSnapshot("codex", {
          installed: false,
          status: "error",
          auth: { status: "unknown" },
        }),
        providerSnapshot("claudeAgent", { enabled: false }),
      ]),
      {
        anyAgentInstalled: false,
        anyAgentSignedIn: false,
        anyAgentReady: false,
        anyAgentCheckTimedOut: false,
        claudeEnabled: false,
        claudeInstalled: false,
        claudeSignedIn: "unknown",
        codexEnabled: true,
        codexInstalled: false,
        codexSignedIn: "unknown",
      },
    );
  });

  it("names every built-in agent, and community agents together without naming them", () => {
    for (const { driverKind } of BUILT_IN_DRIVERS) {
      const properties = providerReadinessProperties([providerSnapshot(driverKind)]);
      assert.isTrue(
        Object.keys(properties).some((key) => key.endsWith("Enabled")),
        `${driverKind} has no readiness properties of its own`,
      );
    }

    const communityAgent = (id: string, overrides: Partial<ServerProvider> = {}) =>
      providerSnapshot("acpRegistry", {
        instanceId: ProviderInstanceId.make(`acp-${id}`),
        ...overrides,
      });
    const properties = providerReadinessProperties([
      communityAgent("pi-acp"),
      communityAgent("kimi-cli", { installed: false, auth: { status: "unknown" } }),
    ]);
    assert.include(properties, {
      communityAgentEnabled: true,
      communityAgentInstalled: true,
      communityAgentSignedIn: "yes",
    });
    assert.notInclude(JSON.stringify(properties), "pi-acp");
    assert.notInclude(JSON.stringify(properties), "kimi-cli");
  });

  it("does not count an agent whose check timed out as ready", () => {
    const properties = providerReadinessProperties([
      providerSnapshot("codex", {
        status: "warning",
        statusReason: "provider_probe_timeout",
        auth: { status: "unknown" },
      }),
    ]);
    assert.strictEqual(properties.anyAgentInstalled, true);
    assert.strictEqual(properties.anyAgentReady, false);
    assert.strictEqual(properties.anyAgentCheckTimedOut, true);
  });

  it("normalizes paired device kinds, platforms, and turn client metadata without leaking names", () => {
    assert.strictEqual(normalizePairedDeviceKind("Will's custom device"), "other");
    assert.strictEqual(normalizeDevicePlatform("iOS 18.4.1 (Build 22E240)"), "unknown");

    const phoneClient = providerTurnClientFromSentFrom({
      kind: "phone",
      name: "Will's iPhone 16 Pro",
      os: "iOS",
    });
    assert.deepStrictEqual(phoneClient, { kind: "phone", platform: "ios" });
    assert.deepStrictEqual(providerTurnClientAnalyticsProperties(phoneClient), {
      clientKind: "phone",
      clientPlatform: "ios",
    });

    const remoteComputerClient = providerTurnClientFromSentFrom({
      kind: "computer",
      name: "Work MacBook",
      os: "CustomCorpOS 9",
      place: "elsewhere",
    });
    assert.deepStrictEqual(remoteComputerClient, {
      kind: "computer",
      place: "elsewhere",
      platform: "unknown",
    });
    assert.deepStrictEqual(providerTurnClientAnalyticsProperties(remoteComputerClient), {
      clientKind: "computer",
      clientPlace: "elsewhere",
      clientPlatform: "unknown",
    });
    assert.strictEqual(providerTurnClientFromSentFrom(undefined), undefined);
    assert.deepStrictEqual(providerTurnClientAnalyticsProperties(undefined), {});
  });
});
