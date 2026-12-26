import { generateStoredKeyPair } from "@threadlines/shared/relaySecure";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMemoryStorage } from "../lib/storage";
import { useLocalNetworkAccessStore } from "../localNetworkAccess";
import { askForLocalNetwork, type SecureRelayTarget } from "./secureRelaySocket";

const PRIVATE = "ws://192.168.1.20:3773/relay/direct/device-1";
const TAILSCALE = "wss://studio.tailnet.ts.net/relay/direct/device-1";

describe("private addresses on an https page", () => {
  beforeEach(() => {
    vi.stubGlobal("location", { protocol: "https:" });
    vi.stubGlobal("localStorage", createMemoryStorage());
  });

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

  it("dials only private routes on the user's tap when access is prompt", async () => {
    const dialed: string[] = [];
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
    useLocalNetworkAccessStore.setState({ access: "prompt" });

    void askForLocalNetwork(await computer());

    await vi.waitFor(() => expect(dialed).toEqual([PRIVATE]));
  });

  it("drops the tap's own attempt once the user allows it", async () => {
    const sockets: Array<{ closed: boolean }> = [];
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
