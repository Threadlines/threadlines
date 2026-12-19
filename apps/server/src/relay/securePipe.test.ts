import {
  binaryFrameBytes,
  decodeSecureCapabilities,
  encodeSecureCapabilities,
  fromUtf8,
  handshakeFrame,
  P256,
  readHandshakeFrame,
  kkMessageLength,
  SECURE_CAP_APP_BATCH,
  SECURE_CONFIRM_PROBE,
  SECURE_CONFIRM_SESSION,
  SECURE_RECORD_ACK,
  SECURE_RECORD_APP,
  SECURE_RECORD_CONFIRM,
  SECURE_RECORD_KEEPALIVE,
  securePrologue,
  SecureStream,
  startKKInitiator,
  type NoiseKeyPair,
} from "@threadlines/shared/relaySecure";
import { describe, expect, it, vi } from "vite-plus/test";

import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { Socket } from "effect/socket";

import { computeDirectRoutes, resolveOriginPort } from "./directRoutes.ts";
import { attachBufferedSocket, openLoopbackSocket } from "./relayPipe.ts";
import { openSecurePipe } from "./securePipe.ts";

/** The loopback `/ws`, as much of it as the pipe uses. */
class FakeLocalSocket extends EventTarget {
  readyState: number = WebSocket.OPEN;
  readonly sent: Array<string> = [];
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = WebSocket.CLOSED;
  }
  deliver(text: string) {
    this.dispatchEvent(new MessageEvent("message", { data: text }));
  }
}

// The handshake and every record go through WebCrypto, which a busy machine can
// stretch well past any fixed wait: tests wait for what they check instead.
const UNTIL = { timeout: 5_000, interval: 10 } as const;

async function setup(
  options: { readonly deviceKey?: NoiseKeyPair; readonly via?: "relay" | "direct" } = {},
) {
  const [host, device] = await Promise.all([P256.generateKeyPair(), P256.generateKeyPair()]);
  const toDevice: Array<Uint8Array> = [];
  const closes: Array<number> = [];
  const local = new FakeLocalSocket();
  let localOpens = 0;
  const pipe = openSecurePipe({
    duplex: { send: (data) => toDevice.push(data), close: (code) => closes.push(code) },
    via: options.via ?? "direct",
    hostKeyPair: host,
    devicePublicKey: device.publicKey,
    hostId: "host-1",
    deviceId: "device-1",
    handshakeTimeoutMs: 1_000,
    openLocal: async () => {
      localOpens += 1;
      return local as unknown as WebSocket;
    },
    onClosed: () => undefined,
  });
  const initiator = await startKKInitiator({
    staticKeyPair: options.deviceKey ?? device,
    remoteStaticPublicKey: host.publicKey,
    prologue: securePrologue("host-1", "device-1"),
  });
  const message1 = await initiator.writeMessage1();
  return {
    pipe,
    toDevice,
    closes,
    local,
    message1,
    localOpens: () => localOpens,
    /** Finishes the device side of the handshake and returns its stream. */
    finish: async () => {
      await vi.waitFor(() => expect(toDevice.length).toBeGreaterThan(0), UNTIL);
      const reply = readHandshakeFrame(toDevice.shift()!, kkMessageLength());
      const { transport } = await initiator.readMessage2(reply!);
      const records: Array<{
        readonly type: number;
        readonly body: string;
        readonly raw: Uint8Array;
      }> = [];
      const stream = new SecureStream({
        transport,
        sendFrame: (frame) => pipe.receive(frame.buffer),
        onRecord: (type, body) =>
          records.push({
            type,
            body: type === SECURE_RECORD_APP ? fromUtf8(body) : "",
            raw: body.slice(),
          }),
        onError: () => undefined,
      });
      /** Feeds the host's frames to the device until `count` records arrived. */
      const receiveRecords = (count: number) =>
        vi.waitFor(() => {
          while (toDevice.length > 0) stream.receiveFrame(binaryFrameBytes(toDevice.shift())!);
          expect(records.length).toBeGreaterThanOrEqual(count);
        }, UNTIL);
      return { stream, records, receiveRecords };
    },
  };
}

describe("openSecurePipe", () => {
  it("opens the app connection only after the device proves its key and confirms", async () => {
    const run = await setup();
    run.pipe.receive(handshakeFrame(run.message1));
    const device = await run.finish();
    expect(run.localOpens()).toBe(0);

    // A real client sends its first request right behind the confirm, before
    // the host has decrypted the confirm; a big one must not trip the confirm-size cap.
    const request = JSON.stringify({ _tag: "Request", id: "1", payload: "x".repeat(4_000) });
    device.stream.sendRecord(SECURE_RECORD_CONFIRM, new Uint8Array([SECURE_CONFIRM_SESSION]));
    device.stream.sendText(request);
    await vi.waitFor(() => expect(run.local.sent).toEqual([request]), UNTIL);
    expect(run.localOpens()).toBe(1);
    expect(run.closes).toEqual([]);

    run.local.deliver('{"_tag":"Exit","requestId":"1"}');
    device.stream.sendRecord(SECURE_RECORD_KEEPALIVE);
    await device.receiveRecords(2);
    expect(device.records).toEqual([
      expect.objectContaining({
        type: SECURE_RECORD_APP,
        body: '{"_tag":"Exit","requestId":"1"}',
      }),
      expect.objectContaining({ type: SECURE_RECORD_ACK, body: "" }),
    ]);
    expect(run.closes).toEqual([]);
  });

  it("never reaches the app for the wrong key, a replayed first message, or a probe", async () => {
    const stranger = await setup({ deviceKey: await P256.generateKeyPair() });
    stranger.pipe.receive(handshakeFrame(stranger.message1));
    await vi.waitFor(() => expect(stranger.closes.length).toBe(1), UNTIL);
    expect(stranger.localOpens()).toBe(0);

    // A recorded first message gets a reply, but nothing confirms it.
    const replay = await setup();
    replay.pipe.receive(handshakeFrame(replay.message1));
    await vi.waitFor(() => expect(replay.closes.length).toBe(1), UNTIL);
    expect(replay.localOpens()).toBe(0);

    const probe = await setup();
    probe.pipe.receive(handshakeFrame(probe.message1));
    const device = await probe.finish();
    device.stream.sendRecord(SECURE_RECORD_CONFIRM, new Uint8Array([SECURE_CONFIRM_PROBE]));
    await device.receiveRecords(1);
    await vi.waitFor(() => expect(probe.closes.length).toBe(1), UNTIL);
    expect(device.records).toEqual([
      expect.objectContaining({ type: SECURE_RECORD_ACK, body: "" }),
    ]);
    expect(probe.localOpens()).toBe(0);
  });

  it("ends a direct connection on any plaintext frame", async () => {
    const run = await setup();
    run.pipe.receive('{"_tag":"Ping"}');
    expect(run.closes.length).toBe(1);
  });

  it("negotiates relay app batching with capable devices and keeps plain frames for older devices", async () => {
    const run = await setup({ via: "relay" });
    run.pipe.receive(handshakeFrame(run.message1));
    const device = await run.finish();

    device.stream.sendRecord(SECURE_RECORD_CONFIRM, new Uint8Array([SECURE_CONFIRM_SESSION]));
    await device.receiveRecords(1);
    expect(device.records[0]?.type).toBe(SECURE_RECORD_ACK);
    expect(decodeSecureCapabilities(device.records[0]!.raw)).toBe(SECURE_CAP_APP_BATCH);

    // Wait for loopback to attach before delivering bursts.
    await vi.waitFor(() => expect(run.localOpens()).toBe(1), UNTIL);

    // Before the device advertises capabilities (simulating an older device), the host sends unbatched frames.
    run.local.deliver("legacy-1");
    run.local.deliver("legacy-2");
    await vi.waitFor(() => expect(run.toDevice.length).toBe(2), UNTIL);
    await device.receiveRecords(3);
    expect(device.records.slice(1).map((r) => r.body)).toEqual(["legacy-1", "legacy-2"]);

    // Once the device acknowledges batching capability, follow with a normal keepalive
    // and await its ACK to deterministically synchronize before delivering the burst.
    device.stream.sendRecord(
      SECURE_RECORD_KEEPALIVE,
      encodeSecureCapabilities(SECURE_CAP_APP_BATCH),
    );
    device.stream.sendRecord(SECURE_RECORD_KEEPALIVE);
    await device.receiveRecords(4);
    expect(device.records[3]?.type).toBe(SECURE_RECORD_ACK);
    expect(device.records[3]?.raw.length).toBe(0);

    run.local.deliver("batch-1");
    run.local.deliver("batch-2");
    run.local.deliver("batch-3");
    await vi.waitFor(() => expect(run.toDevice.length).toBe(1), UNTIL);
    await device.receiveRecords(7);
    expect(device.records.slice(4).map((r) => r.body)).toEqual(["batch-1", "batch-2", "batch-3"]);
    expect(run.closes).toEqual([]);
  });
});

describe("computeDirectRoutes", () => {
  const interfaces = {
    lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    en0: [
      { address: "192.168.1.44", family: "IPv4", internal: false },
      { address: "fe80::1", family: "IPv6", internal: false },
    ],
    utun3: [{ address: "100.101.102.103", family: "IPv4", internal: false }],
  } as unknown as NonNullable<Parameters<typeof computeDirectRoutes>[0]["interfaces"]>;

  it("offers every outside address when listening on all of them, plus Tailscale HTTPS", () => {
    expect(
      computeDirectRoutes({
        bindHost: "0.0.0.0",
        port: 3773,
        deviceId: "device-1",
        tailscaleHttpsBaseUrl: "https://mac.tail1234.ts.net:8443/",
        interfaces,
      }),
    ).toEqual([
      "ws://192.168.1.44:3773/relay/direct/device-1",
      "ws://100.101.102.103:3773/relay/direct/device-1",
      "wss://mac.tail1234.ts.net:8443/relay/direct/device-1",
    ]);
  });

  it("offers only Tailscale when the server listens on this computer alone", () => {
    expect(
      computeDirectRoutes({
        bindHost: "127.0.0.1",
        port: 3773,
        deviceId: "device-1",
        tailscaleHttpsBaseUrl: null,
        interfaces,
      }),
    ).toEqual([]);
  });

  it("ignores container and VM virtual interfaces while keeping LAN, bridges, external switches, and Tailscale", () => {
    const withVirtuals = {
      ...interfaces,
      bridge0: [{ address: "192.168.2.10", family: "IPv4", internal: false }],
      "vEthernet (External)": [{ address: "10.0.0.42", family: "IPv4", internal: false }],
      docker0: [{ address: "172.17.0.1", family: "IPv4", internal: false }],
      "br-8f3c1e2a9012": [{ address: "172.18.0.1", family: "IPv4", internal: false }],
      veth1a2b3c: [{ address: "172.19.0.1", family: "IPv4", internal: false }],
      vmnet1: [{ address: "192.168.56.1", family: "IPv4", internal: false }],
      vboxnet0: [{ address: "192.168.99.1", family: "IPv4", internal: false }],
      "vEthernet (WSL)": [{ address: "172.24.0.1", family: "IPv4", internal: false }],
      "vEthernet (Default Switch)": [{ address: "172.25.0.1", family: "IPv4", internal: false }],
    } as unknown as NonNullable<Parameters<typeof computeDirectRoutes>[0]["interfaces"]>;

    expect(
      computeDirectRoutes({
        bindHost: "0.0.0.0",
        port: 3773,
        deviceId: "device-1",
        tailscaleHttpsBaseUrl: null,
        interfaces: withVirtuals,
      }),
    ).toEqual([
      "ws://192.168.1.44:3773/relay/direct/device-1",
      "ws://100.101.102.103:3773/relay/direct/device-1",
      "ws://192.168.2.10:3773/relay/direct/device-1",
      "ws://10.0.0.42:3773/relay/direct/device-1",
    ]);
  });

  it("resolves default and explicit ports from server origins", () => {
    expect(resolveOriginPort("http://127.0.0.1")).toBe(80);
    expect(resolveOriginPort("https://example.test")).toBe(443);
    expect(resolveOriginPort("http://127.0.0.1:3773")).toBe(3773);
    expect(resolveOriginPort("not-a-url")).toBeNull();
  });
});

describe("openLoopbackSocket + attachBufferedSocket", () => {
  it("delivers frames and closes that arrive before listeners attach", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const server = yield* HttpRouter.serve(
            HttpRouter.add(
              "GET",
              "/ws",
              Effect.gen(function* () {
                const request = yield* HttpServerRequest.HttpServerRequest;
                const socket = yield* request.upgrade;
                const reader = yield* socket.reader;
                const writer = yield* socket.writer;
                const drain = yield* Effect.gen(function* () {
                  while (true) yield* reader.pull;
                }).pipe(Effect.ignore, Effect.forkChild);
                // Send immediately on upgrade, then close right after.
                yield* writer.write("first-frame");
                yield* writer.write("second-frame");
                yield* writer.write(new Socket.CloseEvent(1000, "done"));
                yield* Fiber.join(drain);
                return HttpServerResponse.empty();
              }).pipe(Effect.scoped),
            ),
            { disableListenLog: true, disableLogger: true },
          ).pipe(
            Layer.provideMerge(
              NodeHttpServer.layer(() => NodeHttp.createServer(), { port: 0, host: "127.0.0.1" }),
            ),
            Layer.build,
          );
          const port = (
            Context.get(server, HttpServer.HttpServer).address as { readonly port: number }
          ).port;

          const socket = yield* Effect.promise(() =>
            openLoopbackSocket(`ws://127.0.0.1:${port}/ws`),
          );
          // Simulate async work between socket open and attaching pipe listeners.
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 40)));

          const received: Array<unknown> = [];
          let closed = 0;
          attachBufferedSocket(socket, {
            onMessage: (data) => received.push(data),
            onClose: () => {
              closed += 1;
            },
          });
          yield* Effect.promise(() => vi.waitFor(() => expect(closed).toBe(1), UNTIL));
          expect(received).toEqual(["first-frame", "second-frame"]);

          // Also verify end-to-end through openSecurePipe: buffered responses sent
          // right before loopback closes must finish encrypting before duplex closes.
          const [host, device] = yield* Effect.promise(() =>
            Promise.all([P256.generateKeyPair(), P256.generateKeyPair()]),
          );
          const toDevice: Array<Uint8Array> = [];
          const closes: Array<number> = [];
          const pipe = openSecurePipe({
            duplex: { send: (data) => toDevice.push(data), close: (code) => closes.push(code) },
            via: "direct",
            hostKeyPair: host,
            devicePublicKey: device.publicKey,
            hostId: "host-1",
            deviceId: "device-1",
            handshakeTimeoutMs: 1_000,
            openLocal: async () => {
              const local = await openLoopbackSocket(`ws://127.0.0.1:${port}/ws`);
              await new Promise((resolve) => setTimeout(resolve, 40));
              return local;
            },
            onClosed: () => undefined,
          });
          const initiator = yield* Effect.promise(() =>
            startKKInitiator({
              staticKeyPair: device,
              remoteStaticPublicKey: host.publicKey,
              prologue: securePrologue("host-1", "device-1"),
            }),
          );
          const message1 = yield* Effect.promise(() => initiator.writeMessage1());
          pipe.receive(handshakeFrame(message1));
          yield* Effect.promise(() =>
            vi.waitFor(() => expect(toDevice.length).toBeGreaterThan(0), UNTIL),
          );
          const reply = readHandshakeFrame(toDevice.shift()!, kkMessageLength());
          const { transport } = yield* Effect.promise(() => initiator.readMessage2(reply!));
          const decrypted: Array<string> = [];
          const deviceStream = new SecureStream({
            transport,
            sendFrame: (frame) => pipe.receive(frame.buffer),
            onRecord: (_type, body) => decrypted.push(fromUtf8(body)),
            onError: () => undefined,
          });
          deviceStream.sendRecord(SECURE_RECORD_CONFIRM, new Uint8Array([SECURE_CONFIRM_SESSION]));
          yield* Effect.promise(() =>
            vi.waitFor(() => {
              while (toDevice.length > 0) {
                deviceStream.receiveFrame(binaryFrameBytes(toDevice.shift())!);
              }
              expect(closes.length).toBe(1);
              expect(decrypted).toEqual(["first-frame", "second-frame"]);
            }, UNTIL),
          );
        }),
      ),
    );
  });
});
