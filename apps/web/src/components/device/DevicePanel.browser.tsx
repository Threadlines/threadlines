import "../../index.css";

import { scopeThreadRef } from "@threadlines/client-runtime";
import {
  type DeviceChannelEvent,
  type DeviceChannelOpen,
  type DeviceDetail,
  type DeviceLogsInput,
  type DeviceLogsResult,
  type DeviceServiceState,
  type DeviceSession,
  type EnvironmentApi,
  EnvironmentId,
  ThreadId,
} from "@threadlines/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import { writePrimaryEnvironmentDescriptor } from "../../environments/primary/context";
import { COMPOSER_DRAFT_STORAGE_KEY, useComposerDraftStore } from "../../composerDraftStore";
import { clearAttachmentBlobsForTest } from "../../lib/attachmentBlobStore";
import { resetTestPage } from "../../lib/testPage.browser-harness";
import { publishComposerImageSupport } from "../chat/composerImageSupport";
import { useKeptDeviceRecordings } from "./deviceRecordingHandoff";
import { useDeviceVisualDiffStore } from "./deviceVisualDiffStore";
import { DeviceFloatingWindow } from "./DeviceFloatingWindow";
import { DevicePanel } from "./DevicePanel";
import {
  type AgentDeviceReveal,
  consumePendingAgentDeviceReveal,
  onAgentDeviceReveal,
  onAgentOpenedDevice,
  resetDeviceStateForTests,
  selectThreadDevice,
} from "./deviceState";
import { readThreadDeviceViews } from "./deviceViewStore";

const ENVIRONMENT_ID = EnvironmentId.make("environment-devices");
const THREAD_ID = ThreadId.make("thread-devices");
const THREAD_KEY = `${ENVIRONMENT_ID}:${THREAD_ID}`;
const THREAD_REF = scopeThreadRef(ENVIRONMENT_ID, THREAD_ID);

const IPHONE = {
  id: "SIM-1",
  platform: "ios",
  name: "iPhone 17 Pro",
  version: "iOS 27.2",
  booted: false,
  physical: false,
} as const;
const DUO = {
  id: "DUO-1",
  platform: "ios",
  name: "Renamed phone",
  version: "iOS 27.2",
  booted: true,
  physical: false,
  model: "com.apple.CoreSimulator.SimDeviceType.iPhone-Duo",
} as const;
const PIXEL = {
  id: "emulator-5554",
  platform: "android",
  name: "Pixel 9",
  version: "Android 16",
  booted: true,
  physical: false,
} as const;

function deviceState(patch: Partial<DeviceServiceState> = {}): DeviceServiceState {
  return {
    enabled: true,
    agentAccessEnabled: false,
    hostStatus: "ready",
    platforms: [
      { platform: "ios", available: true },
      { platform: "android", available: true },
    ],
    incompletePlatforms: [],
    tools: {
      hub: { requiredVersion: "0.22.1", installedVersions: ["0.22.1"], runningVersion: "0.22.1" },
      agent: { requiredVersion: "0.9.0", installedVersions: [], runningVersion: null },
    },
    hubInstalled: true,
    agentDeviceInstalled: false,
    devices: [IPHONE, PIXEL],
    sessions: [],
    bootingDevices: [],
    revision: 1,
    ...patch,
  };
}

const session = (
  deviceId: string,
  platform: "ios" | "android",
  openedBy: "user" | "agent",
): DeviceSession => ({
  threadId: THREAD_ID,
  deviceId,
  platform,
  openedAt: "2026-11-20T00:00:00.000Z",
  bootedByThreadlines: true,
  openedBy,
});

const DETAIL: DeviceDetail = {
  deviceId: IPHONE.id,
  settings: { appearance: "light", textSize: "default", reduceMotion: false },
  foregroundApp: null,
  readAt: "2026-11-20T00:00:00.000Z",
};

const LOG_LINES: DeviceLogsResult["entries"] = [
  { timestamp: "2026-12-09 10:00:00.100", level: "info", process: "Shop", message: "Loaded cart" },
  {
    timestamp: "2026-12-09 10:00:01.200",
    level: "error",
    process: "Shop",
    tag: "Checkout",
    message: "Payment sheet failed to present",
  },
];

interface FakeChannel {
  readonly input: DeviceChannelOpen;
  readonly emit: (event: DeviceChannelEvent) => void;
  stopped: boolean;
}

/** A computer with devices, answering from `state` and holding every channel the tab opens. */
function fakeComputer(initial: DeviceServiceState) {
  let state = initial;
  let listener: ((next: DeviceServiceState) => void) | null = null;
  const channels: FakeChannel[] = [];
  const device = {
    list: vi.fn(async () => state),
    updateTool: vi.fn(async () => state),
    open: vi.fn(async (input: { deviceId: string; platform: "ios" | "android" }) =>
      session(input.deviceId, input.platform, "user"),
    ),
    close: vi.fn(async () => undefined),
    shutdown: vi.fn(async () => undefined),
    detail: vi.fn(async () => DETAIL),
    action: vi.fn(async () => DETAIL),
    logs: vi.fn(async (input: DeviceLogsInput): Promise<DeviceLogsResult> => ({
      deviceId: input.deviceId,
      platform: "ios",
      foregroundApp: { id: "com.example.shop", name: "Shop" },
      entries: LOG_LINES.filter((entry) => input.level !== "error" || entry.level === "error"),
      truncated: false,
      source: "simctl",
      readAt: "2026-12-09T10:00:02.000Z",
    })),
    subscribeState: (next: (value: DeviceServiceState) => void) => {
      listener = next;
      next(state);
      return () => {
        listener = null;
      };
    },
    channel: {
      open: (input: DeviceChannelOpen, emit: (event: DeviceChannelEvent) => void) => {
        const channel: FakeChannel = { input, emit, stopped: false };
        channels.push(channel);
        return () => {
          channel.stopped = true;
        };
      },
      send: vi.fn(async () => undefined),
      credit: vi.fn(async () => undefined),
    },
  };
  const settings = { update: vi.fn(async () => ({})) };
  __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, {
    device,
    settings,
  } as unknown as EnvironmentApi);
  return {
    device,
    settings,
    channels,
    push(next: DeviceServiceState) {
      state = next;
      listener?.(next);
    },
    channel(path: string) {
      return channels.find((channel) => channel.input.path === path && !channel.stopped);
    },
  };
}

function base64(bytes: Uint8Array) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** A JPEG of a plain screen, wrapped as serve-sim's AVCC "seed" envelope. */
async function seedEnvelope(width = 118, height = 256): Promise<Uint8Array> {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d")!;
  context.fillStyle = "#3b82f6";
  context.fillRect(0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob>((resolve) =>
    canvas.toBlob((value) => resolve(value!), "image/jpeg"),
  );
  const jpeg = new Uint8Array(await blob.arrayBuffer());
  const envelope = new Uint8Array(5 + jpeg.length);
  new DataView(envelope.buffer).setUint32(0, jpeg.length + 1);
  envelope[4] = 4;
  envelope.set(jpeg, 5);
  return envelope;
}

/** One tagged message from serve-sim's helper socket, as the channel carries it. */
const helperMessage = (tag: number, payload?: unknown): DeviceChannelEvent => {
  const json =
    payload === undefined ? new Uint8Array() : new TextEncoder().encode(JSON.stringify(payload));
  return {
    _tag: "message",
    binary: true,
    final: true,
    data: base64(new Uint8Array([tag, ...json])),
  };
};

/** What the Device tab sent on the helper socket, decoded: tag and JSON. */
const helperSends = (send: ReturnType<typeof vi.fn>) =>
  send.mock.calls.flatMap(([input]) => {
    const { binary, data } = input as { binary: boolean; data: string };
    if (!binary) return [];
    const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
    return [
      { tag: bytes[0], body: JSON.parse(new TextDecoder().decode(bytes.subarray(1)) || "null") },
    ];
  });

/** What the Device tab sent on an Android serve-emu socket, decoded as JSON objects. */
const androidSends = (send: ReturnType<typeof vi.fn>, from = 0) =>
  send.mock.calls.slice(from).flatMap(([input]) => {
    const { binary, data } = input as { binary?: boolean; data: string };
    if (binary) return [];
    return [JSON.parse(data) as Record<string, unknown>];
  });

const answered = new WeakSet<FakeChannel>();

/** Answers the next unanswered request to a hub path with a body, as the hub would. */
async function answerHttp(
  computer: ReturnType<typeof fakeComputer>,
  path: string,
  contentType: string,
  body: Uint8Array,
) {
  let channel: FakeChannel | undefined;
  await vi.waitFor(() => {
    channel = computer.channels.find(
      (entry) => entry.input.path === path && !entry.stopped && !answered.has(entry),
    );
    expect(channel).toBeDefined();
  });
  answered.add(channel!);
  channel!.emit({ _tag: "opened", status: 200, contentType });
  channel!.emit({ _tag: "data", data: base64(body) });
  channel!.emit({ _tag: "end" });
}

async function pngBytes(width = 100, height = 200): Promise<Uint8Array> {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d")!;
  context.fillStyle = "#22c55e";
  context.fillRect(0, 0, width, height);
  const blob = await new Promise<Blob>((resolve) =>
    canvas.toBlob((value) => resolve(value!), "image/png"),
  );
  return new Uint8Array(await blob.arrayBuffer());
}

const answerScreenshot = async (computer: ReturnType<typeof fakeComputer>) =>
  answerHttp(computer, "/vendor/serve-sim/api/screenshot", "image/png", await pngBytes());

/** serve-sim's accessibility tree: one labeled button on a 100×200 screen. */
const IOS_AX_TREE = [
  {
    frame: { x: 0, y: 0, width: 100, height: 200 },
    type: "Application",
    children: [
      {
        frame: { x: 10, y: 40, width: 80, height: 40 },
        type: "Button",
        AXLabel: "Checkout",
        AXUniqueId: "checkout-button",
      },
    ],
  },
];
const answerAxTree = (computer: ReturnType<typeof fakeComputer>, deviceId = IPHONE.id) =>
  answerHttp(
    computer,
    `/vendor/serve-sim/helper/${deviceId}/ax`,
    "application/json",
    new TextEncoder().encode(JSON.stringify(IOS_AX_TREE)),
  );

const primed = new WeakSet<FakeChannel>();

/** Brings a fresh iPhone stream to its first frame, so the capture controls turn on. */
async function streamIphone(computer: ReturnType<typeof fakeComputer>, deviceId = IPHONE.id) {
  const fresh = (path: string) =>
    computer.channels.find(
      (channel) => channel.input.path === path && !channel.stopped && !primed.has(channel),
    );
  let prime: FakeChannel | undefined;
  await vi.waitFor(() => {
    prime = fresh(`/vendor/serve-sim/helper/${deviceId}/stream.mjpeg`);
    expect(prime).toBeDefined();
  });
  primed.add(prime!);
  prime!.emit({ _tag: "opened", status: 200, contentType: "multipart/x-mixed-replace" });
  prime!.emit({ _tag: "data", data: base64(new Uint8Array([45, 45])) });
  let video: FakeChannel | undefined;
  await vi.waitFor(() => {
    video = fresh(`/vendor/serve-sim/helper/${deviceId}/stream.avcc`);
    expect(video).toBeDefined();
  });
  primed.add(video!);
  video!.emit({ _tag: "opened", status: 200, contentType: "application/octet-stream" });
  video!.emit({ _tag: "data", data: base64(await seedEnvelope()) });
}

const composerDraft = () => useComposerDraftStore.getState().getComposerDraft(THREAD_REF);

function Host(props: { visible: boolean; onOpenInPanel?: (deviceId: string) => void }) {
  return (
    <div style={{ display: "flex", gap: 0 }}>
      {/* The chat column the float is measured against. */}
      <div style={{ width: 600, height: 720, position: "relative" }}>
        {props.onOpenInPanel ? (
          <DeviceFloatingWindow
            environmentId={ENVIRONMENT_ID}
            threadId={THREAD_ID}
            threadKey={THREAD_KEY}
            onOpenInPanel={props.onOpenInPanel}
          />
        ) : null}
      </div>
      <div style={{ width: 420, height: 720, display: "flex" }}>
        <DevicePanel
          environmentId={ENVIRONMENT_ID}
          threadId={THREAD_ID}
          threadKey={THREAD_KEY}
          visible={props.visible}
        />
      </div>
    </div>
  );
}

/** Both devices booted and open in the thread, the iPhone shown. */
function twoOpenDevices() {
  selectThreadDevice(THREAD_KEY, IPHONE.id);
  return fakeComputer(
    deviceState({
      devices: [{ ...IPHONE, booted: true }, PIXEL],
      sessions: [session(IPHONE.id, "ios", "user"), session(PIXEL.id, "android", "user")],
    }),
  );
}

const openChannels = (computer: ReturnType<typeof fakeComputer>) =>
  computer.channels.filter((channel) => !channel.stopped).map((channel) => channel.input.path);

describe("DevicePanel", () => {
  beforeEach(() => {
    writePrimaryEnvironmentDescriptor({
      environmentId: ENVIRONMENT_ID,
      label: "This computer",
      capabilities: { devices: true },
    } as never);
  });

  afterEach(async () => {
    __resetEnvironmentApiOverridesForTests();
    resetDeviceStateForTests();
    writePrimaryEnvironmentDescriptor(null);
    useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
    useKeptDeviceRecordings.setState({}, true);
    useDeviceVisualDiffStore.setState({ pinnedByKey: {} });
    publishComposerImageSupport(THREAD_KEY, true);
    localStorage.removeItem(COMPOSER_DRAFT_STORAGE_KEY);
    await clearAttachmentBlobsForTest();
    await resetTestPage();
  });

  it("explains setup and installs nothing until Use devices is turned on", async () => {
    const computer = fakeComputer(
      deviceState({ enabled: false, hostStatus: "disabled", devices: [], hubInstalled: false }),
    );
    await render(<Host visible />);

    await expect.element(page.getByRole("heading", { name: "Set up devices" })).toBeVisible();
    await expect.element(page.getByText("expo-device-hub 0.22.1")).toBeVisible();
    expect(computer.device.list).not.toHaveBeenCalled();

    await page.getByRole("switch", { name: "Use devices", exact: true }).click();
    await vi.waitFor(() =>
      expect(computer.settings.update).toHaveBeenCalledWith({ enableDevices: true }),
    );
    await vi.waitFor(() => expect(computer.device.list).toHaveBeenCalledWith({ refresh: true }));
  });

  it("opens a device for the thread and shows its screen through the device channel", async () => {
    const computer = fakeComputer(deviceState());
    const mounted = await render(<Host visible />);

    await page.getByRole("button", { name: "Start iPhone 17 Pro" }).click();
    await vi.waitFor(() =>
      expect(computer.device.open).toHaveBeenCalledWith({
        threadId: THREAD_ID,
        deviceId: IPHONE.id,
        platform: "ios",
      }),
    );
    computer.push(
      deviceState({
        devices: [{ ...IPHONE, booted: true }, PIXEL],
        sessions: [session(IPHONE.id, "ios", "user")],
        revision: 2,
      }),
    );
    await expect.element(page.getByRole("toolbar", { name: "Device controls" })).toBeVisible();

    // The helper is primed through its MJPEG stream, then the input socket opens.
    await vi.waitFor(() =>
      expect(computer.channel("/vendor/serve-sim/helper/SIM-1/stream.mjpeg")).toBeDefined(),
    );
    const prime = computer.channel("/vendor/serve-sim/helper/SIM-1/stream.mjpeg")!;
    prime.emit({ _tag: "opened", status: 200, contentType: "multipart/x-mixed-replace" });
    prime.emit({ _tag: "data", data: base64(new Uint8Array([45, 45])) });
    await vi.waitFor(() => expect(computer.channel("/vendor/serve-sim/helper/ws")).toBeDefined());
    expect(computer.channel("/vendor/serve-sim/helper/ws")!.input).toMatchObject({
      _tag: "ws",
      query: { device: "SIM-1" },
    });

    const video = computer.channel("/vendor/serve-sim/helper/SIM-1/stream.avcc")!;
    expect(video.input).toMatchObject({ _tag: "http", method: "GET" });
    video.emit({ _tag: "opened", status: 200, contentType: "application/octet-stream" });
    video.emit({ _tag: "data", data: base64(await seedEnvelope()) });

    await expect.element(page.getByText("Connecting to the screen…")).not.toBeInTheDocument();
    const canvas = document.querySelector<HTMLCanvasElement>("[data-testid=device-frame] canvas");
    expect(canvas?.width).toBe(118);
    await vi.waitFor(() => expect(computer.device.channel.credit).toHaveBeenCalled());

    // Only the device on screen streams: hiding the tab drops every channel.
    await mounted.rerender(<Host visible={false} />);
    await vi.waitFor(() =>
      expect(computer.channels.every((channel) => channel.stopped)).toBe(true),
    );
  });

  it("shows open devices as chips; only the shown one streams, and chips rename and close", async () => {
    const computer = twoOpenDevices();
    await render(<Host visible />);

    const chips = page.getByRole("tablist", { name: "Open devices" });
    await expect.element(chips.getByRole("tab", { name: "iPhone 17 Pro" })).toBeVisible();
    await expect.element(chips.getByRole("tab", { name: "Pixel 9" })).toBeVisible();
    await vi.waitFor(() =>
      expect(openChannels(computer)).toContain("/vendor/serve-sim/helper/SIM-1/stream.mjpeg"),
    );

    // Switching releases the hidden device's channels and opens the shown one's.
    await chips.getByRole("tab", { name: "Pixel 9" }).click();
    await vi.waitFor(() => {
      const open = openChannels(computer);
      expect(open.some((path) => path.startsWith("/vendor/serve-sim/"))).toBe(false);
      expect(open).toContain("/vendor/serve-emu/ws");
    });

    // Double-click renames; the name is kept for the thread.
    await chips.getByRole("tab", { name: "Pixel 9" }).dblClick();
    const field = page.getByRole("textbox", { name: "Rename Pixel 9" });
    await field.fill("Checkout phone");
    await userEvent.keyboard("{Enter}");
    await expect.element(chips.getByRole("tab", { name: "Checkout phone" })).toBeVisible();
    expect(readThreadDeviceViews(THREAD_KEY).names).toEqual({ [PIXEL.id]: "Checkout phone" });

    // The chip's menu closes the device; the tab moves to the chip beside it.
    await chips.getByRole("button", { name: "Checkout phone menu" }).click();
    await page.getByRole("menuitem", { name: "Close device" }).click();
    await vi.waitFor(() =>
      expect(computer.device.close).toHaveBeenCalledWith({
        threadId: THREAD_ID,
        deviceId: PIXEL.id,
        shutdown: false,
      }),
    );
    expect(readThreadDeviceViews(THREAD_KEY).selected).toBe(IPHONE.id);
  });

  it("floats the device over the chat, kept inside the window, and docks it again", async () => {
    const computer = twoOpenDevices();
    const docked: string[] = [];
    await render(<Host visible onOpenInPanel={(deviceId) => docked.push(deviceId)} />);

    await page.getByRole("button", { name: "Float over the chat" }).click();
    await expect.element(page.getByTestId("device-floating-placeholder")).toBeVisible();
    const float = page.getByTestId("device-float");
    await expect.element(float).toBeVisible();
    // The float now holds the screen; the tab holds nothing for it.
    await vi.waitFor(() =>
      expect(
        openChannels(computer).filter(
          (path) => path === "/vendor/serve-sim/helper/SIM-1/stream.mjpeg",
        ),
      ).toHaveLength(1),
    );

    // Dragged far past the window's corner, it stops at the edge.
    const corner = document.createElement("div");
    corner.style.cssText = "position:fixed;left:0;top:0;width:2px;height:2px;";
    document.body.append(corner);
    await userEvent.dragAndDrop(
      page.getByTestId("device-float-handle"),
      page.elementLocator(corner),
    );
    corner.remove();
    await vi.waitFor(() => {
      const rect = float.element().getBoundingClientRect();
      expect([rect.left, rect.top]).toEqual([8, 8]);
    });

    await float.getByRole("button", { name: "Open in right panel" }).click();
    expect(docked).toEqual([IPHONE.id]);

    // Close dismisses the float; the device stays open.
    await float.getByRole("button", { name: "Close floating device" }).click();
    await expect.element(page.getByTestId("device-float")).not.toBeInTheDocument();
    await expect.element(page.getByRole("toolbar", { name: "Device controls" })).toBeVisible();
    expect(computer.device.close).not.toHaveBeenCalled();
  });

  it("reads the iOS event log through the channel while Tools is open", async () => {
    const computer = twoOpenDevices();
    const mounted = await render(<Host visible />);

    await page.getByRole("button", { name: "Tools" }).click();
    await vi.waitFor(() =>
      expect(computer.channel("/vendor/serve-sim/api/event-log/events")).toBeDefined(),
    );
    const log = computer.channel("/vendor/serve-sim/api/event-log/events")!;
    expect(log.input).toMatchObject({ _tag: "http", query: { device: "SIM-1", limit: "100" } });
    log.emit({ _tag: "opened", status: 200, contentType: "text/event-stream" });
    const text = (value: string) => base64(new TextEncoder().encode(value));
    log.emit({
      _tag: "data",
      data: text(
        'data: {"events":[{"id":1,"timestamp":"2026-11-20T10:00:00Z","kind":"app","summary":"Launched Settings"}]}\n\n',
      ),
    });
    log.emit({
      _tag: "data",
      data: text('data: {"event":{"id":2,"kind":"ui","summary":"Opened General"}}\n\n'),
    });
    const list = page.getByRole("list", { name: "Device events" });
    await expect.element(list.getByText("Opened General")).toBeVisible();
    await expect.element(list.getByText("Launched Settings")).toBeVisible();

    await page.getByRole("button", { name: "Close tools" }).click();
    await vi.waitFor(() => expect(log.stopped).toBe(true));

    // Tools left open while another right-panel tab shows reads nothing.
    await page.getByRole("button", { name: "Tools" }).click();
    await vi.waitFor(() =>
      expect(computer.channel("/vendor/serve-sim/api/event-log/events")).toBeDefined(),
    );
    const reopened = computer.channel("/vendor/serve-sim/api/event-log/events")!;
    await mounted.rerender(<Host visible={false} />);
    await vi.waitFor(() => expect(reopened.stopped).toBe(true));
  });

  it("reports a device an agent opened, but not one already open when the tab loaded", async () => {
    const computer = fakeComputer(
      deviceState({ sessions: [session(PIXEL.id, "android", "agent")] }),
    );
    const opened: string[] = [];
    const stop = onAgentOpenedDevice((_environmentId, next) => opened.push(next.deviceId));
    await render(<Host visible />);
    await expect.element(page.getByText("Open in this thread")).toBeVisible();
    expect(opened).toEqual([]);

    computer.push(
      deviceState({
        devices: [{ ...IPHONE, booted: true }, PIXEL],
        sessions: [session(PIXEL.id, "android", "agent"), session(IPHONE.id, "ios", "agent")],
        revision: 2,
      }),
    );
    await vi.waitFor(() => expect(opened).toEqual([IPHONE.id]));
    stop();
  });

  it("shows an iPhone Duo's displays from their own feeds, takes stances, and keeps touches on the screen in front", async () => {
    const computer = fakeComputer(deviceState({ devices: [DUO] }));
    await render(<Host visible />);
    await page.getByRole("button", { name: "Open Renamed phone" }).click();
    computer.push(
      deviceState({ devices: [DUO], sessions: [session(DUO.id, "ios", "user")], revision: 2 }),
    );
    await vi.waitFor(() =>
      expect(computer.channel("/vendor/serve-sim/helper/DUO-1/stream.mjpeg")).toBeDefined(),
    );
    const prime = computer.channel("/vendor/serve-sim/helper/DUO-1/stream.mjpeg")!;
    prime.emit({ _tag: "opened", status: 200, contentType: "multipart/x-mixed-replace" });
    prime.emit({ _tag: "data", data: base64(new Uint8Array([45, 45])) });
    await vi.waitFor(() => expect(computer.channel("/vendor/serve-sim/helper/ws")).toBeDefined());
    const input = computer.channel("/vendor/serve-sim/helper/ws")!;
    input.emit({ _tag: "opened" });
    input.emit(helperMessage(0x83));
    // Book: the inner display is in front, half open, so both displays show.
    input.emit(
      helperMessage(0x82, {
        width: 2007,
        height: 2853,
        orientation: "landscape_left",
        screenId: 3,
        supportsHingeAngle: true,
        hingeAngle: 90,
        hingePose: "book",
      }),
    );
    await vi.waitFor(() =>
      expect(computer.channel("/vendor/serve-sim/helper/DUO-1/panel/3/stream.avcc")).toBeDefined(),
    );
    const inner = computer.channel("/vendor/serve-sim/helper/DUO-1/panel/3/stream.avcc")!;
    inner.emit({ _tag: "opened", status: 200, contentType: "application/octet-stream" });
    inner.emit({ _tag: "data", data: base64(await seedEnvelope(118, 168)) });

    await expect.element(page.getByText("Connecting to the screen…")).not.toBeInTheDocument();
    await expect.element(page.getByTestId("device-duo-inner")).toBeVisible();
    await expect.element(page.getByTestId("device-duo-cover")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Book" }))
      .toHaveAttribute("aria-pressed", "true");

    // A tap on the inner screen reaches the device; one on the cover behind it does not.
    const layer = page.getByTestId("device-touch-layer");
    const box = (testId: string) =>
      document.querySelector(`[data-testid=${testId}]`)!.getBoundingClientRect();
    const layerBox = layer.element().getBoundingClientRect();
    const at = (rect: DOMRect) => ({
      x: rect.left + rect.width / 2 - layerBox.left,
      y: rect.top + rect.height / 2 - layerBox.top,
    });
    await layer.click({ position: at(box("device-duo-cover")) });
    await layer.click({ position: at(box("device-duo-inner")) });
    await vi.waitFor(() =>
      expect(helperSends(computer.device.channel.send).filter((sent) => sent.tag === 0x03)).toEqual(
        [
          { tag: 0x03, body: expect.objectContaining({ type: "begin" }) },
          { tag: 0x03, body: expect.objectContaining({ type: "end" }) },
        ],
      ),
    );

    // A drag from the inner screen onto the cover ends at the edge it left: nothing moves on the cover.
    const touchesBefore = helperSends(computer.device.channel.send).filter(
      (sent) => sent.tag === 0x03,
    ).length;
    await userEvent.dragAndDrop(layer, layer, {
      sourcePosition: at(box("device-duo-inner")),
      targetPosition: at(box("device-duo-cover")),
    });
    await vi.waitFor(() => {
      const touches = helperSends(computer.device.channel.send)
        .filter((sent) => sent.tag === 0x03)
        .slice(touchesBefore);
      expect(touches[0]?.body.type).toBe("begin");
      expect(touches.at(-1)?.body.type).toBe("end");
      expect(touches.filter((sent) => sent.body.type === "end")).toHaveLength(1);
      // The end lands on the inner screen's own framebuffer, not clamped onto the cover's side.
      const end = touches.at(-1)!.body as { x: number; y: number };
      expect(end.x).toBeGreaterThan(0);
      expect(end.y).toBeLessThan(1);
    });

    // A stance goes out as a hinge command on the same socket.
    await page.getByRole("button", { name: "Closed" }).click();
    await vi.waitFor(() =>
      expect(helperSends(computer.device.channel.send).at(-1)).toEqual({
        tag: 0x10,
        body: { requestId: 1, command: { control: "pose", value: "closed" } },
      }),
    );
    input.emit(helperMessage(0x90, { requestId: 1, ok: true }));

    // The cover takes over; this helper has no fixed cover feed, so the ordinary stream is back.
    input.emit(
      helperMessage(0x82, {
        width: 1398,
        height: 2034,
        orientation: "portrait",
        screenId: 1,
        supportsHingeAngle: true,
        hingeAngle: 0,
        hingePose: "closed",
      }),
    );
    await vi.waitFor(() =>
      expect(computer.channel("/vendor/serve-sim/helper/DUO-1/panel/1/stream.avcc")).toBeDefined(),
    );
    computer
      .channel("/vendor/serve-sim/helper/DUO-1/panel/1/stream.avcc")!
      .emit({ _tag: "opened", status: 404, contentType: "application/json" });
    await vi.waitFor(() =>
      expect(computer.channel("/vendor/serve-sim/helper/DUO-1/stream.avcc")).toBeDefined(),
    );
    await expect
      .element(page.getByRole("toolbar", { name: "iPhone Duo stance" }))
      .not.toBeInTheDocument();
    expect(document.querySelector("[data-testid=device-frame]")?.getAttribute("data-frame")).toBe(
      "plain",
    );
    // Input stayed on the one socket the helper admitted.
    expect(
      computer.channels.filter((channel) => channel.input.path === "/vendor/serve-sim/helper/ws"),
    ).toHaveLength(1);
  });

  it("selects the booted serial when an Android AVD boots, hides Shake on Android, and reopens setup from the picker", async () => {
    const AVD = {
      id: "Pixel_9_API_35",
      platform: "android",
      name: "Pixel 9",
      version: "Android 16",
      booted: false,
      physical: false,
    } as const;
    const computer = fakeComputer(deviceState({ devices: [AVD] }));
    computer.device.open.mockImplementationOnce(async () => session(PIXEL.id, "android", "user"));
    await render(<Host visible />);

    // Picker gear icon reopens setup and Done returns to the picker.
    await page.getByRole("button", { name: "Device settings" }).click();
    await expect.element(page.getByRole("heading", { name: "Set up devices" })).toBeVisible();
    await page.getByRole("button", { name: "Done" }).click();
    await expect.element(page.getByTestId("device-picker")).toBeVisible();

    // Booting an AVD whose open returns its booted emulator serial selects that serial.
    await page.getByRole("button", { name: "Start Pixel 9" }).click();
    computer.push(
      deviceState({
        devices: [PIXEL],
        sessions: [session(PIXEL.id, "android", "user")],
        revision: 2,
      }),
    );
    await expect.element(page.getByRole("toolbar", { name: "Device controls" })).toBeVisible();
    expect(readThreadDeviceViews(THREAD_KEY).selected).toBe(PIXEL.id);

    // Android Tools hides the iOS-only Shake button.
    await page.getByRole("button", { name: "Tools" }).click();
    await expect.element(page.getByRole("button", { name: "Close tools" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Shake" })).not.toBeInTheDocument();
  });

  it("powers off a device from its chip menu and shows Threadlines-booted ownership after the last session closes", async () => {
    const runningIphone = { ...IPHONE, booted: true };
    const computer = fakeComputer(
      deviceState({
        devices: [runningIphone, PIXEL],
        sessions: [session(runningIphone.id, "ios", "user")],
        bootedByThreadlinesIds: [runningIphone.id],
      }),
    );
    selectThreadDevice(THREAD_KEY, runningIphone.id);
    await render(<Host visible />);

    await page.getByRole("button", { name: `${runningIphone.name} menu` }).click();
    await page.getByRole("menuitem", { name: "Power off" }).click();
    await vi.waitFor(() =>
      expect(computer.device.close).toHaveBeenCalledWith({
        threadId: THREAD_ID,
        deviceId: runningIphone.id,
        shutdown: true,
      }),
    );

    // When a Threadlines-booted device has no active sessions (e.g. after Close device),
    // the picker still labels it as started by Threadlines from bootedByThreadlinesIds.
    computer.push(
      deviceState({
        devices: [runningIphone, PIXEL],
        sessions: [],
        bootedByThreadlinesIds: [runningIphone.id],
        revision: 2,
      }),
    );
    await expect.element(page.getByTestId("device-picker")).toBeVisible();
    await expect.element(page.getByText("Running, started by Threadlines")).toBeVisible();
  });

  it("reveals agent boot immediately, allows backing out to picker, transitions Android AVD to serial, and shows agent activity", async () => {
    const AVD = {
      id: "Pixel_9_API_35",
      platform: "android",
      name: "Pixel 9",
      version: "Android 16",
      booted: false,
      physical: false,
    } as const;
    const computer = fakeComputer(deviceState({ devices: [AVD, IPHONE] }));
    const reveals: AgentDeviceReveal[] = [];
    const stop = onAgentDeviceReveal((next) => reveals.push(next));
    try {
      await render(<Host visible />);
      await expect.element(page.getByTestId("device-picker")).toBeVisible();

      // Agent starts booting a cold Android AVD.
      computer.push(
        deviceState({
          devices: [AVD, IPHONE],
          bootingDevices: [{ ...AVD, threadId: THREAD_ID, openedBy: "agent" }],
          revision: 2,
        }),
      );
      await vi.waitFor(() => expect(reveals).toHaveLength(1));
      expect(reveals[0]).toMatchObject({ deviceId: AVD.id, kind: "booting", platform: "android" });
      expect(consumePendingAgentDeviceReveal(THREAD_KEY)?.deviceId).toBe(AVD.id);

      // Selecting the booting AVD shows loading view + activity strip + back button (without polluting chip order).
      selectThreadDevice(THREAD_KEY, AVD.id, { recordOrder: false });
      expect(readThreadDeviceViews(THREAD_KEY).order).toEqual([]);
      await expect.element(page.getByText("Starting… This can take a minute.")).toBeVisible();
      await expect
        .element(page.getByTestId("device-agent-activity-line"))
        .toHaveTextContent("Agent starting Pixel 9");

      // Backing out returns to the picker showing "Starting…" and clicking the activity line jumps back to loading.
      await page.getByRole("button", { name: "All devices" }).click();
      await expect.element(page.getByTestId("device-picker")).toBeVisible();
      await expect
        .element(page.getByTestId(`device-row-${AVD.id}`))
        .toMatchTextContent("Starting…");
      await expect
        .element(page.getByTestId("device-agent-activity-line"))
        .toMatchTextContent("show");
      await page.getByTestId("device-agent-activity-line").click();
      await expect.element(page.getByText("Starting… This can take a minute.")).toBeVisible();

      // When boot completes and Android swaps AVD id to emulator serial, selection hands off seamlessly
      // without firing a second reveal.
      computer.push(
        deviceState({
          devices: [PIXEL, IPHONE],
          bootingDevices: [],
          sessions: [session(PIXEL.id, "android", "agent")],
          revision: 3,
        }),
      );
      await vi.waitFor(() => expect(readThreadDeviceViews(THREAD_KEY).selected).toBe(PIXEL.id));
      expect(reveals).toHaveLength(1);

      // Running agent activity appears in the activity line and emits an activity reveal.
      computer.push(
        deviceState({
          devices: [PIXEL, IPHONE],
          sessions: [session(PIXEL.id, "android", "agent")],
          agentActivity: [
            {
              threadId: THREAD_ID,
              deviceId: PIXEL.id,
              label: "tapping",
              phase: "running",
              updatedAt: "2026-11-20T00:00:05.000Z",
              sequence: 1,
            },
          ],
          revision: 4,
        }),
      );
      await expect
        .element(page.getByTestId("device-agent-activity-line"))
        .toHaveTextContent("Agent tapping");
      expect(reveals.at(-1)).toMatchObject({ deviceId: PIXEL.id, kind: "activity" });

      // Activity-only pending reveals expire when the activity window clears, even while session stays open.
      computer.push(
        deviceState({
          devices: [PIXEL, IPHONE],
          sessions: [session(PIXEL.id, "android", "agent")],
          agentActivity: [],
          revision: 5,
        }),
      );
      await expect.element(page.getByTestId("device-agent-activity-line")).not.toBeInTheDocument();
      expect(consumePendingAgentDeviceReveal(THREAD_KEY)).toBeNull();
    } finally {
      stop();
    }
  });

  it("seeds pending reveals on initial snapshot for active agent boots and running activity, not idle sessions", async () => {
    const otherThread = ThreadId.make("thread-away");
    const otherKey = `${ENVIRONMENT_ID}:${otherThread}`;
    fakeComputer(
      deviceState({
        devices: [{ ...IPHONE, booted: true }, PIXEL],
        sessions: [
          session(IPHONE.id, "ios", "agent"),
          { ...session(PIXEL.id, "android", "user"), threadId: otherThread },
        ],
        agentActivity: [
          {
            threadId: otherThread,
            deviceId: PIXEL.id,
            label: "taking screenshot",
            phase: "running",
            updatedAt: "2026-11-20T00:00:01.000Z",
            sequence: 1,
          },
        ],
      }),
    );
    await render(<Host visible />);
    await expect.element(page.getByText("Open in this thread")).toBeVisible();

    // Idle pre-existing agent session does not seed a reveal, while running activity on another thread does.
    expect(consumePendingAgentDeviceReveal(THREAD_KEY)).toBeNull();
    expect(consumePendingAgentDeviceReveal(otherKey)).toMatchObject({
      deviceId: PIXEL.id,
      kind: "activity",
    });
  });

  it("isolates concurrent Android boot handoffs and keeps pending session reveals across short activity on another device", async () => {
    const avdA = {
      id: "Pixel_9_AVD",
      platform: "android" as const,
      name: "Pixel 9",
      version: "Android 16",
      booted: false,
      physical: false,
    };
    const emuA = { ...avdA, id: "emulator-5556", booted: true };
    const emuB = { ...PIXEL, id: "emulator-5554", booted: true };
    const awayThread = ThreadId.make("thread-away-multi");
    const awayKey = `${ENVIRONMENT_ID}:${awayThread}`;
    const computer = fakeComputer(
      deviceState({
        devices: [avdA, emuB, { ...IPHONE, booted: true }],
        sessions: [{ ...session(emuB.id, "android", "user"), threadId: awayThread }],
        revision: 1,
      }),
    );
    await render(<Host visible />);
    await expect.element(page.getByTestId("device-row-Pixel_9_AVD")).toBeVisible();

    // Thread starts booting AVD A, then while A is still booting, already-running emulator B opens.
    computer.push(
      deviceState({
        devices: [avdA, emuB, { ...IPHONE, booted: true }],
        bootingDevices: [{ ...avdA, threadId: THREAD_ID, openedBy: "agent" }],
        sessions: [{ ...session(emuB.id, "android", "user"), threadId: awayThread }],
        revision: 2,
      }),
    );
    selectThreadDevice(THREAD_KEY, avdA.id, { recordOrder: false });
    computer.push(
      deviceState({
        devices: [avdA, emuB, { ...IPHONE, booted: true }],
        bootingDevices: [{ ...avdA, threadId: THREAD_ID, openedBy: "agent" }],
        sessions: [
          { ...session(emuB.id, "android", "user"), threadId: awayThread },
          session(emuB.id, "android", "agent"),
        ],
        revision: 3,
      }),
    );
    // B did NOT hijack A's loading selection because A is still booting.
    expect(readThreadDeviceViews(THREAD_KEY).selected).toBe(avdA.id);

    // When A actually finishes booting (removed atomically alongside emuA), selection hands off to emuA.
    computer.push(
      deviceState({
        devices: [emuA, emuB, { ...IPHONE, booted: true }],
        bootingDevices: [],
        sessions: [
          { ...session(emuB.id, "android", "user"), threadId: awayThread },
          session(emuB.id, "android", "agent"),
          session(emuA.id, "android", "agent"),
        ],
        revision: 4,
      }),
    );
    expect(readThreadDeviceViews(THREAD_KEY).selected).toBe(emuA.id);

    // On an away thread: agent opens IPHONE, then takes a short screenshot on emuB which later expires.
    computer.push(
      deviceState({
        devices: [emuA, emuB, { ...IPHONE, booted: true }],
        sessions: [
          { ...session(emuB.id, "android", "user"), threadId: awayThread },
          { ...session(IPHONE.id, "ios", "agent"), threadId: awayThread },
        ],
        revision: 5,
      }),
    );
    computer.push(
      deviceState({
        devices: [emuA, emuB, { ...IPHONE, booted: true }],
        sessions: [
          { ...session(emuB.id, "android", "user"), threadId: awayThread },
          { ...session(IPHONE.id, "ios", "agent"), threadId: awayThread },
        ],
        agentActivity: [
          {
            threadId: awayThread,
            deviceId: emuB.id,
            label: "taking screenshot",
            phase: "running",
            updatedAt: "2026-11-20T00:00:05.000Z",
            sequence: 1,
          },
        ],
        revision: 6,
      }),
    );
    // Short activity on emuB expires; IPHONE's pending session reveal must remain intact.
    computer.push(
      deviceState({
        devices: [emuA, emuB, { ...IPHONE, booted: true }],
        sessions: [
          { ...session(emuB.id, "android", "user"), threadId: awayThread },
          { ...session(IPHONE.id, "ios", "agent"), threadId: awayThread },
        ],
        agentActivity: [],
        revision: 7,
      }),
    );
    expect(consumePendingAgentDeviceReveal(awayKey)).toMatchObject({
      deviceId: IPHONE.id,
      kind: "session",
    });
  });

  it("shows interactive cursors, focuses on click, translates wheel scroll to touch, and forwards Cmd+A on Android", async () => {
    const isConfigSupported = vi
      .spyOn(VideoDecoder, "isConfigSupported")
      .mockResolvedValue({ supported: false });
    try {
      selectThreadDevice(THREAD_KEY, PIXEL.id);
      const computer = fakeComputer(
        deviceState({
          devices: [PIXEL],
          sessions: [session(PIXEL.id, "android", "user")],
        }),
      );
      await render(<Host visible />);

      // Trigger stills fallback with a minimal SPS packet so the Android stream enters "streaming".
      await vi.waitFor(() => expect(computer.channel("/vendor/serve-emu/ws")).toBeDefined());
      const firstWs = computer.channel("/vendor/serve-emu/ws")!;
      firstWs.emit({ _tag: "opened" });
      const spsPacket = new Uint8Array(24);
      const view = new DataView(spsPacket.buffer);
      view.setUint32(0, 0x53454d55);
      view.setUint8(4, 1);
      view.setUint8(5, 1);
      view.setBigUint64(8, 100n);
      spsPacket.set([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f], 16);
      firstWs.emit({ _tag: "message", binary: true, final: true, data: base64(spsPacket) });

      // Answer the stills screenshot with a real PNG and open the input-only socket.
      await vi.waitFor(() =>
        expect(computer.channel("/vendor/serve-emu/api/screenshot")).toBeDefined(),
      );
      const canvas = document.createElement("canvas");
      canvas.width = 100;
      canvas.height = 200;
      const pngBlob = await new Promise<Blob>((resolve) =>
        canvas.toBlob((value) => resolve(value!), "image/png"),
      );
      const pngBytes = new Uint8Array(await pngBlob.arrayBuffer());
      const shot = computer.channel("/vendor/serve-emu/api/screenshot")!;
      shot.emit({ _tag: "opened", status: 200, contentType: "image/png" });
      shot.emit({ _tag: "data", data: base64(pngBytes) });
      shot.emit({ _tag: "end" });

      await vi.waitFor(() => {
        const ws = computer.channel("/vendor/serve-emu/ws");
        expect(ws).toBeDefined();
        expect(ws).not.toBe(firstWs);
      });
      const inputWs = computer.channel("/vendor/serve-emu/ws")!;
      inputWs.emit({ _tag: "opened" });
      await expect.element(page.getByText("Connecting to the screen…")).not.toBeInTheDocument();

      const screen = page.getByTestId("device-screen");
      const layer = page.getByTestId("device-touch-layer");
      await expect.element(layer).toHaveClass(/cursor-pointer/);

      // Clicking focuses the device screen and sends a touch begin/end pair.
      await layer.click({ position: { x: 40, y: 80 } });
      await expect.element(screen).toHaveAttribute("data-focused", "");

      // Continuous wheel ticks keep one drag alive past 120ms until 120ms after the last tick.
      const sentBeforeWheel = computer.device.channel.send.mock.calls.length;
      const layerEl = layer.element();
      const rect = layerEl.getBoundingClientRect();
      const sendWheelTick = (deltaY: number) =>
        layerEl.dispatchEvent(
          new WheelEvent("wheel", {
            bubbles: true,
            cancelable: true,
            deltaY,
            clientX: rect.left + rect.width / 2,
            clientY: rect.top + rect.height / 2,
          }),
        );
      sendWheelTick(40);
      await new Promise((resolve) => setTimeout(resolve, 80));
      sendWheelTick(40);
      await new Promise((resolve) => setTimeout(resolve, 70));
      // 150ms after the first tick (70ms after the second): no premature `up` has been sent.
      const midScroll = androidSends(computer.device.channel.send, sentBeforeWheel);
      expect(midScroll.filter((msg) => msg.action === "up")).toEqual([]);
      expect(midScroll[0]).toMatchObject({ type: "touch", action: "down" });
      expect(midScroll.filter((msg) => msg.action === "move")).toHaveLength(2);
      await vi.waitFor(() => {
        const wheelSends = androidSends(computer.device.channel.send, sentBeforeWheel);
        expect(wheelSends.at(-1)).toMatchObject({ type: "touch", action: "up" });
        expect(wheelSends.filter((msg) => msg.action === "up")).toHaveLength(1);
        expect(wheelSends[1]!.y as number).toBeLessThan(wheelSends[0]!.y as number);
      });

      // Cmd+A forwards Android Ctrl+A (select all) to the focused device instead of selecting app text.
      const sentBeforeChord = computer.device.channel.send.mock.calls.length;
      const cmdA = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "a",
        code: "KeyA",
        metaKey: true,
      });
      screen.element().dispatchEvent(cmdA);
      expect(cmdA.defaultPrevented).toBe(true);
      await vi.waitFor(() => {
        expect(androidSends(computer.device.channel.send, sentBeforeChord)).toEqual([
          { type: "key", keycode: 29, metaState: 0x1000 },
        ]);
      });

      // Unrelated Ctrl shortcuts (e.g. Ctrl+1) are not swallowed by the Android screen.
      const sentBeforeCtrl1 = computer.device.channel.send.mock.calls.length;
      const ctrl1 = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "1",
        code: "Digit1",
        ctrlKey: true,
      });
      screen.element().dispatchEvent(ctrl1);
      expect(ctrl1.defaultPrevented).toBe(false);
      expect(androidSends(computer.device.channel.send, sentBeforeCtrl1)).toEqual([]);

      // With accessibility frames on, hovering an EditText switches the cursor to text.
      await page.getByRole("button", { name: "Show accessibility frames" }).click();
      await vi.waitFor(() =>
        expect(computer.channel("/vendor/serve-emu/api/accessibility")).toBeDefined(),
      );
      const ax = computer.channel("/vendor/serve-emu/api/accessibility")!;
      const axPayload = JSON.stringify({
        nodes: [
          { id: 0, bounds: { left: 0, top: 0, right: 100, bottom: 200 } },
          {
            id: 1,
            text: "Email",
            className: "android.widget.EditText",
            clickable: true,
            bounds: { left: 10, top: 40, right: 90, bottom: 80 },
          },
        ],
      });
      ax.emit({ _tag: "opened", status: 200, contentType: "application/json" });
      ax.emit({ _tag: "data", data: base64(new TextEncoder().encode(axPayload)) });
      ax.emit({ _tag: "end" });

      await vi.waitFor(() =>
        expect(document.querySelectorAll("[data-testid=device-ax-overlay] > div")).toHaveLength(1),
      );
      layerEl.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 1,
          clientX: rect.left + rect.width * 0.5,
          clientY: rect.top + rect.height * 0.3,
        }),
      );
      await expect.element(layer).toHaveClass(/cursor-text/);
    } finally {
      isConfigSupported.mockRestore();
    }
  });

  describe("sending the device to the chat", () => {
    beforeEach(() => {
      writePrimaryEnvironmentDescriptor({
        environmentId: ENVIRONMENT_ID,
        label: "This computer",
        capabilities: { devices: true, deviceLogs: true },
      } as never);
    });

    it("attaches a screenshot from the camera and keeps Save screenshot in the menu", async () => {
      const computer = twoOpenDevices();
      await render(<Host visible />);
      await streamIphone(computer);

      const camera = page.getByRole("button", { name: "Attach screenshot to chat" });
      await expect.element(camera).toBeEnabled();
      await camera.click();
      await answerScreenshot(computer);
      await vi.waitFor(() => {
        const attachments = composerDraft()?.attachments ?? [];
        expect(attachments).toHaveLength(1);
        expect(attachments[0]).toMatchObject({ type: "image", mimeType: "image/png" });
        expect(attachments[0]!.name).toMatch(/^iphone-17-pro-\d{6}\.png$/);
      });
      await expect.element(page.getByTestId("device-screenshot-confirmed")).toBeVisible();

      await page.getByRole("button", { name: "More", exact: true }).click();
      await expect.element(page.getByRole("menuitem", { name: "Save screenshot" })).toBeVisible();
      await expect
        .element(page.getByRole("menuitem", { name: "Attach screen hierarchy" }))
        .toBeVisible();
    });

    it("marks up a frozen frame, keeps it open when the chat declines, and attaches it with the note", async () => {
      const computer = twoOpenDevices();
      await render(<Host visible />);
      await streamIphone(computer);

      await page.getByRole("button", { name: "Mark up screenshot" }).click();
      await answerScreenshot(computer);
      await answerAxTree(computer);
      const markup = page.getByTestId("device-markup");
      await expect.element(markup).toBeVisible();

      const drawingArea = page.getByTestId("device-markup-canvas");
      await expect.element(drawingArea).toBeVisible();
      await userEvent.dragAndDrop(drawingArea, drawingArea, {
        sourcePosition: { x: 10, y: 10 },
        targetPosition: { x: 40, y: 30 },
      });
      await vi.waitFor(() =>
        expect(document.querySelectorAll("[data-testid=device-markup-canvas] path")).toHaveLength(
          1,
        ),
      );
      await page.getByRole("textbox", { name: "Note for the agent" }).fill("Button is clipped");

      // A model without images declines; the strokes and note stay for another try.
      publishComposerImageSupport(THREAD_KEY, false);
      await markup.getByRole("button", { name: "Attach to chat" }).click();
      await expect.element(markup.getByRole("button", { name: "Attach to chat" })).toBeEnabled();
      expect(composerDraft()?.drawingContexts ?? []).toEqual([]);
      await expect.element(markup).toBeVisible();
      await expect
        .element(page.getByRole("textbox", { name: "Note for the agent" }))
        .toHaveValue("Button is clipped");

      publishComposerImageSupport(THREAD_KEY, true);
      await markup.getByRole("button", { name: "Attach to chat" }).click();
      await expect.element(page.getByTestId("device-markup")).not.toBeInTheDocument();
      await vi.waitFor(() => {
        const drawings = composerDraft()?.drawingContexts ?? [];
        expect(drawings).toHaveLength(1);
        expect(drawings[0]).toMatchObject({
          note: "Button is clipped",
          url: "device://ios/SIM-1",
        });
        expect(drawings[0]!.imageDataUrl).toMatch(/^data:image\/png;base64,/);
      });
    });

    it("locks an inspected element in a card and attaches it with a note", async () => {
      const computer = twoOpenDevices();
      await render(<Host visible />);
      await streamIphone(computer);

      await page.getByRole("button", { name: "Show accessibility frames" }).click();
      await answerAxTree(computer);
      await vi.waitFor(() =>
        expect(document.querySelectorAll("[data-testid=device-ax-overlay] > div")).toHaveLength(1),
      );
      await page.getByRole("button", { name: "Inspect: taps show labels" }).click();
      const layer = page.getByTestId("device-touch-layer");
      const box = layer.element().getBoundingClientRect();
      await layer.click({ position: { x: box.width * 0.5, y: box.height * 0.3 } });

      const card = page.getByRole("dialog", { name: "Inspected element" });
      await expect.element(card.getByText("Checkout", { exact: true })).toBeVisible();
      await expect.element(card.getByText("checkout-button")).toBeVisible();
      await card.getByRole("textbox", { name: "Note about this element" }).fill("Wrong color");
      await card.getByRole("button", { name: "Attach to chat" }).click();
      await expect.element(card.getByRole("button", { name: "Attached" })).toBeVisible();
      expect(composerDraft()?.pickedElementContexts).toEqual([
        expect.objectContaining({
          name: "Checkout",
          role: "Button",
          note: "Wrong color",
          url: "device://ios/SIM-1",
          testId: "checkout-button",
        }),
      ]);

      // Escape lets go of the element.
      await card.getByRole("textbox", { name: "Note about this element" }).click();
      await userEvent.keyboard("{Escape}");
      await expect.element(page.getByTestId("device-ax-inspect")).not.toBeInTheDocument();
    });

    it("attaches the screen hierarchy from the menu as a text file", async () => {
      const computer = twoOpenDevices();
      await render(<Host visible />);
      await streamIphone(computer);

      await page.getByRole("button", { name: "More", exact: true }).click();
      await page.getByRole("menuitem", { name: "Attach screen hierarchy" }).click();
      await answerAxTree(computer);
      await vi.waitFor(() => {
        const attachments = composerDraft()?.attachments ?? [];
        expect(attachments).toHaveLength(1);
        expect(attachments[0]).toMatchObject({ type: "file", mimeType: "text/plain" });
        expect(attachments[0]!.name).toMatch(/^iphone-17-pro-ui-tree-\d{6}\.txt$/);
      });
      const text = await (composerDraft()!.attachments[0] as { file: File }).file.text();
      expect(text).toContain("Checkout");
      await expect.element(page.getByTestId("device-menu-confirmed")).toBeVisible();
    });

    it("opens the logs drawer, filters it, and attaches the lines", async () => {
      const computer = twoOpenDevices();
      await render(<Host visible />);

      await page.getByRole("button", { name: "Device logs" }).click();
      const logs = page.getByTestId("device-logs");
      await expect.element(logs.getByText("Payment sheet failed to present")).toBeVisible();
      expect(computer.device.logs).toHaveBeenLastCalledWith({
        deviceId: IPHONE.id,
        foregroundOnly: true,
      });

      await logs.getByRole("button", { name: "Errors" }).click();
      await vi.waitFor(() =>
        expect(computer.device.logs).toHaveBeenLastCalledWith({
          deviceId: IPHONE.id,
          level: "error",
          foregroundOnly: true,
        }),
      );
      await expect.element(logs.getByText("Loaded cart")).not.toBeInTheDocument();

      await logs.getByRole("button", { name: "Attach all" }).click();
      await vi.waitFor(() => {
        const attachments = composerDraft()?.attachments ?? [];
        expect(attachments).toHaveLength(1);
        expect(attachments[0]!.name).toMatch(/^iphone-17-pro-logs-\d{6}\.txt$/);
      });
      const text = await (composerDraft()!.attachments[0] as { file: File }).file.text();
      expect(text).toContain("Payment sheet failed to present");
      expect(text).not.toContain("Loaded cart");

      // Logs and Tools share the side of the screen.
      await page.getByRole("button", { name: "Tools" }).click();
      await expect.element(page.getByTestId("device-logs")).not.toBeInTheDocument();
      await expect.element(page.getByTestId("device-tools")).toBeVisible();
    });

    it("says quietly when the computer cannot read logs", async () => {
      writePrimaryEnvironmentDescriptor({
        environmentId: ENVIRONMENT_ID,
        label: "This computer",
        capabilities: { devices: true },
      } as never);
      const computer = twoOpenDevices();
      await render(<Host visible />);

      await page.getByRole("button", { name: "Device logs" }).click();
      await expect
        .element(page.getByText("Reading device logs needs a newer Threadlines on this computer."))
        .toBeVisible();
      expect(computer.device.logs).not.toHaveBeenCalled();
    });

    it("pins a before capture, compares it with the screen now, and attaches the pair", async () => {
      const computer = twoOpenDevices();
      await render(<Host visible />);
      await streamIphone(computer);

      await page.getByRole("button", { name: "More", exact: true }).click();
      await page.getByRole("menuitem", { name: "Pin before capture" }).click();
      await answerScreenshot(computer);
      await expect.element(page.getByTestId("browser-visual-diff-bar")).toBeVisible();

      await page.getByTestId("browser-visual-diff-compare").click();
      await answerScreenshot(computer);
      await expect.element(page.getByTestId("browser-visual-diff-overlay")).toBeVisible();
      await page.getByTestId("browser-visual-diff-overlay-attach").click();
      await vi.waitFor(() => {
        const attachments = composerDraft()?.attachments ?? [];
        expect(attachments.map((entry) => entry.name)).toEqual([
          expect.stringMatching(/^before-iphone-17-pro-\d{6}\.png$/),
          expect.stringMatching(/^after-iphone-17-pro-\d{6}\.png$/),
        ]);
      });
      await expect.element(page.getByTestId("browser-visual-diff-overlay")).not.toBeInTheDocument();
      // The Before stays pinned for the next change.
      await expect.element(page.getByTestId("browser-visual-diff-bar")).toBeVisible();
    });

    it("sends the screen, an inspected element, the hierarchy, and logs from the floating window", async () => {
      const computer = twoOpenDevices();
      await render(<Host visible onOpenInPanel={() => {}} />);
      await page.getByRole("button", { name: "Float over the chat" }).click();
      const float = page.getByTestId("device-float");
      await expect.element(float).toBeVisible();
      await streamIphone(computer);

      await float.getByRole("button", { name: "Attach screenshot to chat" }).click();
      await answerScreenshot(computer);
      await vi.waitFor(() => expect(composerDraft()?.attachments ?? []).toHaveLength(1));
      await expect
        .element(float.getByRole("button", { name: "Screenshot attached" }))
        .toBeVisible();

      await float.getByRole("button", { name: "More device actions" }).click();
      await page.getByRole("menuitem", { name: "Attach screen hierarchy" }).click();
      await answerAxTree(computer);
      await vi.waitFor(() =>
        expect((composerDraft()?.attachments ?? []).map((entry) => entry.name)).toContainEqual(
          expect.stringMatching(/-ui-tree-\d{6}\.txt$/),
        ),
      );

      await float.getByRole("button", { name: "More device actions" }).click();
      await page.getByRole("menuitem", { name: "Attach recent logs" }).click();
      await vi.waitFor(() =>
        expect((composerDraft()?.attachments ?? []).map((entry) => entry.name)).toContainEqual(
          expect.stringMatching(/-logs-\d{6}\.txt$/),
        ),
      );
      expect(computer.device.logs).toHaveBeenCalledWith({
        deviceId: IPHONE.id,
        foregroundOnly: true,
      });

      // Inspect turns the frames on in the float; a tap opens the card there.
      await float.getByRole("button", { name: "Inspect elements" }).click();
      await answerAxTree(computer);
      await vi.waitFor(() =>
        expect(
          document.querySelectorAll(
            "[data-testid=device-float] [data-testid=device-ax-overlay] > div",
          ),
        ).toHaveLength(1),
      );
      const layer = float.getByTestId("device-touch-layer");
      const box = layer.element().getBoundingClientRect();
      await layer.click({ position: { x: box.width * 0.5, y: box.height * 0.3 } });
      await float
        .getByRole("dialog", { name: "Inspected element" })
        .getByRole("button", { name: "Attach to chat" })
        .click();
      expect(composerDraft()?.pickedElementContexts).toHaveLength(1);
      await float.getByRole("button", { name: "Stop inspecting" }).click();

      // Markup opens inside the float itself.
      await float.getByRole("button", { name: "Mark up screenshot" }).click();
      await answerScreenshot(computer);
      await answerAxTree(computer);
      await expect.element(float.getByTestId("device-markup")).toBeVisible();
      await float.getByRole("button", { name: "Cancel" }).click();
      await expect.element(float.getByTestId("device-markup")).not.toBeInTheDocument();

      await float.getByRole("button", { name: "More device actions" }).click();
      await expect.element(page.getByRole("menuitem", { name: "Save screenshot" })).toBeVisible();
      await expect
        .element(page.getByRole("menuitem", { name: "Pin before capture" }))
        .toBeVisible();
      await page.getByRole("menuitem", { name: "View logs" }).click();
      await expect.element(float.getByTestId("device-logs")).toBeVisible();
      await float.getByRole("button", { name: "Close logs" }).click();
      await expect.element(float.getByTestId("device-logs")).not.toBeInTheDocument();
    });

    it("clears stale log lines and disables Attach all when a filter change fails", async () => {
      const computer = twoOpenDevices();
      await render(<Host visible />);

      await page.getByRole("button", { name: "Device logs" }).click();
      const logs = page.getByTestId("device-logs");
      await expect.element(logs.getByText("Payment sheet failed to present")).toBeVisible();
      await expect.element(logs.getByRole("button", { name: "Attach all" })).toBeEnabled();

      // Next filter read fails: stale entries must disappear and Attach all must disable.
      computer.device.logs.mockRejectedValueOnce(new Error("logcat disconnected"));
      await logs.getByRole("button", { name: "Errors" }).click();
      await expect.element(logs.getByRole("alert")).toHaveTextContent("logcat disconnected");
      await expect
        .element(logs.getByText("Payment sheet failed to present"))
        .not.toBeInTheDocument();
      await expect.element(logs.getByRole("button", { name: "Attach all" })).toBeDisabled();
    });

    it("attaches the exact reviewed After capture from the floating window without re-capturing", async () => {
      const computer = twoOpenDevices();
      await render(<Host visible onOpenInPanel={() => {}} />);
      await page.getByRole("button", { name: "Float over the chat" }).click();
      const float = page.getByTestId("device-float");
      await expect.element(float).toBeVisible();
      await streamIphone(computer);

      // Pin Before capture (shot #1)
      await float.getByRole("button", { name: "More device actions" }).click();
      await page.getByRole("menuitem", { name: "Pin before capture" }).click();
      await answerScreenshot(computer);
      const screenshotCalls = () =>
        computer.channels.filter((ch) => ch.input.path.includes("/screenshot"));
      await vi.waitFor(() => {
        expect(screenshotCalls()).toHaveLength(1);
      });

      // Compare before/after (shot #2, saved in comparison state)
      await float.getByRole("button", { name: "More device actions" }).click();
      await page.getByRole("menuitem", { name: "Compare before/after" }).click();
      await answerScreenshot(computer);
      await vi.waitFor(() => {
        expect(screenshotCalls()).toHaveLength(2);
      });

      // Attach before/after pair must reuse shot #2 rather than opening a 3rd screenshot capture.
      await float.getByRole("button", { name: "More device actions" }).click();
      await page.getByRole("menuitem", { name: "Attach before/after pair" }).click();
      await vi.waitFor(() => {
        const attachments = composerDraft()?.attachments ?? [];
        expect(attachments.map((entry) => entry.name)).toEqual([
          expect.stringMatching(/^before-iphone-17-pro-\d{6}\.png$/),
          expect.stringMatching(/^after-iphone-17-pro-\d{6}\.png$/),
        ]);
      });
      expect(screenshotCalls()).toHaveLength(2);
    });
  });
});
