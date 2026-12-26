import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { TransportUrlUnavailableError } from "../../rpc/transportError";
import { resolveRemoteWebSocketConnectionUrl } from "./api";
import { resolveRemotePairingTarget } from "./target";

const originalFetch = globalThis.fetch;

beforeEach(() => {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location: {
        origin: "https://app.example.com",
      },
    },
  });
  vi.restoreAllMocks();
});

describe("remote environment api", () => {
  it("derives backend urls and token from a pairing url", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl: "https://remote.example.com/pair#token=pairing-token",
      }),
    ).toEqual({
      kind: "direct",
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("accepts pairing urls that still use a query token", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl: "https://remote.example.com/pair?token=pairing-token",
      }),
    ).toEqual({
      kind: "direct",
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("derives backend urls from a host and pairing code", () => {
    expect(
      resolveRemotePairingTarget({
        host: "https://remote.example.com",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      kind: "direct",
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("preserves host ports when normalizing a bare host input", () => {
    expect(
      resolveRemotePairingTarget({
        host: "myserver.com:3000",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      kind: "direct",
      credential: "pairing-token",
      httpBaseUrl: "https://myserver.com:3000/",
      wsBaseUrl: "wss://myserver.com:3000/",
    });
  });

  it("tells a computer that cannot be reached from one that refuses the credential", async () => {
    const mint = () =>
      resolveRemoteWebSocketConnectionUrl({
        wsBaseUrl: "ws://10.0.0.5:3773/",
        httpBaseUrl: "http://10.0.0.5:3773/",
        bearerToken: "bearer-token",
      });

    // Asleep: the request gets no answer at all.
    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError("Failed to fetch")) as typeof fetch;
    await expect(mint()).rejects.toBeInstanceOf(TransportUrlUnavailableError);

    // Restarting or busy: something answers "not now".
    for (const status of [503, 429, 408]) {
      globalThis.fetch = vi.fn().mockResolvedValue(new Response("", { status })) as typeof fetch;
      await expect(mint()).rejects.toBeInstanceOf(TransportUrlUnavailableError);
    }

    // Cut off partway through the answer.
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.reject(new TypeError("network error")),
    } as unknown as Response) as typeof fetch;
    await expect(mint()).rejects.toBeInstanceOf(TransportUrlUnavailableError);

    // Something other than Threadlines answered at that address.
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(new Response("<html></html>", { status: 200 })) as typeof fetch;
    await expect(mint()).rejects.toBeInstanceOf(SyntaxError);

    // Awake, and the saved credential is no longer accepted.
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 }),
      ) as typeof fetch;
    await expect(mint()).rejects.toMatchObject({
      name: "RemoteEnvironmentAuthHttpError",
      status: 401,
    });
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});
