import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  DEVICE_SOCKET_CONNECTING,
  DEVICE_SOCKET_OPEN,
  type DeviceHubSocket,
  type DeviceHubTransport,
} from "./hubTransport.ts";
import { DEVICE_MAX_FRAME_BYTES, DeviceFrameTooLargeError } from "./frameLimit.ts";
import { MultipartJpegParser } from "./mjpeg.ts";
import {
  AvccDemuxer,
  avcCodecString,
  createDeviceStreamClient,
  parseSemuPacket,
  STILL_FRAME_INTERVAL_MS,
} from "./stream.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A hub reached without any channel: sockets the test opens, requests it answers. */
function fakeTransport(answer: (path: string, method: string) => Response | Promise<Response>) {
  const sockets: Array<{
    path: string;
    socket: DeviceHubSocket;
    sent: unknown[];
    dispatch: (type: string, event: unknown) => void;
  }> = [];
  const requests: Array<{ path: string; method: string }> = [];
  const transport: DeviceHubTransport = {
    fetch: async (path, init) => {
      const method = init?.method ?? "GET";
      requests.push({ path, method });
      return answer(path, method);
    },
    socket: (path) => {
      const sent: unknown[] = [];
      const listeners = new Map<string, Set<(event: never) => void>>();
      const dispatch = (type: string, event: unknown) => {
        for (const listener of listeners.get(type) ?? []) (listener as (e: unknown) => void)(event);
      };
      let readyState = DEVICE_SOCKET_CONNECTING;
      const socket: DeviceHubSocket = {
        binaryType: "arraybuffer",
        get readyState() {
          return readyState;
        },
        protocol: "",
        addEventListener: (type, listener) => {
          const set = listeners.get(type) ?? new Set();
          set.add(listener as (event: never) => void);
          listeners.set(type, set);
        },
        removeEventListener: (type, listener) => {
          listeners.get(type)?.delete(listener as (event: never) => void);
        },
        send: (data) => sent.push(data),
        close: () => {
          readyState = 3;
        },
      };
      sockets.push({ path, socket, sent, dispatch });
      queueMicrotask(() => {
        readyState = DEVICE_SOCKET_OPEN;
        dispatch("open", {});
      });
      return socket;
    },
  };
  return { transport, sockets, requests };
}

const events = () => ({
  onStatus: vi.fn(),
  onScreen: vi.fn(),
  onInputConnected: vi.fn(),
  onVideoMode: vi.fn(),
});

const PNG = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]);

describe("AvccDemuxer", () => {
  it("reassembles tagged envelopes split across reads", () => {
    const demuxer = new AvccDemuxer();
    const envelope = new Uint8Array([0, 0, 0, 5, 1, 1, 0x64, 0, 0x1f, 0, 0, 0, 2, 2, 9]);
    expect(demuxer.push(envelope.subarray(0, 6))).toEqual([]);
    const chunks = demuxer.push(envelope.subarray(6));
    expect(chunks.map((chunk) => chunk.type)).toEqual(["description", "keyframe"]);
    expect(avcCodecString(chunks[0]!.payload)).toBe("avc1.64001f");
    expect(chunks[1]!.payload).toEqual(new Uint8Array([9]));
  });

  it("refuses a frame declared larger than the viewer accepts instead of buffering it", () => {
    const demuxer = new AvccDemuxer();
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, DEVICE_MAX_FRAME_BYTES + 1);
    expect(() => demuxer.push(header)).toThrow(DeviceFrameTooLargeError);
  });
});

describe("parseSemuPacket", () => {
  it("strips serve-emu's header and reads the keyframe flag and timestamp", () => {
    const packet = new Uint8Array(20);
    const view = new DataView(packet.buffer);
    view.setUint32(0, 0x53454d55);
    view.setUint8(4, 1);
    view.setUint8(5, 1);
    view.setBigUint64(8, 42n);
    packet.set([7, 7, 7, 7], 16);
    const parsed = parseSemuPacket(packet.buffer);
    expect(parsed.isKey).toBe(true);
    expect(parsed.timestamp).toBe(42);
    expect(parsed.data).toEqual(new Uint8Array([7, 7, 7, 7]));
  });
});

describe("MultipartJpegParser", () => {
  it("splits serve-sim's MJPEG parts by Content-Length across reads", () => {
    const jpeg = (fill: number) => new Uint8Array([0xff, 0xd8, fill, 0xff, 0xd9]);
    const part = (body: Uint8Array) => {
      const head = new TextEncoder().encode(
        `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${body.length}\r\n\r\n`,
      );
      const out = new Uint8Array(head.length + body.length + 2);
      out.set(head);
      out.set(body, head.length);
      out.set([13, 10], head.length + body.length);
      return out;
    };
    const stream = new Uint8Array([...part(jpeg(1)), ...part(jpeg(2))]);
    const parser = new MultipartJpegParser();
    const frames = [...parser.push(stream.subarray(0, 30)), ...parser.push(stream.subarray(30))];
    expect(frames).toEqual([jpeg(1), jpeg(2)]);
  });

  it("refuses a part whose Content-Length is past the limit", () => {
    const parser = new MultipartJpegParser();
    const head = new TextEncoder().encode(
      `--frame\r\nContent-Length: ${DEVICE_MAX_FRAME_BYTES + 1}\r\n\r\n`,
    );
    expect(() => parser.push(head)).toThrow(DeviceFrameTooLargeError);
  });
});

describe("createDeviceStreamClient", () => {
  it("sends iOS keys as HID usages only once the helper admitted input", async () => {
    // Bodies that send one chunk and stay open, like the hub's streams.
    const hub = fakeTransport(
      () =>
        new Response(
          new ReadableStream({
            start: (controller) => controller.enqueue(new Uint8Array([0])),
          }),
        ),
    );
    const client = createDeviceStreamClient(
      { platform: "ios", deviceId: "SIM 1", transport: hub.transport },
      { present: () => true },
      events(),
    );
    client.start();
    await vi.waitFor(() => expect(hub.sockets).toHaveLength(1));
    const input = hub.sockets[0]!;
    expect(input.path).toBe("/vendor/serve-sim/helper/ws?device=SIM%201");
    expect(hub.requests.map((request) => request.path)).toContain(
      "/vendor/serve-sim/helper/SIM%201/stream.mjpeg",
    );

    const key = { code: "KeyA", key: "a" } as KeyboardEvent;
    client.sendKey(key, "down");
    expect(input.sent).toEqual([]);

    input.dispatch("message", { data: new Uint8Array([0x83]).buffer });
    client.sendKey(key, "down");
    expect(input.sent).toHaveLength(1);
    const packet = input.sent[0] as Uint8Array;
    expect(packet[0]).toBe(0x06);
    expect(JSON.parse(new TextDecoder().decode(packet.subarray(1)))).toEqual({
      type: "down",
      usage: 0x04,
    });

    // Text from a phone's on-screen keyboard becomes key presses, with shift where needed.
    input.sent.length = 0;
    client.sendText("A!é");
    const strokes = (input.sent as Array<Uint8Array>).map((sent) =>
      JSON.parse(new TextDecoder().decode(sent.subarray(1))),
    );
    expect(strokes).toEqual([
      { type: "down", usage: 0xe1 },
      { type: "down", usage: 0x04 },
      { type: "up", usage: 0x04 },
      { type: "up", usage: 0xe1 },
      { type: "down", usage: 0xe1 },
      { type: "down", usage: 0x1e },
      { type: "up", usage: 0x1e },
      { type: "up", usage: 0xe1 },
    ]);
    client.stop();
  });

  it("shows Android stills about four times a second without WebCodecs, with touch still live", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 1080, height: 2400, close: vi.fn() })),
    );
    const hub = fakeTransport(() => new Response(PNG));
    const present = vi.fn(() => true);
    const watch = events();
    const client = createDeviceStreamClient(
      { platform: "android", deviceId: "emulator-5554", transport: hub.transport },
      { present },
      watch,
    );
    client.start();
    expect(watch.onVideoMode).toHaveBeenCalledWith("stills");
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.sockets[0]?.path).toBe("/vendor/serve-emu/ws?device=emulator-5554&video=0");
    expect(hub.requests[0]).toEqual({
      path: "/vendor/serve-emu/api/screenshot?device=emulator-5554",
      method: "POST",
    });
    expect(present).toHaveBeenCalledWith(expect.anything(), 1080, 2400);
    expect(watch.onStatus).toHaveBeenLastCalledWith("streaming", undefined);
    expect(watch.onScreen).toHaveBeenCalledWith({
      width: 1080,
      height: 2400,
      orientation: "portrait",
    });

    await vi.advanceTimersByTimeAsync(STILL_FRAME_INTERVAL_MS * 4);
    expect(hub.requests.length).toBeGreaterThanOrEqual(4);
    expect(hub.requests.length).toBeLessThanOrEqual(6);

    client.sendTouch("begin", 0.5, 0.25);
    expect(hub.sockets[0]!.sent).toEqual([
      JSON.stringify({ type: "touch", action: "down", x: 0.5, y: 0.25 }),
    ]);

    client.stop();
    const after = hub.requests.length;
    await vi.advanceTimersByTimeAsync(STILL_FRAME_INTERVAL_MS * 4);
    expect(hub.requests.length).toBe(after);
  });

  it("moves a Duo's video to the panel in front, and back to the ordinary stream when a panel is refused", async () => {
    // The panel feeds need WebCodecs; a decoder that is never configured is enough here.
    class FakeDecoder {
      static isConfigSupported = async () => ({ supported: true });
      state = "unconfigured";
      decodeQueueSize = 0;
      configure() {}
      close() {}
    }
    vi.stubGlobal("VideoDecoder", FakeDecoder);
    vi.stubGlobal("EncodedVideoChunk", function EncodedVideoChunk() {});
    const openBody = () =>
      new Response(
        new ReadableStream({ start: (controller) => controller.enqueue(new Uint8Array([0])) }),
      );
    const hub = fakeTransport((path) =>
      path.endsWith("/panel/1/stream.avcc") ? new Response(null, { status: 404 }) : openBody(),
    );
    const watch = {
      ...events(),
      onDuoControl: vi.fn(),
      onDuoUnavailable: vi.fn(),
      onDuoPanel: vi.fn(),
    };
    const client = createDeviceStreamClient(
      { platform: "ios", deviceId: "DUO", transport: hub.transport },
      { present: () => true },
      watch,
    );
    client.start();
    await vi.waitFor(() => expect(hub.sockets).toHaveLength(1));
    const input = hub.sockets[0]!;
    const config = (fields: Record<string, unknown>) =>
      input.dispatch("message", {
        data: new Uint8Array([0x82, ...new TextEncoder().encode(JSON.stringify(fields))]).buffer,
      });
    input.dispatch("message", { data: new Uint8Array([0x83]).buffer });
    config({
      width: 2007,
      height: 2853,
      orientation: "landscape_left",
      screenId: 3,
      supportsHingeAngle: true,
      hingeAngle: 180,
    });
    const sink = { present: () => true };
    client.setDuoPanels({ cover: sink, inner: sink });
    await vi.waitFor(() =>
      expect(hub.requests.map((request) => request.path)).toContain(
        "/vendor/serve-sim/helper/DUO/panel/3/stream.avcc",
      ),
    );
    expect(watch.onDuoPanel).toHaveBeenLastCalledWith(3);

    // Hinge commands go out tagged on the input socket and wait for their reply.
    client.controlDuo({ control: "pose", value: "closed" });
    const command = input.sent.at(-1) as Uint8Array;
    expect(command[0]).toBe(0x10);
    expect(JSON.parse(new TextDecoder().decode(command.subarray(1)))).toEqual({
      requestId: 1,
      command: { control: "pose", value: "closed" },
    });
    expect(watch.onDuoControl).toHaveBeenLastCalledWith({
      pending: true,
      requested: { control: "pose", value: "closed" },
      error: null,
    });
    input.dispatch("message", {
      data: new Uint8Array([
        0x90,
        ...new TextEncoder().encode(JSON.stringify({ requestId: 1, ok: true })),
      ]).buffer,
    });
    expect(watch.onDuoControl).toHaveBeenLastCalledWith({
      pending: false,
      requested: null,
      error: null,
    });

    // The cover takes over; its feed is refused, so the ordinary stream comes back.
    const mainRequests = () =>
      hub.requests.filter((request) => request.path === "/vendor/serve-sim/helper/DUO/stream.avcc")
        .length;
    const before = mainRequests();
    config({
      width: 1398,
      height: 2034,
      orientation: "portrait",
      screenId: 1,
      supportsHingeAngle: true,
      hingeAngle: 0,
    });
    await vi.waitFor(() => expect(watch.onDuoUnavailable).toHaveBeenCalled());
    await vi.waitFor(() => expect(mainRequests()).toBe(before + 1));
    expect(watch.onDuoPanel).toHaveBeenLastCalledWith(null);
    // Input stayed on the one admitted socket throughout.
    expect(hub.sockets).toHaveLength(1);
    client.stop();
  });

  it("falls back from a Duo panel feed that never paints without dropping the input socket", async () => {
    vi.useFakeTimers();
    class FakeDecoder {
      static isConfigSupported = async () => ({ supported: true });
      state = "unconfigured";
      decodeQueueSize = 0;
      configure() {}
      close() {}
    }
    vi.stubGlobal("VideoDecoder", FakeDecoder);
    vi.stubGlobal("EncodedVideoChunk", function EncodedVideoChunk() {});
    // The priming request answers; every video body opens and stays silent.
    const hub = fakeTransport((path) =>
      path.endsWith("stream.mjpeg")
        ? new Response(new Uint8Array([45, 45]))
        : new Response(new ReadableStream()),
    );
    const watch = { ...events(), onDuoUnavailable: vi.fn() };
    const client = createDeviceStreamClient(
      { platform: "ios", deviceId: "DUO", transport: hub.transport },
      { present: () => true },
      watch,
    );
    client.start();
    await vi.advanceTimersByTimeAsync(2_500);
    const input = hub.sockets[0]!;
    input.dispatch("message", { data: new Uint8Array([0x83]).buffer });
    input.dispatch("message", {
      data: new Uint8Array([
        0x82,
        ...new TextEncoder().encode(
          JSON.stringify({
            width: 2007,
            height: 2853,
            orientation: "landscape_left",
            screenId: 3,
            supportsHingeAngle: true,
            hingeAngle: 180,
          }),
        ),
      ]).buffer,
    });
    const sink = { present: () => true };
    client.setDuoPanels({ cover: sink, inner: sink });
    // Past the session's own first-frame deadline: only the panel feed gives up.
    await vi.advanceTimersByTimeAsync(16_000);
    expect(watch.onDuoUnavailable).toHaveBeenCalled();
    expect(watch.onStatus).not.toHaveBeenCalledWith("error", expect.anything());
    expect(input.socket.readyState).toBe(1);
    expect(hub.sockets).toHaveLength(1);
    client.stop();
  });

  it("never lets a held Duo touch end on the display that took over", async () => {
    const openBody = () =>
      new Response(
        new ReadableStream({ start: (controller) => controller.enqueue(new Uint8Array([0])) }),
      );
    const hub = fakeTransport(openBody);
    const client = createDeviceStreamClient(
      { platform: "ios", deviceId: "DUO", transport: hub.transport },
      { present: () => true },
      events(),
    );
    client.start();
    await vi.waitFor(() => expect(hub.sockets).toHaveLength(1));
    const input = hub.sockets[0]!;
    const config = (screenId: number) =>
      input.dispatch("message", {
        data: new Uint8Array([
          0x82,
          ...new TextEncoder().encode(
            JSON.stringify({
              width: screenId === 1 ? 1398 : 2007,
              height: screenId === 1 ? 2034 : 2853,
              orientation: "portrait",
              screenId,
              supportsHingeAngle: true,
              hingeAngle: screenId === 1 ? 0 : 180,
            }),
          ),
        ]).buffer,
      });
    const sent = () =>
      (input.sent as Array<Uint8Array>).map((packet) => ({
        tag: packet[0],
        body: JSON.parse(new TextDecoder().decode(packet.subarray(1))),
      }));
    input.dispatch("message", { data: new Uint8Array([0x83]).buffer });
    config(1);

    // A stance from this view: the held touch ends on the cover before the command goes out.
    client.sendRawTouch("begin", 0.3, 0.4);
    client.controlDuo({ control: "pose", value: "open" });
    client.sendRawTouch("move", 0.5, 0.5);
    client.sendRawTouch("end", 0.5, 0.5);
    expect(sent()).toEqual([
      { tag: 0x03, body: { type: "begin", x: 0.3, y: 0.4 } },
      { tag: 0x03, body: { type: "end", x: 0.3, y: 0.4 } },
      { tag: 0x10, body: { requestId: 1, command: { control: "pose", value: "open" } } },
    ]);
    input.dispatch("message", {
      data: new Uint8Array([0x90, ...new TextEncoder().encode('{"requestId":1,"ok":true}')]).buffer,
    });
    config(3);

    // The helper hands the input over on its own: the rest of the gesture is dropped.
    input.sent.length = 0;
    client.sendRawTouch("begin", 0.6, 0.6);
    config(1);
    client.sendRawTouch("move", 0.7, 0.7);
    client.sendRawTouch("end", 0.7, 0.7);
    expect(sent()).toEqual([{ tag: 0x03, body: { type: "begin", x: 0.6, y: 0.6 } }]);

    // The next gesture goes through as usual.
    client.sendRawTouch("begin", 0.2, 0.2);
    client.sendRawTouch("end", 0.2, 0.2);
    expect(
      sent()
        .slice(1)
        .map((packet) => packet.body.type),
    ).toEqual(["begin", "end"]);
    client.stop();
  });

  it("keeps an idle iOS stream open past 15s once a first frame has painted", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 118, height: 256, close: vi.fn() })),
    );
    const jpeg = new Uint8Array([0xff, 0xd8, 1, 0xff, 0xd9]);
    const head = new TextEncoder().encode(
      `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`,
    );
    const firstPart = new Uint8Array([...head, ...jpeg, 13, 10]);
    const hub = fakeTransport(
      () =>
        new Response(
          new ReadableStream({
            start: (controller) => controller.enqueue(firstPart),
          }),
        ),
    );
    const watch = events();
    const client = createDeviceStreamClient(
      { platform: "ios", deviceId: "SIM-IDLE", transport: hub.transport },
      { present: () => true },
      watch,
    );
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(watch.onStatus).toHaveBeenLastCalledWith("streaming", undefined);
    const requestsAfterFirstFrame = hub.requests.length;

    // An idle simulator sends no new frames for 30s; the stream must stay open without reconnecting.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(hub.requests.length).toBe(requestsAfterFirstFrame);
    expect(watch.onStatus).not.toHaveBeenCalledWith("error", expect.anything());
    client.stop();
  });

  it("caps iOS sendText at 256 characters", async () => {
    const hub = fakeTransport(
      () =>
        new Response(
          new ReadableStream({
            start: (controller) => controller.enqueue(new Uint8Array([0])),
          }),
        ),
    );
    const client = createDeviceStreamClient(
      { platform: "ios", deviceId: "SIM-CAP", transport: hub.transport },
      { present: () => true },
      events(),
    );
    client.start();
    await vi.waitFor(() => expect(hub.sockets).toHaveLength(1));
    const input = hub.sockets[0]!;
    input.dispatch("message", { data: new Uint8Array([0x83]).buffer });
    client.sendText("a".repeat(300));
    // Each lowercase ASCII character sends 2 packets (down + up), capped at 256 chars = 512 packets.
    expect(input.sent).toHaveLength(256 * 2);
    client.stop();
  });

  it("falls back to Android stills when WebCodecs rejects H.264, and resets cached state on stop", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 1080, height: 2400, close: vi.fn() })),
    );
    class UnsupportedDecoder {
      static isConfigSupported = async () => ({ supported: false });
      state = "unconfigured";
      decodeQueueSize = 0;
      configure() {}
      close() {}
    }
    vi.stubGlobal("VideoDecoder", UnsupportedDecoder);
    vi.stubGlobal("EncodedVideoChunk", function EncodedVideoChunk() {});

    const hub = fakeTransport(() => new Response(PNG));
    const watch = events();
    const client = createDeviceStreamClient(
      { platform: "android", deviceId: "emu-fallback", transport: hub.transport },
      { present: () => true },
      watch,
    );
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    const socket = hub.sockets[0]!;
    expect(socket.path).toBe("/vendor/serve-emu/ws?device=emu-fallback&frame-meta=1");

    // Send a SEMU keyframe containing an Annex-B SPS NAL (00 00 00 01 67 64 00 1f).
    const packet = new Uint8Array(24);
    const view = new DataView(packet.buffer);
    view.setUint32(0, 0x53454d55);
    view.setUint8(4, 1);
    view.setUint8(5, 1);
    view.setBigUint64(8, 100n);
    packet.set([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f], 16);
    socket.dispatch("message", { data: packet.buffer });

    await vi.advanceTimersByTimeAsync(0);
    expect(watch.onVideoMode).toHaveBeenCalledWith("stills");
    expect(hub.sockets[1]?.path).toBe("/vendor/serve-emu/ws?device=emu-fallback&video=0");
    expect(watch.onStatus).toHaveBeenLastCalledWith("streaming", undefined);

    // Stopping resets mode and screen so a restart re-emits them once fallback triggers again.
    client.stop();
    watch.onScreen.mockClear();
    watch.onVideoMode.mockClear();
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    hub.sockets[2]!.dispatch("message", { data: packet.buffer });
    await vi.advanceTimersByTimeAsync(0);
    expect(watch.onVideoMode).toHaveBeenCalledWith("stills");
    expect(watch.onScreen).toHaveBeenCalledWith({
      width: 1080,
      height: 2400,
      orientation: "portrait",
    });
    client.stop();
  });

  it("buffers Android's first keyframe while configuring WebCodecs and throttles reset-video", async () => {
    vi.useFakeTimers();
    let resolveSupport: ((result: { supported: boolean }) => void) | null = null;
    const decoded: unknown[] = [];
    class FakeDecoder {
      static isConfigSupported = () =>
        new Promise<{ supported: boolean }>((resolve) => {
          resolveSupport = resolve;
        });
      state = "unconfigured";
      decodeQueueSize = 0;
      configure() {
        this.state = "configured";
      }
      decode(chunk: unknown) {
        decoded.push(chunk);
      }
      close() {
        this.state = "closed";
      }
    }
    vi.stubGlobal("VideoDecoder", FakeDecoder);
    vi.stubGlobal(
      "EncodedVideoChunk",
      class FakeChunk {
        readonly init: unknown;
        constructor(init: unknown) {
          this.init = init;
        }
      },
    );

    const hub = fakeTransport(() => new Response(PNG));
    const client = createDeviceStreamClient(
      { platform: "android", deviceId: "emu-key", transport: hub.transport },
      { present: () => true },
      events(),
    );
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    const socket = hub.sockets[0]!;

    const makePacket = (isKey: boolean, payload: number[], ts: bigint) => {
      const buf = new Uint8Array(16 + payload.length);
      const view = new DataView(buf.buffer);
      view.setUint32(0, 0x53454d55);
      view.setUint8(4, 1);
      view.setUint8(5, isKey ? 1 : 0);
      view.setBigUint64(8, ts);
      buf.set(payload, 16);
      return buf.buffer;
    };

    // Two delta frames before SPS should trigger at most one throttled reset-video request.
    socket.dispatch("message", { data: makePacket(false, [0, 0, 0, 1, 0x41, 0x01], 1n) });
    socket.dispatch("message", { data: makePacket(false, [0, 0, 0, 1, 0x41, 0x02], 2n) });
    expect(
      socket.sent.filter((m) => m === JSON.stringify({ type: "reset-video", ack: false })),
    ).toHaveLength(1);

    // Keyframe with SPS starts async configure and is buffered until configured.
    socket.dispatch("message", {
      data: makePacket(true, [0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f, 0, 0, 0, 1, 0x65, 0x88], 10n),
    });
    expect(decoded).toHaveLength(0);
    resolveSupport!({ supported: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(decoded).toHaveLength(1);
    client.stop();
  });

  it("maps Android text-editing shortcuts with metaState and normalizes CRLF paste without truncating short lines", async () => {
    const hub = fakeTransport(() => new Response(PNG));
    const client = createDeviceStreamClient(
      { platform: "android", deviceId: "emulator-5554", transport: hub.transport },
      { present: () => true },
      events(),
    );
    client.start();
    await Promise.resolve();
    const socket = hub.sockets[0]!;
    const key = (init: Partial<KeyboardEvent>) =>
      ({
        key: "",
        code: "",
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        ...init,
      }) as KeyboardEvent;

    client.sendKey(key({ key: "a", metaKey: true }), "down");
    client.sendKey(key({ key: "z", metaKey: true }), "down");
    client.sendKey(key({ key: "Z", metaKey: true, shiftKey: true }), "down");
    client.sendKey(key({ key: "y", ctrlKey: true }), "down");
    client.sendKey(key({ key: "y", metaKey: true }), "down");
    client.sendKey(key({ key: "ArrowLeft", shiftKey: true }), "down");
    client.sendKey(key({ key: "ArrowLeft", altKey: true }), "down");
    client.sendKey(key({ key: "ArrowUp", altKey: true }), "down");
    client.sendKey(key({ key: "ArrowDown", ctrlKey: true, shiftKey: true }), "down");
    client.sendKey(key({ key: "ArrowRight", altKey: true, shiftKey: true }), "down");
    client.sendKey(key({ key: "Backspace", altKey: true }), "down");
    client.sendKey(key({ key: "ArrowLeft", metaKey: true }), "down");
    client.sendKey(key({ key: "ArrowRight", metaKey: true, shiftKey: true }), "down");
    client.sendKey(key({ key: "Backspace", metaKey: true }), "down");
    client.sendKey(key({ key: "ArrowLeft" }), "down");

    expect(socket.sent.map((entry) => JSON.parse(entry as string))).toEqual([
      { type: "key", keycode: 29, metaState: 0x1000 },
      { type: "key", keycode: 54, metaState: 0x1000 },
      { type: "key", keycode: 54, metaState: 0x1001 },
      { type: "key", keycode: 53, metaState: 0x1000 },
      { type: "key", keycode: 21, metaState: 0x01 },
      { type: "key", keycode: 21, metaState: 0x1000 },
      { type: "key", keycode: 19, metaState: 0x1000 },
      { type: "key", keycode: 20, metaState: 0x1001 },
      { type: "key", keycode: 22, metaState: 0x1001 },
      { type: "key", keycode: 67, metaState: 0x1000 },
      { type: "key", keycode: 122 },
      { type: "key", keycode: 123, metaState: 0x01 },
      { type: "key", keycode: 67, metaState: 0x02 },
      { type: "key", keycode: 21 },
    ]);

    socket.sent.length = 0;
    const fortyLines = Array.from({ length: 40 }, () => "x").join("\r\n");
    client.sendText(fortyLines);
    expect(socket.sent.map((entry) => JSON.parse(entry as string))).toEqual([
      { type: "text", text: Array.from({ length: 40 }, () => "x").join("\n") },
    ]);
    client.stop();
  });

  it("wraps iOS Meta editing chords atomically without dropping keyup for previously held keys", async () => {
    const hub = fakeTransport(
      () =>
        new Response(
          new ReadableStream({
            start: (controller) => controller.enqueue(new Uint8Array([0])),
          }),
        ),
    );
    const client = createDeviceStreamClient(
      { platform: "ios", deviceId: "SIM 1", transport: hub.transport },
      { present: () => true },
      events(),
    );
    client.start();
    await vi.waitFor(() => expect(hub.sockets).toHaveLength(1));
    const input = hub.sockets[0]!;
    input.dispatch("message", { data: new Uint8Array([0x83]).buffer });

    const chord = { code: "KeyZ", key: "z", metaKey: true, shiftKey: true } as KeyboardEvent;
    client.sendKey(chord, "down");
    client.sendKey(chord, "up");
    const strokes = (input.sent as Array<Uint8Array>).map((sent) =>
      JSON.parse(new TextDecoder().decode(sent.subarray(1))),
    );
    expect(strokes).toEqual([
      { type: "down", usage: 0xe3 },
      { type: "down", usage: 0xe1 },
      { type: "down", usage: 0x1d },
      { type: "up", usage: 0x1d },
      { type: "up", usage: 0xe1 },
      { type: "up", usage: 0xe3 },
    ]);

    // Holding ArrowLeft, pressing Command, then releasing ArrowLeft while Command is still held
    // must still send ArrowLeft up.
    input.sent.length = 0;
    client.sendKey(
      { code: "ArrowLeft", key: "ArrowLeft", metaKey: false } as KeyboardEvent,
      "down",
    );
    client.sendKey({ code: "ArrowLeft", key: "ArrowLeft", metaKey: true } as KeyboardEvent, "up");
    expect(
      (input.sent as Array<Uint8Array>).map((sent) =>
        JSON.parse(new TextDecoder().decode(sent.subarray(1))),
      ),
    ).toEqual([
      { type: "down", usage: 0x50 },
      { type: "up", usage: 0x50 },
    ]);
    client.stop();
  });
});
