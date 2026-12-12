import { describe, expect, it } from "vite-plus/test";

import type { RelayDeviceStatusProbe } from "../relayDevice";
import type { RelaySessionStatusProbe } from "../relaySessionStatus";
import {
  deriveSavedEnvironmentOverlayPhase,
  describeSavedEnvironmentOverlay,
  OVERLAY_INITIAL_GRACE_MS,
  OVERLAY_RECONNECT_GRACE_MS,
  type SavedEnvironmentOverlayInput,
} from "./SavedEnvironmentConnectionOverlay";

function makeInput(
  overrides: Partial<SavedEnvironmentOverlayInput> = {},
): SavedEnvironmentOverlayInput {
  return {
    connectionState: "disconnected",
    authState: "unknown",
    online: true,
    hasConnectedThisLoad: false,
    msSinceDisconnect: 60_000,
    probe: null,
    ...overrides,
  };
}

function statusProbe(
  overrides: Partial<{
    exists: boolean;
    expired: boolean;
    desktopConnected: boolean;
  }> = {},
): RelaySessionStatusProbe {
  return {
    kind: "status",
    status: {
      exists: true,
      expired: false,
      desktopConnected: true,
      ...overrides,
    },
  };
}

function deviceProbe(
  overrides: Partial<{
    hostOnline: boolean;
    revoked: boolean;
    limited: boolean;
    relayBusy: boolean;
  }> = {},
): RelayDeviceStatusProbe {
  return {
    kind: "status",
    status: { hostOnline: true, revoked: false, limited: false, relayBusy: false, ...overrides },
  };
}

describe("deriveSavedEnvironmentOverlayPhase", () => {
  it("offers a manual retry without a spinner when automatic retries pause", () => {
    const input = makeInput({
      retriesPaused: true,
      deviceProbe: deviceProbe({ hostOnline: false }),
    });
    expect(deriveSavedEnvironmentOverlayPhase(input)).toBe("retries-paused");
    expect(
      describeSavedEnvironmentOverlay("retries-paused", { label: "PC", isRelay: true }),
    ).toMatchObject({
      showRetry: true,
      showSpinner: false,
    });
    expect(
      deriveSavedEnvironmentOverlayPhase({
        ...input,
        deviceProbe: deviceProbe({ revoked: true }),
      }),
    ).toBe("access-removed");
  });

  it("stays hidden while connected", () => {
    expect(deriveSavedEnvironmentOverlayPhase(makeInput({ connectionState: "connected" }))).toBe(
      "hidden",
    );
  });

  it("stays hidden during the initial connect grace period", () => {
    expect(
      deriveSavedEnvironmentOverlayPhase(
        makeInput({ msSinceDisconnect: OVERLAY_INITIAL_GRACE_MS - 1 }),
      ),
    ).toBe("hidden");
    expect(
      deriveSavedEnvironmentOverlayPhase(
        makeInput({ msSinceDisconnect: OVERLAY_INITIAL_GRACE_MS }),
      ),
    ).toBe("connecting");
  });

  it("waits out brief reconnect blips after a live session", () => {
    expect(
      deriveSavedEnvironmentOverlayPhase(
        makeInput({
          hasConnectedThisLoad: true,
          msSinceDisconnect: OVERLAY_RECONNECT_GRACE_MS - 1,
        }),
      ),
    ).toBe("hidden");
    expect(
      deriveSavedEnvironmentOverlayPhase(
        makeInput({
          hasConnectedThisLoad: true,
          msSinceDisconnect: OVERLAY_RECONNECT_GRACE_MS,
        }),
      ),
    ).toBe("reconnecting");
  });

  it("reports the desktop as offline when the relay has no desktop peer", () => {
    expect(
      deriveSavedEnvironmentOverlayPhase(
        makeInput({ probe: statusProbe({ desktopConnected: false }) }),
      ),
    ).toBe("desktop-offline");
    expect(
      deriveSavedEnvironmentOverlayPhase(
        makeInput({ probe: statusProbe({ desktopConnected: true }) }),
      ),
    ).toBe("connecting");
  });

  it("treats missing or expired relay sessions as terminal without waiting out the grace period", () => {
    expect(
      deriveSavedEnvironmentOverlayPhase(
        makeInput({ msSinceDisconnect: 0, probe: statusProbe({ exists: false }) }),
      ),
    ).toBe("link-expired");
    expect(
      deriveSavedEnvironmentOverlayPhase(
        makeInput({ msSinceDisconnect: 0, probe: statusProbe({ expired: true }) }),
      ),
    ).toBe("link-expired");
    expect(
      deriveSavedEnvironmentOverlayPhase(
        makeInput({ msSinceDisconnect: 0, probe: { kind: "unauthorized" } }),
      ),
    ).toBe("link-expired");
    expect(
      deriveSavedEnvironmentOverlayPhase(
        makeInput({ msSinceDisconnect: 0, authState: "requires-auth" }),
      ),
    ).toBe("link-expired");
  });

  it("tells removed devices and used-up allowances apart from an offline computer", () => {
    expect(
      deriveSavedEnvironmentOverlayPhase(
        makeInput({ msSinceDisconnect: 0, deviceProbe: deviceProbe({ revoked: true }) }),
      ),
    ).toBe("access-removed");
    expect(
      deriveSavedEnvironmentOverlayPhase(
        makeInput({ msSinceDisconnect: 0, deviceProbe: { kind: "unauthorized" } }),
      ),
    ).toBe("link-expired");
    expect(
      deriveSavedEnvironmentOverlayPhase(
        makeInput({ msSinceDisconnect: 0, deviceProbe: deviceProbe({ limited: true }) }),
      ),
    ).toBe("daily-limit");
    expect(
      deriveSavedEnvironmentOverlayPhase(
        makeInput({ msSinceDisconnect: 0, deviceProbe: deviceProbe({ relayBusy: true }) }),
      ),
    ).toBe("relay-busy");
    expect(
      deriveSavedEnvironmentOverlayPhase(
        makeInput({ deviceProbe: deviceProbe({ hostOnline: false }) }),
      ),
    ).toBe("desktop-offline");
  });

  it("waits for Allow before treating a new code join as a connection problem", () => {
    expect(
      deriveSavedEnvironmentOverlayPhase(
        makeInput({ awaitingApproval: true, authState: "requires-auth" }),
      ),
    ).toBe("awaiting-approval");
  });

  it("reports browser offline over relay probe results", () => {
    expect(
      deriveSavedEnvironmentOverlayPhase(
        makeInput({ online: false, probe: statusProbe({ desktopConnected: false }) }),
      ),
    ).toBe("browser-offline");
  });

  it("ignores unreachable probes and keeps reconnecting", () => {
    expect(
      deriveSavedEnvironmentOverlayPhase(
        makeInput({
          hasConnectedThisLoad: true,
          probe: { kind: "unreachable", message: "fetch failed" },
        }),
      ),
    ).toBe("reconnecting");
  });
});

describe("a computer the user disconnected", () => {
  it("says it stays disconnected and offers Connect, without a spinner or a wait", () => {
    const phase = deriveSavedEnvironmentOverlayPhase(
      makeInput({ disconnectedByUser: true, hasConnectedThisLoad: true, msSinceDisconnect: 0 }),
    );
    expect(phase).toBe("disconnected-by-user");
    // A sign-in that is gone still says so: Connect could not fix it.
    expect(
      deriveSavedEnvironmentOverlayPhase(
        makeInput({ disconnectedByUser: true, authState: "requires-auth" }),
      ),
    ).toBe("link-expired");
    expect(
      describeSavedEnvironmentOverlay("disconnected-by-user", {
        label: "Denys's MacBook Pro",
        isRelay: false,
      }),
    ).toMatchObject({
      title: "Disconnected from Denys's MacBook Pro",
      showSpinner: false,
      showRetry: true,
      retryLabel: "Connect",
    });
  });
});

describe("describeSavedEnvironmentOverlay", () => {
  it("offers re-pair instructions for expired phone links", () => {
    const copy = describeSavedEnvironmentOverlay("link-expired", {
      label: "MacBook",
      isRelay: true,
    });
    expect(copy.title).toBe("This link doesn't work anymore");
    expect(copy.showRetry).toBe(false);
    expect(copy.description).toContain("Connect a device");
  });

  it("offers retry while the desktop is offline", () => {
    const copy = describeSavedEnvironmentOverlay("desktop-offline", {
      label: "MacBook",
      isRelay: true,
    });
    expect(copy.title).toBe("Can't reach your computer");
    expect(copy.showRetry).toBe(true);
    expect(copy.description).toContain("Open Threadlines on it");
  });

  it("shows a calm replaced state without a spinner when another window took over", () => {
    expect(
      deriveSavedEnvironmentOverlayPhase(
        makeInput({
          replacedByAnotherWindow: true,
          hasConnectedThisLoad: true,
          msSinceDisconnect: 0,
        }),
      ),
    ).toBe("replaced");
    expect(
      describeSavedEnvironmentOverlay("replaced", {
        label: "MacBook",
        isRelay: true,
      }),
    ).toMatchObject({
      title: "Connected in another window",
      showSpinner: false,
      showRetry: true,
      retryLabel: "Reconnect here",
    });
  });

  it("recommends Tailscale HTTPS instead of mixed-content Same network on https pages", () => {
    const httpsCopy = describeSavedEnvironmentOverlay("daily-limit", {
      label: "MacBook",
      isRelay: true,
      isHttpsPage: true,
    });
    expect(httpsCopy.description).toContain("Tailscale HTTPS");
    expect(httpsCopy.description).not.toContain("Same network");

    const httpCopy = describeSavedEnvironmentOverlay("daily-limit", {
      label: "MacBook",
      isRelay: true,
      isHttpsPage: false,
    });
    expect(httpCopy.description).toContain("Same network");
  });
});
