import { afterEach, expect, it, vi } from "vite-plus/test";
import { reconcilePushAlerts, usePushAlertsStore } from "./pushAlerts";

const fixtures = vi.hoisted(() => ({
  record: {
    environmentId: "env-1",
    relay: {
      version: 2,
      hostId: "host",
      relayOrigin: "https://relay.example.test",
      deviceId: "old",
    },
  },
  register: vi.fn(),
}));

vi.mock("../environments/runtime", () => ({
  getSavedEnvironmentRecord: () => fixtures.record,
  listSavedEnvironmentRecords: () => [fixtures.record],
  readEnvironmentConnection: () => ({ client: { push: { register: fixtures.register } } }),
  readEnvironmentDescriptor: () => ({ capabilities: { pushAlerts: true } }),
}));
vi.mock("../environments/runtime/relayCredentials", () => ({
  readRelayDeviceCredentials: async () => ({ deviceSecret: "test-secret" }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  fixtures.register.mockReset();
  usePushAlertsStore.setState({ enabled: false, statusByEnvironmentId: {} });
});

it.each(["replaced", "superseded", "accepted"])(
  "registers on the computer only for a current relay PUT (%s)",
  async (outcome) => {
    fixtures.record = { ...fixtures.record, relay: { ...fixtures.record.relay, deviceId: "old" } };
    vi.stubGlobal("window", {
      PushManager: {},
      location: { origin: "https://app.threadlines.dev" },
    });
    vi.stubGlobal("Notification", { permission: "granted" });
    vi.stubGlobal("navigator", {
      serviceWorker: {
        register: async () => ({
          pushManager: {
            getSubscription: async () => ({
              endpoint: "https://web.push.apple.com/phone",
              getKey: () => new Uint8Array([1, 2, 3]).buffer,
              options: {},
            }),
          },
        }),
        ready: Promise.resolve(),
      },
    });
    const put = vi.fn(() => {
      if (outcome === "replaced") {
        fixtures.record = {
          ...fixtures.record,
          relay: { ...fixtures.record.relay, deviceId: "new" },
        };
      }
      return Response.json({ registered: outcome !== "superseded" });
    });
    vi.stubGlobal("fetch", async (url: URL) =>
      url.pathname.endsWith("/key") ? Response.json({ keyId: "key", publicKey: "AQID" }) : put(),
    );
    fixtures.register.mockResolvedValue(undefined);
    usePushAlertsStore.setState({ enabled: true });
    await reconcilePushAlerts();
    expect(put).toHaveBeenCalledOnce();
    expect(fixtures.register).toHaveBeenCalledTimes(outcome === "accepted" ? 1 : 0);
    if (outcome === "accepted") {
      expect(fixtures.register).toHaveBeenCalledWith(expect.objectContaining({ opensCi: true }));
    }
  },
);
