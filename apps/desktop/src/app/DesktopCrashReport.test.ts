import { assert, describe, it } from "@effect/vitest";

import { redactSecrets, resolveTelemetryConsent } from "./DesktopCrashReport.ts";

describe("redactSecrets", () => {
  it("cuts values after credential-shaped labels", () => {
    assert.equal(
      redactSecrets("Error: connect failed api_key=sk-live-123 token: abc.def password=hunter2"),
      "Error: connect failed api_key=[redacted] token: [redacted] password=[redacted]",
    );
  });

  it("leaves ordinary error text alone", () => {
    const text = "EADDRINUSE: address already in use 127.0.0.1:3773";
    assert.equal(redactSecrets(text), text);
  });
});

describe("resolveTelemetryConsent", () => {
  it("honors usageAnalyticsEnabled from settings", () => {
    assert.isFalse(
      resolveTelemetryConsent({
        envOverride: undefined,
        throwawayRun: false,
        rawSettingsJson: JSON.stringify({ usageAnalyticsEnabled: false }),
      }),
    );
  });

  it("lets the env override disable telemetry", () => {
    assert.isFalse(
      resolveTelemetryConsent({
        envOverride: "false",
        throwawayRun: false,
        rawSettingsJson: JSON.stringify({ usageAnalyticsEnabled: true }),
      }),
    );
  });

  it("sends nothing from a throwaway run", () => {
    assert.isFalse(
      resolveTelemetryConsent({
        envOverride: undefined,
        throwawayRun: true,
        rawSettingsJson: undefined,
      }),
    );
  });

  it("reads JSONC settings the way the server does", () => {
    assert.isFalse(
      resolveTelemetryConsent({
        envOverride: undefined,
        throwawayRun: false,
        rawSettingsJson: `{
          // telemetry disabled by hand
          "usageAnalyticsEnabled": false,
        }`,
      }),
    );
  });

  it("fails closed when an existing settings file is malformed or unreadable", () => {
    assert.isFalse(
      resolveTelemetryConsent({
        envOverride: undefined,
        throwawayRun: false,
        rawSettingsJson: "not json",
      }),
    );
    assert.isFalse(
      resolveTelemetryConsent({
        envOverride: undefined,
        throwawayRun: false,
        rawSettingsJson: undefined,
        settingsReadFailed: true,
      }),
    );
  });
});
