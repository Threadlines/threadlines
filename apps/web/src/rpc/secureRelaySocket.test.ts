import { generateStoredKeyPair } from "@threadlines/shared/relaySecure";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { useLocalNetworkAccessStore } from "../localNetworkAccess";
import {
  askForLocalNetwork,
  probeDirectRoutes,
  type SecureRelayTarget,
  SecureRelaySocket,
} from "./secureRelaySocket";

const PRIVATE = "ws://192.168.1.20:3773/relay/direct/device-1";
const TAILSCALE = "wss://studio.tailnet.ts.net/relay/direct/device-1";

describe("private addresses on an https page", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    useLocalNetworkAccessStore.setState({ access: null });
  });

  const computer = async (): Promise<SecureRelayTarget> => {
    const [host, deviceKey] = await Promise.all([generateStoredKeyPair(), generateStoredKeyPair()]);
    return {
      hostId: "host-1",
      deviceId: "device-1",
      hostPublicKey: host.publicKey,
      deviceKey,
      directRoutes: [PRIVATE, TAILSCALE],
      relay: null,
    };
  };

  const connect = (target: SecureRelayTarget) =>
    new SecureRelaySocket("wss://relay.test", { resolveTarget: async () => target });

  // What dials, the browser's permission at that moment, and the routes it tries.
  it.each([
    ["a connection", "prompt", [TAILSCALE], connect],
    ["a connection", "granted", [PRIVATE, TAILSCALE], connect],
    ["a check for a direct route", "prompt", [TAILSCALE], probeDirectRoutes],
    ["a check for a direct route", "granted", [PRIVATE, TAILSCALE], probeDirectRoutes],
    ["the user's tap", "prompt", [PRIVATE], askForLocalNetwork],
  ] as const)("%s, with access at %s, dials %j", async (_name, access, routes, dial) => {
    const dialed: string[] = [];
    vi.stubGlobal("location", { protocol: "https:" });
    vi.stubGlobal(
      "WebSocket",
      class extends EventTarget {
        constructor(url: string) {
          super();
          dialed.push(url);
          queueMicrotask(() => this.dispatchEvent(new CloseEvent("close", { code: 1006 })));
        }
        close() {}
      },
    );
    useLocalNetworkAccessStore.setState({ access });

    void dial(await computer());

    await vi.waitFor(() => expect(dialed).toEqual(routes));
  });

  it("drops the tap's own attempt once the user allows it", async () => {
    const sockets: Array<{ closed: boolean }> = [];
    vi.stubGlobal("location", { protocol: "https:" });
    vi.stubGlobal(
      "WebSocket",
      class extends EventTarget {
        closed = false;
        constructor() {
          super();
          sockets.push(this);
        }
        close() {
          this.closed = true;
        }
      },
    );
    useLocalNetworkAccessStore.setState({ access: "prompt" });
    const asked = askForLocalNetwork(await computer());
    await vi.waitFor(() => expect(sockets).toMatchObject([{ closed: false }]));

    useLocalNetworkAccessStore.setState({ access: "granted" });

    await asked;
    expect(sockets).toMatchObject([{ closed: true }]);
  });
});
