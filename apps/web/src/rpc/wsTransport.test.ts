import { DEFAULT_SERVER_SETTINGS, ServerSettings, WS_METHODS } from "@threadlines/contracts";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  __resetClientTracingForTests,
  configureClientTracing,
} from "../observability/clientTracing";
import {
  getSlowRpcAckRequests,
  resetRequestLatencyStateForTests,
  setSlowRpcAckThresholdMsForTests,
} from "../rpc/requestLatencyState";
import {
  getWsConnectionStatus,
  getWsConnectionUiState,
  resetWsConnectionStateForTests,
} from "../rpc/wsConnectionState";
import {
  TransportRequestLostError,
  TransportRequestTimeoutError,
  TransportRequestRetriesExhaustedError,
  TransportUrlUnavailableError,
} from "./transportError";
import { createWsRpcClient } from "./wsRpcClient";
import { WsTransport } from "./wsTransport";

const encodeServerSettings = Schema.encodeSync(ServerSettings);

type WsEventType = "open" | "message" | "close" | "error";
type WsEvent = { code?: number; data?: unknown; reason?: string; type?: string };
type WsListener = (event?: WsEvent) => void;

const sockets: MockWebSocket[] = [];

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = MockWebSocket.CONNECTING;
  /** Simulates a half-open socket: close() never lands and never emits. */
  ignoreClose = false;
  readonly sent: string[] = [];
  readonly protocols: string | string[] | undefined;
  readonly url: string;
  private readonly listeners = new Map<WsEventType, Set<WsListener>>();

  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = protocols;
    sockets.push(this);
  }

  addEventListener(type: WsEventType, listener: WsListener) {
    const listeners = this.listeners.get(type) ?? new Set<WsListener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: WsEventType, listener: WsListener) {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close(code = 1000, reason = "") {
    if (this.ignoreClose) {
      return;
    }
    this.readyState = MockWebSocket.CLOSED;
    this.emit("close", { code, reason, type: "close" });
  }

  open() {
    this.readyState = MockWebSocket.OPEN;
    this.emit("open", { type: "open" });
  }

  serverMessage(data: unknown) {
    this.emit("message", { data, type: "message" });
  }

  error() {
    this.emit("error", { type: "error" });
  }

  private emit(type: WsEventType, event?: WsEvent) {
    const listeners = this.listeners.get(type);
    if (!listeners) return;
    for (const listener of listeners) {
      listener(event);
    }
  }
}

const originalWebSocket = globalThis.WebSocket;
const originalFetch = globalThis.fetch;
const transports: WsTransport[] = [];

function getSocket(): MockWebSocket {
  const socket = sockets.at(-1);
  if (!socket) {
    throw new Error("Expected a websocket instance");
  }
  return socket;
}

async function waitFor(assertion: () => void, timeoutMs = 1_000): Promise<void> {
  const startedAt = Date.now();
  for (;;) {
    try {
      assertion();
      return;
    } catch (error) {
      if (Date.now() - startedAt >= timeoutMs) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

function createTransport(...args: ConstructorParameters<typeof WsTransport>): WsTransport {
  const transport = new WsTransport(...args);
  transports.push(transport);
  return transport;
}

beforeEach(() => {
  vi.useRealTimers();
  sockets.length = 0;
  transports.length = 0;
  resetRequestLatencyStateForTests();
  resetWsConnectionStateForTests();

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location: {
        origin: "http://localhost:3020",
        hostname: "localhost",
        port: "3020",
        protocol: "http:",
      },
      desktopBridge: undefined,
    },
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { onLine: true },
  });

  globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
});

afterEach(async () => {
  await Promise.allSettled(transports.map((transport) => transport.dispose()));
  transports.length = 0;
  globalThis.WebSocket = originalWebSocket;
  globalThis.fetch = originalFetch;
  resetRequestLatencyStateForTests();
  resetWsConnectionStateForTests();
  await __resetClientTracingForTests();
  vi.restoreAllMocks();
});

describe("WsTransport", () => {
  it("normalizes root websocket urls to /ws and preserves query params", async () => {
    const transport = createTransport("ws://localhost:3020/?token=secret-token");

    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    expect(getSocket().url).toBe("ws://localhost:3020/ws?token=secret-token");
    await transport.dispose();
  });

  it("uses an explicit secure websocket base url", async () => {
    const transport = createTransport("wss://app.example.com");

    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    expect(getSocket().url).toBe("wss://app.example.com/ws");
    await transport.dispose();
  });

  it("uses an explicit insecure websocket base url for remote backends", async () => {
    const transport = createTransport("ws://192.168.1.44:3773");

    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    expect(getSocket().url).toBe("ws://192.168.1.44:3773/ws");
    await transport.dispose();
  });

  it("supports async websocket url providers", async () => {
    const transport = createTransport(async () => "wss://remote.example.com/?wsToken=dynamic");

    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    expect(getSocket().url).toBe("wss://remote.example.com/ws?wsToken=dynamic");
    await transport.dispose();
  });

  it("can preserve explicit websocket paths and pass subprotocols", async () => {
    const transport = createTransport(
      "wss://relay.threadlines.dev/v1/sessions/session-1/connect?role=device&mode=raw",
      undefined,
      {
        preservePath: true,
        protocols: ["threadlines-relay", "threadlines-token.device-token"],
      },
    );

    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    expect(getSocket().url).toBe(
      "wss://relay.threadlines.dev/v1/sessions/session-1/connect?role=device&mode=raw",
    );
    expect(getSocket().protocols).toEqual(["threadlines-relay", "threadlines-token.device-token"]);
    await transport.dispose();
  });

  it("tracks initial connection failures for the app error state", async () => {
    const transport = createTransport("ws://localhost:3020");

    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    const socket = getSocket();
    expect(getWsConnectionStatus()).toMatchObject({
      attemptCount: 1,
      phase: "connecting",
      socketUrl: "ws://localhost:3020/ws",
    });

    socket.error();
    socket.close(1006, "server unavailable");

    await waitFor(() => {
      expect(getWsConnectionStatus()).toMatchObject({
        closeCode: 1006,
        closeReason: "server unavailable",
        hasConnected: false,
        lastError: "Unable to connect to the Threadlines server WebSocket.",
        phase: "disconnected",
      });
    });
    expect(getWsConnectionUiState(getWsConnectionStatus())).toBe("error");

    await transport.dispose();
  });

  it("surfaces reconnecting state after a live socket disconnects", async () => {
    const transport = createTransport("ws://localhost:3020");

    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    const socket = getSocket();
    socket.open();

    await waitFor(() => {
      expect(getWsConnectionStatus()).toMatchObject({
        hasConnected: true,
        phase: "connected",
      });
    });

    socket.close(1013, "try again later");

    await waitFor(() => {
      expect(getWsConnectionStatus()).toMatchObject({
        closeReason: "try again later",
        hasConnected: true,
      });
    });
    expect(getWsConnectionUiState(getWsConnectionStatus())).toBe("reconnecting");

    await transport.dispose();
  });

  it("composes custom lifecycle handlers with default websocket state tracking", async () => {
    const onRetryScheduled = vi.fn();
    const onOpen = vi.fn();
    const onClose = vi.fn();
    const transport = createTransport("ws://localhost:3020", {
      onOpen,
      onRetryScheduled,
      onClose,
    });

    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    const socket = getSocket();
    socket.open();

    await waitFor(() => {
      expect(onOpen).toHaveBeenCalledOnce();
      expect(getWsConnectionStatus()).toMatchObject({
        hasConnected: true,
        phase: "connected",
      });
    });

    socket.close(1012, "service restart");

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledWith(
        {
          code: 1012,
          reason: "service restart",
        },
        {
          intentional: false,
        },
      );
      expect(getWsConnectionStatus()).toMatchObject({
        attemptCount: 2,
        closeReason: "service restart",
        phase: "connecting",
      });
    }, 2_000);

    expect(onRetryScheduled).toHaveBeenCalledOnce();
    const [delayMs] = onRetryScheduled.mock.calls[0]!;
    expect(delayMs).toBeGreaterThanOrEqual(850);
    expect(delayMs).toBeLessThanOrEqual(1_000);
    await transport.dispose();
  });

  it("uses the saved computer's delay for the socket and the countdown", async () => {
    const onRetryScheduled = vi.fn();
    const transport = createTransport("ws://localhost:3020", {
      reportsAppConnection: false,
      getRetryDelayMs: () => 30 * 60_000,
      onRetryScheduled,
    });
    await waitFor(() => expect(sockets).toHaveLength(1));
    getSocket().open();
    getSocket().close(1012, "service restart");
    await waitFor(() => expect(onRetryScheduled).toHaveBeenCalledWith(30 * 60_000));
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(sockets).toHaveLength(1);
    await transport.dispose();
  });

  it("keeps another computer's socket out of the app's own connection state", async () => {
    const app = createTransport("ws://localhost:3020");
    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    const appSocket = getSocket();
    appSocket.open();
    await waitFor(() => {
      expect(getWsConnectionStatus().phase).toBe("connected");
    });

    const onClose = vi.fn();
    const other = createTransport("ws://other-computer.test:3773", {
      reportsAppConnection: false,
      onClose,
    });
    await waitFor(() => {
      expect(sockets).toHaveLength(2);
    });
    const otherSocket = getSocket();
    otherSocket.open();
    otherSocket.close(1006, "computer went to sleep");

    // Its own handlers still hear it; this computer still reads connected.
    await waitFor(() => {
      expect(onClose).toHaveBeenCalled();
    });
    expect(getWsConnectionUiState(getWsConnectionStatus())).toBe("connected");
    expect(getWsConnectionStatus().socketUrl).toBe("ws://localhost:3020/ws");

    // And another computer coming back never hides this computer's own drop.
    appSocket.close(1006, "server restarted");
    await waitFor(() => {
      expect(getWsConnectionUiState(getWsConnectionStatus())).toBe("reconnecting");
    });
    const otherRetry = () =>
      sockets.findLast(
        (socket) =>
          socket.url.includes("other-computer.test") &&
          socket.readyState === MockWebSocket.CONNECTING,
      );
    await waitFor(() => {
      expect(otherRetry()).toBeDefined();
    }, 3_000);
    otherRetry()!.open();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(getWsConnectionUiState(getWsConnectionStatus())).toBe("reconnecting");

    await other.dispose();
    await app.dispose();
  });

  it("fires onFirstMessage once per socket connection", async () => {
    const onFirstMessage = vi.fn();
    const transport = createTransport("ws://localhost:3020", { onFirstMessage });

    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    const firstSocket = getSocket();
    firstSocket.open();
    expect(onFirstMessage).not.toHaveBeenCalled();

    firstSocket.serverMessage(JSON.stringify({ _tag: "Pong" }));
    firstSocket.serverMessage(JSON.stringify({ _tag: "Pong" }));
    expect(onFirstMessage).toHaveBeenCalledOnce();

    firstSocket.close(1006, "connection reset");
    await waitFor(() => {
      expect(sockets).toHaveLength(2);
    }, 2_000);

    const secondSocket = getSocket();
    secondSocket.open();
    secondSocket.serverMessage(JSON.stringify({ _tag: "Pong" }));
    expect(onFirstMessage).toHaveBeenCalledTimes(2);

    await transport.dispose();
  });

  it("does not report an intentional dispose as a reconnectable disconnect", async () => {
    const onClose = vi.fn();
    const transport = createTransport("ws://localhost:3020", {
      getConnectionLabel: () => "Remote Mac mini",
      onClose,
    });

    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    const socket = getSocket();
    socket.open();

    await waitFor(() => {
      expect(getWsConnectionStatus()).toMatchObject({
        connectionLabel: "Remote Mac mini",
        hasConnected: true,
        phase: "connected",
      });
    });

    await transport.dispose();

    expect(onClose).not.toHaveBeenCalled();
    expect(getWsConnectionStatus()).toMatchObject({
      connectionLabel: "Remote Mac mini",
      phase: "connected",
      reconnectPhase: "idle",
    });
  });

  it("reconnects the websocket session without disposing the transport", async () => {
    const transport = createTransport("ws://localhost:3020");

    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    const firstSocket = getSocket();
    firstSocket.open();

    await waitFor(() => {
      expect(getWsConnectionStatus()).toMatchObject({
        hasConnected: true,
        phase: "connected",
      });
    });

    await transport.reconnect();

    await waitFor(() => {
      expect(sockets).toHaveLength(2);
    });

    const secondSocket = getSocket();
    expect(secondSocket).not.toBe(firstSocket);
    expect(firstSocket.readyState).toBe(MockWebSocket.CLOSED);
    expect(getWsConnectionStatus()).toMatchObject({
      closeCode: null,
      closeReason: null,
      phase: "connecting",
    });

    const requestPromise = transport.request((client) =>
      client[WS_METHODS.serverUpsertKeybinding]({
        command: "terminal.toggle",
        key: "ctrl+k",
      }),
    );

    secondSocket.open();

    await waitFor(() => {
      expect(secondSocket.sent).toHaveLength(1);
    });

    const requestMessage = JSON.parse(secondSocket.sent[0] ?? "{}") as { id: string };
    secondSocket.serverMessage(
      JSON.stringify({
        _tag: "Exit",
        requestId: requestMessage.id,
        exit: {
          _tag: "Success",
          value: {
            keybindings: [],
            issues: [],
          },
        },
      }),
    );

    await expect(requestPromise).resolves.toEqual({
      keybindings: [],
      issues: [],
    });

    await transport.dispose();
  });

  it("ignores stale socket lifecycle events after a reconnect starts a new session", async () => {
    const onClose = vi.fn();
    const transport = createTransport("ws://localhost:3020", { onClose });

    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    const firstSocket = getSocket();
    firstSocket.open();

    await waitFor(() => {
      expect(getWsConnectionStatus()).toMatchObject({
        hasConnected: true,
        phase: "connected",
      });
    });

    await transport.reconnect();

    await waitFor(() => {
      expect(sockets).toHaveLength(2);
    });

    expect(onClose).not.toHaveBeenCalled();
    expect(getWsConnectionStatus()).toMatchObject({
      closeCode: null,
      closeReason: null,
      phase: "connecting",
    });

    const secondSocket = getSocket();
    secondSocket.open();

    await waitFor(() => {
      expect(getWsConnectionStatus()).toMatchObject({
        phase: "connected",
      });
    });

    firstSocket.close(1006, "stale close");

    expect(onClose).not.toHaveBeenCalled();
    expect(getWsConnectionStatus()).toMatchObject({
      closeCode: null,
      closeReason: null,
      phase: "connected",
    });

    await transport.dispose();
  });

  it("ignores stale socket close events after the transport is disposed", async () => {
    const onClose = vi.fn();
    const transport = createTransport("ws://localhost:3020", { onClose });

    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    const firstSocket = getSocket();
    firstSocket.open();

    await waitFor(() => {
      expect(getWsConnectionStatus()).toMatchObject({
        hasConnected: true,
        phase: "connected",
      });
    });

    await transport.reconnect();

    await waitFor(() => {
      expect(sockets).toHaveLength(2);
    });

    const secondSocket = getSocket();
    secondSocket.open();
    await transport.dispose();

    onClose.mockClear();
    firstSocket.close(1006, "stale close after dispose");

    expect(onClose).not.toHaveBeenCalled();
  });

  it("marks unary requests as slow until the first server ack arrives", async () => {
    const slowAckThresholdMs = 25;
    setSlowRpcAckThresholdMsForTests(slowAckThresholdMs);
    const transport = createTransport("ws://localhost:3020");

    const requestPromise = transport.request((client) =>
      client[WS_METHODS.serverUpsertKeybinding]({
        command: "terminal.toggle",
        key: "ctrl+k",
      }),
    );

    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    const socket = getSocket();
    socket.open();

    await waitFor(() => {
      expect(socket.sent).toHaveLength(1);
    });

    const requestMessage = JSON.parse(socket.sent[0] ?? "{}") as { id: string };
    await waitFor(() => {
      expect(getSlowRpcAckRequests()).toMatchObject([
        {
          requestId: String(requestMessage.id),
          tag: WS_METHODS.serverUpsertKeybinding,
        },
      ]);
    }, 1_000);

    socket.serverMessage(
      JSON.stringify({
        _tag: "Exit",
        requestId: requestMessage.id,
        exit: {
          _tag: "Success",
          value: {
            keybindings: [],
            issues: [],
          },
        },
      }),
    );

    await expect(requestPromise).resolves.toEqual({
      keybindings: [],
      issues: [],
    });
    expect(getSlowRpcAckRequests()).toEqual([]);

    await transport.dispose();
  }, 5_000);

  it("clears slow unary request tracking when the transport reconnects", async () => {
    const slowAckThresholdMs = 25;
    setSlowRpcAckThresholdMsForTests(slowAckThresholdMs);
    const transport = createTransport("ws://localhost:3020");

    const requestPromise = transport.request((client) =>
      client[WS_METHODS.serverUpsertKeybinding]({
        command: "terminal.toggle",
        key: "ctrl+k",
      }),
    );

    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    const firstSocket = getSocket();
    firstSocket.open();

    await waitFor(() => {
      expect(firstSocket.sent).toHaveLength(1);
    });

    const firstRequest = JSON.parse(firstSocket.sent[0] ?? "{}") as { id: string };

    await waitFor(() => {
      expect(getSlowRpcAckRequests()).toMatchObject([
        {
          requestId: String(firstRequest.id),
          tag: WS_METHODS.serverUpsertKeybinding,
        },
      ]);
    }, 1_000);

    void requestPromise.catch(() => undefined);

    await transport.reconnect();

    expect(getSlowRpcAckRequests()).toEqual([]);

    await waitFor(() => {
      expect(sockets).toHaveLength(2);
    });

    const secondSocket = getSocket();
    secondSocket.open();

    await transport.dispose();
  }, 5_000);

  it("sends unary RPC requests and resolves successful exits", async () => {
    const transport = createTransport("ws://localhost:3020");

    const requestPromise = transport.request((client) =>
      client[WS_METHODS.serverUpsertKeybinding]({
        command: "terminal.toggle",
        key: "ctrl+k",
      }),
    );

    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    const socket = getSocket();
    socket.open();

    await waitFor(() => {
      expect(socket.sent).toHaveLength(1);
    });

    const requestMessage = JSON.parse(socket.sent[0] ?? "{}") as {
      _tag: string;
      id: string;
      payload: unknown;
      tag: string;
    };
    expect(requestMessage).toMatchObject({
      _tag: "Request",
      tag: WS_METHODS.serverUpsertKeybinding,
      payload: {
        command: "terminal.toggle",
        key: "ctrl+k",
      },
    });

    socket.serverMessage(
      JSON.stringify({
        _tag: "Exit",
        requestId: requestMessage.id,
        exit: {
          _tag: "Success",
          value: {
            keybindings: [],
            issues: [],
          },
        },
      }),
    );

    await expect(requestPromise).resolves.toEqual({
      keybindings: [],
      issues: [],
    });

    await transport.dispose();
  });

  it("times out silent PR and issue lists once while the socket still answers pings", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const transport = createTransport("ws://localhost:3020");
    const client = createWsRpcClient(transport);
    await waitFor(() => expect(sockets).toHaveLength(1));
    const socket = getSocket();
    socket.open();
    const pong = setInterval(() => socket.serverMessage(JSON.stringify({ _tag: "Pong" })), 2000);
    try {
      const failures = vi.fn();
      const requests = [
        client.pullRequests.list({ state: "merged" }).catch(failures),
        client.issues.list({ scope: "maintained", state: "open" }).catch(failures),
      ];
      await waitFor(() => expect(socket.sent).toHaveLength(2));
      await vi.advanceTimersByTimeAsync(35_000);
      expect(failures).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(failures.mock.calls.map(([error]) => error)).toEqual([
        expect.any(TransportRequestTimeoutError),
        expect.any(TransportRequestTimeoutError),
      ]);
      await Promise.all(requests);
      expect(sockets).toHaveLength(1);
      expect(socket.sent.filter((raw) => JSON.parse(raw)._tag === "Request")).toHaveLength(2);
    } finally {
      clearInterval(pong);
      await transport.dispose();
      vi.useRealTimers();
    }
  });

  it("fails a unary request left on a socket whose heartbeat timed out", async () => {
    // The protocol's heartbeat runs on timers; only their pace is faked. The
    // short test timeout is on purpose: the bug is a request that never settles.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const transport = createTransport("ws://localhost:3020");
    const input = { command: "terminal.toggle", key: "ctrl+k" } as const;
    const result = { keybindings: [], issues: [] };

    const strandedRequest = transport.request((client) =>
      client[WS_METHODS.serverUpsertKeybinding](input),
    );
    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    const firstSocket = getSocket();
    firstSocket.open();
    await waitFor(() => {
      expect(firstSocket.sent).toHaveLength(1);
    });

    // No pong ever comes back, so the protocol gives up on the socket and
    // opens another. The answer could only have arrived on the first one.
    const strandedFailure =
      expect(strandedRequest).rejects.toBeInstanceOf(TransportRequestLostError);
    await vi.advanceTimersByTimeAsync(11_000);
    await strandedFailure;

    // A request made after the timeout waits for the replacement socket.
    const nextRequest = transport.request((client) =>
      client[WS_METHODS.serverUpsertKeybinding](input),
    );
    await waitFor(() => {
      expect(sockets).toHaveLength(2);
    });
    const secondSocket = getSocket();
    secondSocket.open();
    await waitFor(() => {
      expect(secondSocket.sent).toHaveLength(1);
    });
    const requestMessage = JSON.parse(secondSocket.sent[0] ?? "{}") as { id: string };
    secondSocket.serverMessage(
      JSON.stringify({
        _tag: "Exit",
        requestId: requestMessage.id,
        exit: { _tag: "Success", value: result },
      }),
    );
    await expect(nextRequest).resolves.toEqual(result);
  }, 5_000);

  it("connects again on its own after a computer that went to sleep wakes up", async () => {
    // A direct connection asks the computer for a socket token before every
    // attempt. With the computer asleep that call fails, which used to end the
    // connect loop for good and fail every later request at once.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let awake = true;
    const onError = vi.fn();
    const transport = createTransport(
      async () => {
        if (!awake) {
          throw new TransportUrlUnavailableError("The computer is not answering.");
        }
        return "ws://192.168.1.44:3773/?wsToken=fresh";
      },
      { onError },
    );
    const input = { command: "terminal.toggle", key: "ctrl+k" } as const;
    const result = { keybindings: [], issues: [] };
    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    getSocket().open();

    // Asleep: no pong comes back, the socket is given up on, and the token
    // request for the next attempt fails.
    awake = false;
    await vi.advanceTimersByTimeAsync(12_000);
    await waitFor(() => {
      expect(onError).toHaveBeenCalledWith("The computer is not answering.");
    });

    // A request made while it is away waits for it instead of failing.
    const request = transport.request((client) => client[WS_METHODS.serverUpsertKeybinding](input));
    awake = true;
    await vi.advanceTimersByTimeAsync(5_000);
    await waitFor(() => {
      expect(sockets).toHaveLength(2);
    });
    const secondSocket = getSocket();
    secondSocket.open();
    // A ping held back while there was no socket goes out first.
    let sent: { id: string } | undefined;
    await waitFor(() => {
      sent = secondSocket.sent
        .map((raw) => JSON.parse(raw) as { id: string; tag?: string })
        .find((message) => message.tag === WS_METHODS.serverUpsertKeybinding);
      expect(sent).toBeDefined();
    });
    secondSocket.serverMessage(
      JSON.stringify({
        _tag: "Exit",
        requestId: sent?.id,
        exit: { _tag: "Success", value: result },
      }),
    );
    await expect(request).resolves.toEqual(result);
  }, 5_000);

  it("stops connecting when the url provider refuses, and fails requests instead of holding them", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const provider = vi.fn(async (): Promise<string> => {
      throw new Error("Unauthorized");
    });
    const transport = createTransport(provider);

    await expect(
      transport.request((client) =>
        client[WS_METHODS.serverUpsertKeybinding]({ command: "terminal.toggle", key: "ctrl+k" }),
      ),
    ).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(0);
  }, 5_000);

  it("fails requests after a heartbeat timeout once reconnecting is refused for good", async () => {
    // The request waits out the reconnect, but a refused credential ends the
    // connect loop: it must fail then, not wait for a socket that never comes.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let refuseNextAttempt: ((error: Error) => void) | undefined;
    let attempts = 0;
    const transport = createTransport(() => {
      attempts += 1;
      return attempts === 1
        ? Promise.resolve("ws://localhost:3020")
        : new Promise<string>((_, reject) => {
            refuseNextAttempt = reject;
          });
    });
    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    getSocket().open();

    // No pong comes back, so the socket is given up on and a new one asked for.
    await vi.advanceTimersByTimeAsync(12_000);
    await waitFor(() => {
      expect(refuseNextAttempt).toBeDefined();
    });
    const upsert = () =>
      transport.request((client) =>
        client[WS_METHODS.serverUpsertKeybinding]({ command: "terminal.toggle", key: "ctrl+k" }),
      );
    // One request waits for the new socket before the refusal, one comes after.
    const waiting = expect(upsert()).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(100);
    refuseNextAttempt?.(new Error("Unauthorized"));
    await waiting;
    await expect(upsert()).rejects.toThrow();
  }, 5_000);

  it("delivers stream chunks to subscribers", async () => {
    const transport = createTransport("ws://localhost:3020");
    const listener = vi.fn();

    const unsubscribe = transport.subscribe(
      (client) => client[WS_METHODS.subscribeServerLifecycle]({}),
      listener,
    );
    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    const socket = getSocket();
    socket.open();

    await waitFor(() => {
      expect(socket.sent).toHaveLength(1);
    });

    const requestMessage = JSON.parse(socket.sent[0] ?? "{}") as { id: string; tag: string };
    expect(requestMessage.tag).toBe(WS_METHODS.subscribeServerLifecycle);

    const welcomeEvent = {
      version: 1,
      sequence: 1,
      type: "welcome",
      payload: {
        environment: {
          environmentId: "environment-local",
          label: "Local environment",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "0.0.0-test",
          capabilities: { repositoryIdentity: true },
        },
        cwd: "/tmp/workspace",
        projectName: "workspace",
      },
    };

    socket.serverMessage(
      JSON.stringify({
        _tag: "Chunk",
        requestId: requestMessage.id,
        values: [welcomeEvent],
      }),
    );

    await waitFor(() => {
      expect(listener).toHaveBeenCalledWith(welcomeEvent);
    });

    unsubscribe();
    await transport.dispose();
  });

  it("re-subscribes stream listeners after the stream exits", async () => {
    const transport = createTransport("ws://localhost:3020");
    const listener = vi.fn();
    const onResubscribe = vi.fn();

    const unsubscribe = transport.subscribe(
      (client) => client[WS_METHODS.subscribeServerLifecycle]({}),
      listener,
      { onResubscribe },
    );
    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    const socket = getSocket();
    socket.open();

    await waitFor(() => {
      expect(socket.sent).toHaveLength(1);
    });

    const firstRequest = JSON.parse(socket.sent[0] ?? "{}") as { id: string };
    socket.serverMessage(
      JSON.stringify({
        _tag: "Chunk",
        requestId: firstRequest.id,
        values: [
          {
            version: 1,
            sequence: 1,
            type: "welcome",
            payload: {
              environment: {
                environmentId: "environment-local",
                label: "Local environment",
                platform: { os: "darwin", arch: "arm64" },
                serverVersion: "0.0.0-test",
                capabilities: { repositoryIdentity: true },
              },
              cwd: "/tmp/one",
              projectName: "one",
            },
          },
        ],
      }),
    );
    socket.serverMessage(
      JSON.stringify({
        _tag: "Exit",
        requestId: firstRequest.id,
        exit: {
          _tag: "Success",
          value: null,
        },
      }),
    );

    await waitFor(() => {
      const nextRequest = socket.sent
        .map((message) => JSON.parse(message) as { _tag?: string; id?: string })
        .find((message) => message._tag === "Request" && message.id !== firstRequest.id);
      expect(nextRequest).toBeDefined();
    });
    expect(onResubscribe).toHaveBeenCalledOnce();

    const secondRequest = socket.sent
      .map((message) => JSON.parse(message) as { _tag?: string; id?: string; tag?: string })
      .find(
        (message): message is { _tag: "Request"; id: string; tag: string } =>
          message._tag === "Request" && message.id !== firstRequest.id,
      );
    if (!secondRequest) {
      throw new Error("Expected a resubscribe request");
    }
    expect(secondRequest.tag).toBe(WS_METHODS.subscribeServerLifecycle);
    expect(secondRequest.id).not.toBe(firstRequest.id);

    const secondEvent = {
      version: 1,
      sequence: 2,
      type: "welcome",
      payload: {
        environment: {
          environmentId: "environment-local",
          label: "Local environment",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "0.0.0-test",
          capabilities: { repositoryIdentity: true },
        },
        cwd: "/tmp/two",
        projectName: "two",
      },
    };
    socket.serverMessage(
      JSON.stringify({
        _tag: "Chunk",
        requestId: secondRequest.id,
        values: [secondEvent],
      }),
    );

    await waitFor(() => {
      expect(listener).toHaveBeenLastCalledWith(secondEvent);
    });

    unsubscribe();
    await transport.dispose();
  });

  it("re-subscribes live stream listeners after the protocol replaces a closed socket", async () => {
    const transport = createTransport("ws://localhost:3020");
    const listener = vi.fn();
    const onResubscribe = vi.fn();

    const unsubscribe = transport.subscribe(
      (client) => client[WS_METHODS.subscribeServerLifecycle]({}),
      listener,
      { onResubscribe },
    );

    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    const firstSocket = getSocket();
    firstSocket.open();

    await waitFor(() => {
      expect(firstSocket.sent).toHaveLength(1);
    });

    const firstRequest = JSON.parse(firstSocket.sent[0] ?? "{}") as { id: string };
    const firstEvent = {
      version: 1,
      sequence: 1,
      type: "welcome",
      payload: {
        environment: {
          environmentId: "environment-local",
          label: "Local environment",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "0.0.0-test",
          capabilities: { repositoryIdentity: true },
        },
        cwd: "/tmp/one",
        projectName: "one",
      },
    };

    firstSocket.serverMessage(
      JSON.stringify({
        _tag: "Chunk",
        requestId: firstRequest.id,
        values: [firstEvent],
      }),
    );

    await waitFor(() => {
      expect(listener).toHaveBeenLastCalledWith(firstEvent);
    });

    firstSocket.close(1012, "service restart");

    await waitFor(() => {
      expect(sockets).toHaveLength(2);
    }, 2_000);

    const secondSocket = getSocket();
    expect(secondSocket).not.toBe(firstSocket);
    secondSocket.open();

    await waitFor(() => {
      expect(secondSocket.sent).toHaveLength(1);
    }, 2_000);

    const secondRequest = JSON.parse(secondSocket.sent[0] ?? "{}") as {
      id: string;
      tag: string;
    };
    expect(secondRequest.tag).toBe(WS_METHODS.subscribeServerLifecycle);
    expect(secondRequest.id).not.toBe(firstRequest.id);
    expect(onResubscribe).toHaveBeenCalled();

    const secondEvent = {
      ...firstEvent,
      sequence: 2,
      payload: {
        ...firstEvent.payload,
        cwd: "/tmp/two",
        projectName: "two",
      },
    };
    secondSocket.serverMessage(
      JSON.stringify({
        _tag: "Chunk",
        requestId: secondRequest.id,
        values: [secondEvent],
      }),
    );

    await waitFor(() => {
      expect(listener).toHaveBeenLastCalledWith(secondEvent);
    });

    unsubscribe();
    await transport.dispose();
  });

  it("re-subscribes live stream listeners after an explicit transport reconnect", async () => {
    const transport = createTransport("ws://localhost:3020");
    const listener = vi.fn();
    const onResubscribe = vi.fn();

    const unsubscribe = transport.subscribe(
      (client) => client[WS_METHODS.subscribeServerLifecycle]({}),
      listener,
      { onResubscribe },
    );

    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    const firstSocket = getSocket();
    firstSocket.open();

    await waitFor(() => {
      expect(firstSocket.sent).toHaveLength(1);
    });

    const firstRequest = JSON.parse(firstSocket.sent[0] ?? "{}") as { id: string };
    const firstEvent = {
      version: 1,
      sequence: 1,
      type: "welcome",
      payload: {
        environment: {
          environmentId: "environment-local",
          label: "Local environment",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "0.0.0-test",
          capabilities: { repositoryIdentity: true },
        },
        cwd: "/tmp/one",
        projectName: "one",
      },
    };

    firstSocket.serverMessage(
      JSON.stringify({
        _tag: "Chunk",
        requestId: firstRequest.id,
        values: [firstEvent],
      }),
    );

    await waitFor(() => {
      expect(listener).toHaveBeenLastCalledWith(firstEvent);
    });

    await transport.reconnect();

    await waitFor(() => {
      expect(sockets).toHaveLength(2);
    });

    const secondSocket = getSocket();
    expect(secondSocket).not.toBe(firstSocket);
    expect(firstSocket.readyState).toBe(MockWebSocket.CLOSED);

    secondSocket.open();

    await waitFor(() => {
      expect(secondSocket.sent).toHaveLength(1);
    });

    const secondRequest = JSON.parse(secondSocket.sent[0] ?? "{}") as {
      id: string;
      tag: string;
    };
    expect(secondRequest.tag).toBe(WS_METHODS.subscribeServerLifecycle);
    expect(secondRequest.id).not.toBe(firstRequest.id);
    expect(onResubscribe).toHaveBeenCalledOnce();

    const secondEvent = {
      version: 1,
      sequence: 2,
      type: "welcome",
      payload: {
        environment: {
          environmentId: "environment-local",
          label: "Local environment",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "0.0.0-test",
          capabilities: { repositoryIdentity: true },
        },
        cwd: "/tmp/two",
        projectName: "two",
      },
    };

    secondSocket.serverMessage(
      JSON.stringify({
        _tag: "Chunk",
        requestId: secondRequest.id,
        values: [secondEvent],
      }),
    );

    await waitFor(() => {
      expect(listener).toHaveBeenLastCalledWith(secondEvent);
    });

    unsubscribe();
    await transport.dispose();
  });

  it("does not fire onResubscribe when the first stream attempt exits before any value", async () => {
    const transport = createTransport("ws://localhost:3020");
    const listener = vi.fn();
    const onResubscribe = vi.fn();

    const unsubscribe = transport.subscribe(
      (client) => client[WS_METHODS.subscribeServerLifecycle]({}),
      listener,
      { onResubscribe },
    );
    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    const socket = getSocket();
    socket.open();

    await waitFor(() => {
      expect(socket.sent).toHaveLength(1);
    });

    const firstRequest = JSON.parse(socket.sent[0] ?? "{}") as { id: string };
    socket.serverMessage(
      JSON.stringify({
        _tag: "Exit",
        requestId: firstRequest.id,
        exit: {
          _tag: "Success",
          value: null,
        },
      }),
    );

    await waitFor(() => {
      const nextRequest = socket.sent
        .map((message) => JSON.parse(message) as { _tag?: string; id?: string })
        .find((message) => message._tag === "Request" && message.id !== firstRequest.id);
      expect(nextRequest).toBeDefined();
    });
    expect(onResubscribe).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();

    unsubscribe();
    await transport.dispose();
  });

  it("keeps retrying stream subscriptions after application-level failures", async () => {
    const transport = createTransport("ws://localhost:3020");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let attempts = 0;

    const unsubscribe = transport.subscribe(
      () =>
        Stream.suspend(() => {
          attempts += 1;
          return Stream.fail(new Error("Git command failed in GitCore.statusDetails"));
        }),
      vi.fn(),
      { retryDelay: 10 },
    );

    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    getSocket().open();

    await waitFor(() => {
      expect(attempts).toBeGreaterThanOrEqual(2);
    });

    expect(warnSpy).toHaveBeenCalledWith("WebSocket RPC subscription failed", {
      error: "Git command failed in GitCore.statusDetails",
      attempt: 1,
    });
    expect(warnSpy).toHaveBeenCalledWith("WebSocket RPC subscription failed", {
      error: "Git command failed in GitCore.statusDetails",
      attempt: 2,
    });
    expect(warnSpy).not.toHaveBeenCalledWith(
      "WebSocket RPC subscription disconnected",
      expect.anything(),
    );

    unsubscribe();
    await transport.dispose();
  });

  it("reports every stream retry through onRetry", async () => {
    const transport = createTransport("ws://localhost:3020");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const onRetry = vi.fn();
    let attempts = 0;

    const unsubscribe = transport.subscribe(
      () =>
        Stream.suspend(() => {
          attempts += 1;
          return attempts <= 2
            ? Stream.fail(new Error("Git command failed in GitCore.statusDetails"))
            : Stream.never;
        }),
      vi.fn(),
      { retryDelay: 10, onRetry },
    );

    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    getSocket().open();

    await waitFor(() => {
      expect(onRetry).toHaveBeenCalledTimes(2);
    });

    expect(
      onRetry.mock.calls.map(([error, attempt]) => [(error as Error).message, attempt]),
    ).toEqual([
      ["Git command failed in GitCore.statusDetails", 1],
      ["Git command failed in GitCore.statusDetails", 2],
    ]);

    unsubscribe();
    await transport.dispose();
  });

  it("cancels streams left on a replaced session and resubscribes on the new one", async () => {
    const transport = createTransport("ws://localhost:3020");
    const listener = vi.fn();
    let attempts = 0;

    const unsubscribe = transport.subscribe(
      (client) =>
        Stream.suspend(() => {
          attempts += 1;
          // The first attempt behaves like a half-open socket: the stream
          // neither emits nor fails, so only an explicit cancel can end it.
          return attempts === 1 ? Stream.never : client[WS_METHODS.subscribeServerLifecycle]({});
        }),
      listener,
      { retryDelay: 10 },
    );

    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    const firstSocket = getSocket();
    firstSocket.open();

    await waitFor(() => {
      expect(attempts).toBe(1);
    });

    // A half-open socket never acknowledges close, so tearing the replaced
    // session down never finishes and can never interrupt the stream for us.
    firstSocket.ignoreClose = true;
    void transport.reconnect();

    await waitFor(() => {
      expect(sockets).toHaveLength(2);
    });

    const secondSocket = getSocket();
    secondSocket.open();

    await waitFor(() => {
      expect(secondSocket.sent).toHaveLength(1);
    });

    const request = JSON.parse(secondSocket.sent[0] ?? "{}") as { id: string; tag: string };
    expect(request.tag).toBe(WS_METHODS.subscribeServerLifecycle);

    const event = {
      version: 1,
      sequence: 1,
      type: "welcome",
      payload: {
        environment: {
          environmentId: "environment-local",
          label: "Local environment",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "0.0.0-test",
          capabilities: { repositoryIdentity: true },
        },
        cwd: "/tmp/workspace",
        projectName: "workspace",
      },
    };
    secondSocket.serverMessage(
      JSON.stringify({
        _tag: "Chunk",
        requestId: request.id,
        values: [event],
      }),
    );

    await waitFor(() => {
      expect(listener).toHaveBeenCalledWith(event);
    });

    unsubscribe();
    await transport.dispose();
  });

  it("keeps retrying stream subscriptions after transport failures", async () => {
    const transport = createTransport("ws://localhost:3020");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let attempts = 0;

    const unsubscribe = transport.subscribe(
      () =>
        Stream.suspend(() => {
          attempts += 1;
          return Stream.fail(new Error("SocketCloseError: WebSocket closed"));
        }),
      vi.fn(),
      { retryDelay: 10 },
    );

    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    getSocket().open();

    await waitFor(() => {
      expect(attempts).toBeGreaterThanOrEqual(2);
    });

    expect(warnSpy).toHaveBeenCalledWith("WebSocket RPC subscription disconnected", {
      error: "SocketCloseError: WebSocket closed",
    });

    unsubscribe();
    await transport.dispose();
  });

  it("logs a transport disconnect once even when multiple subscriptions fail together", async () => {
    const transport = createTransport("ws://localhost:3020");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const unsubscribeA = transport.subscribe(
      () => Stream.fail(new Error("SocketCloseError: 1006")),
      vi.fn(),
      { retryDelay: 10 },
    );
    const unsubscribeB = transport.subscribe(
      () => Stream.fail(new Error("SocketCloseError: 1006")),
      vi.fn(),
      { retryDelay: 10 },
    );

    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    getSocket().open();

    await waitFor(() => {
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });
    expect(warnSpy).toHaveBeenCalledWith("WebSocket RPC subscription disconnected", {
      error: "SocketCloseError: 1006",
    });

    unsubscribeA();
    unsubscribeB();
    await transport.dispose();
  });

  it("streams finite request events without re-subscribing", async () => {
    const transport = createTransport("ws://localhost:3020");
    const listener = vi.fn();

    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    const socket = getSocket();
    socket.open();

    const requestPromise = transport.requestStream(
      (client) =>
        client[WS_METHODS.gitRunStackedAction]({
          actionId: "action-1",
          cwd: "/repo",
          action: "commit",
        }),
      listener,
    );

    await waitFor(() => {
      expect(socket.sent).toHaveLength(1);
    });

    const requestMessage = JSON.parse(socket.sent[0] ?? "{}") as { id: string };
    const progressEvent = {
      actionId: "action-1",
      cwd: "/repo",
      action: "commit",
      kind: "phase_started",
      phase: "commit",
      label: "Committing...",
    } as const;

    socket.serverMessage(
      JSON.stringify({
        _tag: "Chunk",
        requestId: requestMessage.id,
        values: [progressEvent],
      }),
    );
    socket.serverMessage(
      JSON.stringify({
        _tag: "Exit",
        requestId: requestMessage.id,
        exit: {
          _tag: "Success",
          value: null,
        },
      }),
    );

    await expect(requestPromise).resolves.toBeUndefined();
    expect(listener).toHaveBeenCalledWith(progressEvent);
    expect(
      socket.sent.filter((message) => {
        const parsed = JSON.parse(message) as { _tag?: string; tag?: string };
        return parsed._tag === "Request" && parsed.tag === WS_METHODS.gitRunStackedAction;
      }),
    ).toHaveLength(1);
    await transport.dispose();
  });

  it("closes the client scope on the transport runtime before disposing the runtime", async () => {
    const callOrder: string[] = [];
    let resolveClose!: () => void;
    const closePromise = new Promise<void>((resolve) => {
      resolveClose = resolve;
    });

    const runtime = {
      runPromise: vi.fn(async () => {
        callOrder.push("close:start");
        await closePromise;
        callOrder.push("close:done");
        return undefined;
      }),
      dispose: vi.fn(async () => {
        callOrder.push("runtime:dispose");
      }),
    };
    const transport = {
      disposed: false,
      session: {
        clientScope: {} as never,
        runtime,
      },
      runningStreamsBySession: new Map(),
      cancelStreamsForSession: (
        WsTransport.prototype as unknown as {
          cancelStreamsForSession: (session: unknown) => void;
        }
      ).cancelStreamsForSession,
      closeSession: (
        WsTransport.prototype as unknown as {
          closeSession: (session: {
            clientScope: unknown;
            runtime: { dispose: () => Promise<void>; runPromise: () => Promise<void> };
          }) => Promise<void>;
        }
      ).closeSession,
    } as unknown as WsTransport;

    void WsTransport.prototype.dispose.call(transport);

    expect(runtime.runPromise).toHaveBeenCalledTimes(1);
    expect(runtime.dispose).not.toHaveBeenCalled();
    expect((transport as unknown as { disposed: boolean }).disposed).toBe(true);

    resolveClose();

    await waitFor(() => {
      expect(runtime.dispose).toHaveBeenCalledTimes(1);
    });

    expect(callOrder).toEqual(["close:start", "close:done", "runtime:dispose"]);
  });

  it("propagates OTLP trace ids for ws transport requests when client tracing is enabled", async () => {
    await configureClientTracing({
      exportIntervalMs: 10,
    });

    const transport = createTransport("ws://localhost:3020");
    const requestPromise = transport.request((client) => client[WS_METHODS.serverGetSettings]({}));

    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    const socket = getSocket();
    socket.open();

    await waitFor(() => {
      expect(socket.sent).toHaveLength(1);
    });

    const requestMessage = JSON.parse(socket.sent[0] ?? "{}") as {
      id: string;
      spanId?: string;
      traceId?: string;
    };
    expect(requestMessage.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(requestMessage.spanId).toMatch(/^[0-9a-f]{16}$/);

    socket.serverMessage(
      JSON.stringify({
        _tag: "Exit",
        requestId: requestMessage.id,
        exit: {
          _tag: "Success",
          value: encodeServerSettings(DEFAULT_SERVER_SETTINGS),
        },
      }),
    );

    await expect(requestPromise).resolves.toEqual(DEFAULT_SERVER_SETTINGS);
    await transport.dispose();
  });
});

describe("WsTransport.requestWithReconnectRetry", () => {
  const KEYBINDING_INPUT = { command: "terminal.toggle", key: "ctrl+k" } as const;
  const KEYBINDING_RESULT = { keybindings: [], issues: [] };

  function openConnectingSockets(): void {
    for (const socket of sockets) {
      if (socket.readyState === MockWebSocket.CONNECTING) {
        socket.open();
      }
    }
  }

  function latestSentFrame(exclude?: MockWebSocket): { socket: MockWebSocket; raw: string } | null {
    for (let index = sockets.length - 1; index >= 0; index -= 1) {
      const socket = sockets[index];
      if (!socket || socket === exclude || socket.sent.length === 0) {
        continue;
      }
      const raw = socket.sent.at(-1);
      if (raw !== undefined) {
        return { socket, raw };
      }
    }
    return null;
  }

  function respondToLatestRequest(exclude?: MockWebSocket): void {
    const frame = latestSentFrame(exclude);
    if (!frame) {
      throw new Error("Expected a sent request frame");
    }
    const requestMessage = JSON.parse(frame.raw) as { id: string };
    frame.socket.serverMessage(
      JSON.stringify({
        _tag: "Exit",
        requestId: requestMessage.id,
        exit: { _tag: "Success", value: KEYBINDING_RESULT },
      }),
    );
  }

  it("re-sends after a socket drop and resolves on the replacement socket", async () => {
    const transport = createTransport("ws://localhost:3020");
    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    const firstSocket = getSocket();
    firstSocket.open();

    const requestPromise = transport.requestWithReconnectRetry(
      (client) => client[WS_METHODS.serverUpsertKeybinding](KEYBINDING_INPUT),
      { label: "test.request", attemptTimeoutMs: 400, totalBudgetMs: 20_000 },
    );

    await waitFor(() => {
      expect(firstSocket.sent).toHaveLength(1);
    });
    firstSocket.close(1006, "connection reset");

    await waitFor(() => {
      openConnectingSockets();
      expect(latestSentFrame(firstSocket)).not.toBeNull();
    }, 5_000);

    respondToLatestRequest(firstSocket);
    await expect(requestPromise).resolves.toEqual(KEYBINDING_RESULT);
    await transport.dispose();
  });

  it("times out a silent request on a live socket and re-sends it", async () => {
    const transport = createTransport("ws://localhost:3020");
    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    const firstSocket = getSocket();
    firstSocket.open();

    const requestPromise = transport.requestWithReconnectRetry(
      (client) => client[WS_METHODS.serverUpsertKeybinding](KEYBINDING_INPUT),
      { label: "test.request", attemptTimeoutMs: 150, totalBudgetMs: 20_000 },
    );

    // The first attempt goes out and is never answered (a frame the relay
    // dropped while the socket stayed open).
    await waitFor(() => {
      expect(firstSocket.sent).toHaveLength(1);
    });

    await waitFor(() => {
      openConnectingSockets();
      const frame = latestSentFrame(firstSocket);
      expect(frame).not.toBeNull();
      const requestMessage = JSON.parse(frame?.raw ?? "{}") as { tag: string; payload: unknown };
      expect(requestMessage).toMatchObject({
        tag: WS_METHODS.serverUpsertKeybinding,
        payload: KEYBINDING_INPUT,
      });
    }, 5_000);

    respondToLatestRequest(firstSocket);
    await expect(requestPromise).resolves.toEqual(KEYBINDING_RESULT);
    await transport.dispose();
  });

  it("re-sends a request lost to a heartbeat timeout without waiting out its attempt", async () => {
    // The attempt timeout is two minutes out; only the heartbeat can free the
    // request in time. Timers advance with real time plus the jumps below.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const transport = createTransport("ws://localhost:3020");
    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    const firstSocket = getSocket();
    firstSocket.open();

    const requestPromise = transport.requestWithReconnectRetry(
      (client) => client[WS_METHODS.serverUpsertKeybinding](KEYBINDING_INPUT),
      { label: "test.request", attemptTimeoutMs: 120_000, totalBudgetMs: 180_000 },
    );
    await waitFor(() => {
      expect(firstSocket.sent).toHaveLength(1);
    });

    // No pong ever comes back, so the protocol drops the first socket.
    await vi.advanceTimersByTimeAsync(11_000);
    await waitFor(() => {
      openConnectingSockets();
      expect(sockets.length).toBeGreaterThan(1);
    });
    const secondSocket = getSocket();
    await vi.advanceTimersByTimeAsync(1_000);
    let resent: { id: string } | undefined;
    await waitFor(() => {
      resent = secondSocket.sent
        .map((raw) => JSON.parse(raw) as { id: string; tag?: string })
        .find((message) => message.tag === WS_METHODS.serverUpsertKeybinding);
      expect(resent).toBeDefined();
    });

    secondSocket.serverMessage(
      JSON.stringify({
        _tag: "Exit",
        requestId: resent?.id,
        exit: { _tag: "Success", value: KEYBINDING_RESULT },
      }),
    );
    await expect(requestPromise).resolves.toEqual(KEYBINDING_RESULT);
    await transport.dispose();
  }, 5_000);

  it("fails with a retries-exhausted error once the budget runs out", async () => {
    const transport = createTransport("ws://localhost:3020");
    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    getSocket().open();

    const requestPromise = transport.requestWithReconnectRetry(
      (client) => client[WS_METHODS.serverUpsertKeybinding](KEYBINDING_INPUT),
      { label: "test.request", attemptTimeoutMs: 100, totalBudgetMs: 800 },
    );

    await expect(requestPromise).rejects.toBeInstanceOf(TransportRequestRetriesExhaustedError);
    await transport.dispose();
  });

  it("resets protocol reconnect backoff after a socket opens instead of staying stuck at 30s", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const transport = createTransport("ws://localhost:3020");

    // Fail 6 consecutive opens to push backoff toward its 30s ceiling, then succeed.
    const waitForNextSocket = async (expectedCount: number) => {
      for (let waited = 0; sockets.length < expectedCount && waited < 40_000; waited += 500) {
        await vi.advanceTimersByTimeAsync(500);
      }
      expect(sockets.length).toBeGreaterThanOrEqual(expectedCount);
    };
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      await waitForNextSocket(attempt);
      getSocket().close(1006, "offline");
    }

    await waitForNextSocket(7);
    const connectedSocket = getSocket();
    connectedSocket.open();
    const countAtOpen = sockets.length;

    // After a real open, a fresh drop must reconnect near the 500ms base delay, not 30s.
    connectedSocket.close(1006, "dropped after open");
    await vi.advanceTimersByTimeAsync(1_200);
    expect(sockets.length).toBeGreaterThan(countAtOpen);

    await transport.dispose();
  }, 10_000);

  it("re-subscribes immediately without failure backoff after an explicit transport.reconnect()", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const transport = createTransport("ws://localhost:3020");
    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    const firstSocket = getSocket();
    firstSocket.open();

    const onResubscribe = vi.fn();
    const unsubscribe = transport.subscribe(
      (client) => client[WS_METHODS.subscribeServerLifecycle]({}),
      () => undefined,
      { onResubscribe },
    );

    await waitFor(() => {
      expect(firstSocket.sent.length).toBeGreaterThanOrEqual(1);
    });
    const initialSub = JSON.parse(firstSocket.sent[0] ?? "{}") as { id: string };
    firstSocket.serverMessage(
      JSON.stringify({
        _tag: "Chunk",
        requestId: initialSub.id,
        values: [
          {
            version: 1,
            sequence: 1,
            type: "welcome",
            payload: {
              environment: {
                environmentId: "environment-local",
                label: "Local environment",
                platform: { os: "darwin", arch: "arm64" },
                serverVersion: "0.0.0-test",
                capabilities: { repositoryIdentity: true },
              },
              cwd: "/tmp/workspace",
              projectName: "workspace",
            },
          },
        ],
      }),
    );
    await vi.advanceTimersByTimeAsync(25);

    // Repeated explicit reconnects should cancel streams as intentional swaps
    // and resubscribe promptly instead of accumulating exponential backoff.
    for (let swap = 0; swap < 4; swap += 1) {
      const before = sockets.length;
      const reconnectPromise = transport.reconnect();
      await waitFor(() => {
        expect(sockets.length).toBeGreaterThan(before);
      });
      getSocket().open();
      await reconnectPromise;
    }

    await waitFor(() => {
      const latest = getSocket();
      expect(
        latest.sent.some((raw) => {
          const parsed = JSON.parse(raw) as { tag?: string };
          return parsed.tag === WS_METHODS.subscribeServerLifecycle;
        }),
      ).toBe(true);
    }, 1_000);
    expect(onResubscribe).toHaveBeenCalledTimes(4);

    unsubscribe();
    await transport.dispose();
  }, 10_000);

  it("rejects requestStream with TransportRequestLostError when the socket drops mid-stream", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const transport = createTransport("ws://localhost:3020");
    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    const firstSocket = getSocket();
    firstSocket.open();

    const streamPromise = transport.requestStream(
      (client) => client[WS_METHODS.subscribeServerLifecycle]({}),
      () => undefined,
    );
    await waitFor(() => {
      expect(firstSocket.sent).toHaveLength(1);
    });

    // No pong comes back; the heartbeat timeout must fail the in-flight stream
    // with TransportRequestLostError instead of leaving callers hanging forever.
    const failure = expect(streamPromise).rejects.toBeInstanceOf(TransportRequestLostError);
    await vi.advanceTimersByTimeAsync(11_000);
    await failure;

    await transport.dispose();
  }, 5_000);

  it("keeps secondary transports out of primary slow-RPC ack tracking", async () => {
    setSlowRpcAckThresholdMsForTests(25);
    const primary = createTransport("ws://localhost:3020");
    const secondary = createTransport("ws://localhost:3021", {
      reportsAppConnection: false,
    });

    const primaryReq = primary.request((client) =>
      client[WS_METHODS.serverUpsertKeybinding](KEYBINDING_INPUT),
    );
    await waitFor(() => {
      expect(sockets).toHaveLength(2);
    });
    const [primarySocket, secondarySocket] = sockets as [MockWebSocket, MockWebSocket];
    primarySocket.open();
    secondarySocket.open();

    await waitFor(() => {
      expect(primarySocket.sent).toHaveLength(1);
    });
    await waitFor(() => {
      expect(getSlowRpcAckRequests()).toHaveLength(1);
    });

    // Reconnecting a secondary computer must not clear the primary computer's slow RPC alert.
    const reconnectSecondary = secondary.reconnect();
    await waitFor(() => {
      expect(sockets.length).toBeGreaterThan(2);
    });
    getSocket().open();
    await reconnectSecondary;

    expect(getSlowRpcAckRequests()).toHaveLength(1);

    const requestMessage = JSON.parse(primarySocket.sent[0] ?? "{}") as { id: string };
    primarySocket.serverMessage(
      JSON.stringify({
        _tag: "Exit",
        requestId: requestMessage.id,
        exit: { _tag: "Success", value: KEYBINDING_RESULT },
      }),
    );
    await expect(primaryReq).resolves.toEqual(KEYBINDING_RESULT);
    await secondary.dispose();
    await primary.dispose();
  }, 5_000);

  it("preserves fast close events on the replacement session while reconnect closes the previous session", async () => {
    const onClose = vi.fn();
    const transport = createTransport("ws://localhost:3020", {
      reportsAppConnection: false,
      onClose,
    });
    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    const firstSocket = getSocket();
    firstSocket.open();

    // Closing the old socket during reconnect must not suppress a fast close on
    // the new replacement socket (e.g. relay 4006 Host offline).
    const reconnectPromise = transport.reconnect();
    await waitFor(() => {
      expect(sockets).toHaveLength(2);
    });
    const secondSocket = getSocket();
    secondSocket.close(4006, "Host offline.");

    await reconnectPromise.catch(() => undefined);
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledWith(
        expect.objectContaining({ code: 4006, reason: "Host offline." }),
        { intentional: false },
      );
    });
    await transport.dispose();
  });

  it("parks disconnected subscriptions on SocketCloseError instead of retrying every 250ms, then resumes on reconnect", async () => {
    vi.useFakeTimers();
    try {
      const transport = createTransport("ws://localhost:3020", {
        getRetryDelayMs: () => 5_000,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(sockets).toHaveLength(1);
      const firstSocket = getSocket();
      firstSocket.open();

      const retriesA = vi.fn();
      const retriesB = vi.fn();
      const resubscribedA = vi.fn();
      const unsubscribeA = transport.subscribe(
        (client) => client[WS_METHODS.subscribeServerLifecycle]({}),
        () => undefined,
        {
          tag: WS_METHODS.subscribeServerLifecycle,
          onRetry: retriesA,
          onResubscribe: resubscribedA,
        },
      );
      const unsubscribeB = transport.subscribe(
        (client) => client[WS_METHODS.subscribeServerLifecycle]({}),
        () => undefined,
        { tag: WS_METHODS.subscribeServerLifecycle, onRetry: retriesB },
      );
      await vi.advanceTimersByTimeAsync(20);
      expect(firstSocket.sent).toHaveLength(2);

      // Deliver one chunk to stream A so `hasReceivedValue` is true.
      const reqA = JSON.parse(firstSocket.sent[0] ?? "{}") as { id: string };
      firstSocket.serverMessage(
        JSON.stringify({
          _tag: "Chunk",
          requestId: reqA.id,
          values: [
            {
              version: 1,
              sequence: 1,
              type: "welcome",
              payload: {
                environment: {
                  environmentId: "environment-local",
                  label: "Local environment",
                  platform: { os: "darwin", arch: "arm64" },
                  serverVersion: "0.0.0-test",
                  capabilities: { repositoryIdentity: true },
                },
                cwd: "/tmp/workspace",
                projectName: "workspace",
              },
            },
          ],
        }),
      );
      await vi.advanceTimersByTimeAsync(0);

      // Simulate peer disconnect (clean close 1000) while replacement socket is delayed 5s.
      firstSocket.close(1000, "The device disconnected.");
      await vi.advanceTimersByTimeAsync(2_500);

      // Each subscription must park after 1 failure instead of hammering every 250ms.
      expect(retriesA).toHaveBeenCalledTimes(1);
      expect(retriesB).toHaveBeenCalledTimes(1);
      expect(resubscribedA).not.toHaveBeenCalled();

      // Let the protocol open the replacement socket after 5s.
      await vi.advanceTimersByTimeAsync(3_000);
      expect(sockets).toHaveLength(2);
      const secondSocket = getSocket();
      secondSocket.open();
      await vi.advanceTimersByTimeAsync(20);

      const resubscribeRequests = secondSocket.sent.filter((raw) =>
        raw.includes('"_tag":"Request"'),
      );
      expect(resubscribeRequests).toHaveLength(2);
      expect(resubscribedA).toHaveBeenCalledTimes(1);

      unsubscribeA();
      unsubscribeB();
      await transport.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("classifies open-socket error followed by close as a transport disconnect and resumes immediately on reconnect", async () => {
    vi.useFakeTimers();
    try {
      const transport = createTransport("ws://localhost:3020", {
        getRetryDelayMs: () => 2_000,
      });
      await vi.advanceTimersByTimeAsync(0);
      const firstSocket = getSocket();
      firstSocket.open();

      const onRetry = vi.fn();
      const unsubscribe = transport.subscribe(
        (client) => client[WS_METHODS.subscribeServerLifecycle]({}),
        () => undefined,
        { tag: "stream-read-error", onRetry },
      );
      await vi.advanceTimersByTimeAsync(20);
      expect(firstSocket.sent).toHaveLength(1);

      // Open socket emits error() (SocketReadError) then close(): must park cleanly,
      // not enter non-transport exponential backoff.
      firstSocket.error();
      firstSocket.close(1006, "");
      await vi.advanceTimersByTimeAsync(1_500);
      expect(onRetry).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(sockets).toHaveLength(2);
      const secondSocket = getSocket();
      secondSocket.open();
      await vi.advanceTimersByTimeAsync(20);
      expect(secondSocket.sent).toHaveLength(1);

      unsubscribe();
      await transport.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores delayed close events from an obsolete physical socket and does not leave subscriptions parked", async () => {
    vi.useFakeTimers();
    try {
      const transport = createTransport(
        "ws://localhost:3020",
        {
          getRetryDelayMs: () => 50,
        },
        {
          pingIntervalMs: 100,
          pingTimeoutMs: 150,
        },
      );
      await vi.advanceTimersByTimeAsync(0);
      const firstSocket = getSocket();
      firstSocket.ignoreClose = true;
      firstSocket.open();

      const unsubscribe = transport.subscribe(
        (client) => client[WS_METHODS.subscribeServerLifecycle]({}),
        () => undefined,
        { tag: WS_METHODS.subscribeServerLifecycle, retryDelay: 20 },
      );
      await vi.advanceTimersByTimeAsync(20);
      expect(firstSocket.sent).toHaveLength(1);

      // Let heartbeat time out so the protocol drops socket 1 (whose close is delayed)
      // and opens socket 2 inside the same TransportSession.
      await vi.advanceTimersByTimeAsync(500);
      expect(sockets).toHaveLength(2);
      const secondSocket = getSocket();
      secondSocket.open();
      await vi.advanceTimersByTimeAsync(20);
      expect(secondSocket.sent.length).toBeGreaterThanOrEqual(1);

      // Now deliver the delayed close event from obsolete socket 1.
      firstSocket.ignoreClose = false;
      firstSocket.close(1000, "delayed stale close");
      await vi.advanceTimersByTimeAsync(20);

      // The obsolete close must not mark the healthy replacement socket disconnected.
      expect(getWsConnectionStatus().phase).toBe("connected");

      // Verify socket 2 still functions and does not stay permanently parked on a transport stream failure.
      const countRequests = (sock: MockWebSocket) =>
        sock.sent.filter((raw) => raw.includes('"_tag":"Request"')).length;
      const requestsBefore = countRequests(secondSocket);
      expect(requestsBefore).toBe(1);
      secondSocket.serverMessage(
        JSON.stringify({
          _tag: "Defect",
          defect: "SocketCloseError: transient",
        }),
      );
      // Advance less than pingTimeoutMs so socket 2 stays alive and must retry on itself.
      await vi.advanceTimersByTimeAsync(80);
      expect(sockets).toHaveLength(2);
      expect(countRequests(secondSocket)).toBeGreaterThan(requestsBefore);

      unsubscribe();
      await transport.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fires onRetry immediately on heartbeat timeout while replacement socket is withheld, then resubscribes on reconnect", async () => {
    vi.useFakeTimers();
    try {
      const transport = createTransport(
        "ws://localhost:3020",
        {
          getRetryDelayMs: () => 50,
        },
        {
          pingIntervalMs: 100,
          pingTimeoutMs: 150,
        },
      );
      await vi.advanceTimersByTimeAsync(0);
      const firstSocket = getSocket();
      firstSocket.open();

      let retryCalls = 0;
      let resubscribeCalls = 0;
      const unsubscribe = transport.subscribe(
        (client) => client[WS_METHODS.subscribeServerLifecycle]({}),
        () => undefined,
        {
          tag: WS_METHODS.subscribeServerLifecycle,
          onRetry: () => {
            retryCalls += 1;
          },
          onResubscribe: () => {
            resubscribeCalls += 1;
          },
        },
      );
      await vi.advanceTimersByTimeAsync(20);
      const firstRequest = JSON.parse(
        firstSocket.sent.find((raw) => raw.includes('"_tag":"Request"')) ?? "{}",
      ) as { id: string };
      firstSocket.serverMessage(
        JSON.stringify({
          _tag: "Chunk",
          requestId: firstRequest.id,
          values: [
            {
              version: 1,
              sequence: 1,
              type: "welcome",
              payload: {
                environment: {
                  environmentId: "env-heartbeat",
                  label: "Heartbeat",
                  platform: { os: "darwin", arch: "arm64" },
                  serverVersion: "0.0.0-test",
                  capabilities: { terminal: true },
                },
                cwd: "/tmp",
                projectName: "test",
              },
            },
          ],
        }),
      );
      await vi.advanceTimersByTimeAsync(10);

      // Let heartbeat time out while withholding the replacement socket.
      await vi.advanceTimersByTimeAsync(350);
      expect(retryCalls).toBe(1);
      expect(resubscribeCalls).toBe(0);

      // Staying offline must keep the subscription parked instead of retrying.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(retryCalls).toBe(1);
      expect(resubscribeCalls).toBe(0);

      // Once the replacement socket connects, the subscription wakes and resubscribes.
      expect(sockets.length).toBeGreaterThanOrEqual(2);
      const replacementSocket = getSocket();
      replacementSocket.open();
      await vi.advanceTimersByTimeAsync(50);
      expect(
        replacementSocket.sent.filter((raw) => raw.includes('"_tag":"Request"')).length,
      ).toBeGreaterThanOrEqual(1);
      expect(resubscribeCalls).toBe(1);

      unsubscribe();
      await transport.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a parked subscription on unsubscribe so it never resubscribes when the socket reopens", async () => {
    vi.useFakeTimers();
    try {
      const transport = createTransport("ws://localhost:3020", {
        getRetryDelayMs: () => 2_000,
      });
      await vi.advanceTimersByTimeAsync(0);
      const firstSocket = getSocket();
      firstSocket.open();

      const unsubscribe = transport.subscribe(
        (client) => client[WS_METHODS.subscribeServerLifecycle]({}),
        () => undefined,
        { tag: "stream-unsub-parked" },
      );
      await vi.advanceTimersByTimeAsync(20);
      expect(firstSocket.sent).toHaveLength(1);

      firstSocket.close(1000, "The device disconnected.");
      await vi.advanceTimersByTimeAsync(50);

      // Unsubscribe while parked.
      unsubscribe();

      await vi.advanceTimersByTimeAsync(2_500);
      expect(sockets).toHaveLength(2);
      const secondSocket = getSocket();
      secondSocket.open();
      await vi.advanceTimersByTimeAsync(50);
      expect(secondSocket.sent).toHaveLength(0);

      await transport.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
