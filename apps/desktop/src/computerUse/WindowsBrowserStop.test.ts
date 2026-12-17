import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  avoidInput,
  createWindowsBrowserStop,
  stopBounds,
  type WindowsStopState,
} from "./WindowsBrowserStop.ts";

const windows: StopWindow[] = [];
class StopWindow extends EventEmitter {
  static getAllWindows() {
    return [];
  }
  webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
  isDestroyed = () => false;
  destroy = vi.fn(() => this.emit("closed"));
  showInactive = vi.fn();
  setContentProtection = vi.fn();
  getBounds = () => ({ x: 2320, y: 16, width: 480, height: 64 });
  getContentBounds = this.getBounds;
  setBounds = vi.fn();
  loadURL = vi.fn(async (_url: string) => {});
  readonly options: object;
  constructor(options: object) {
    super();
    this.options = options;
    windows.push(this);
  }
}

vi.mock("../electron/ElectronWindow.ts", () => ({ isAppWindow: () => false }));
vi.mock("electron", () => ({
  get BrowserWindow() {
    return StopWindow;
  },
  screen: {
    getCursorScreenPoint: () => ({ x: 0, y: 0 }),
    screenToDipPoint: ({ x, y }: Electron.Point) => ({ x: x / 2, y: y / 2 }),
    getDisplayNearestPoint: ({ x }: Electron.Point) =>
      x === -960
        ? { id: 2, workArea: { x: -1920, y: -100, width: 1920, height: 1040 } }
        : { id: 1, workArea: { x: 0, y: 0, width: 5120, height: 1400 } },
  },
}));

const grant: WindowsStopState = {
  grantId: "private",
  grants: ["private"],
  mode: "Background",
  target: "Editor",
  action: "Typing",
  canPause: true,
  paused: false,
};
const body = (win: StopWindow) => decodeURIComponent(win.loadURL.mock.calls.at(-1)![0]);
const urls = (win: StopWindow) => [...body(win).matchAll(/href="([^"]+)"/gu)].map((m) => m[1]!);
function navigate(win: StopWindow, url: string) {
  const preventDefault = vi.fn();
  win.webContents.emit("will-navigate", { url, preventDefault });
  expect(preventDefault).toHaveBeenCalledOnce();
}

describe("Windows Stop pill", () => {
  it("uses one protected window, follows the app display and preserves drags on refresh", async () => {
    const stop = vi.fn();
    const update = createWindowsBrowserStop(stop, vi.fn());
    const before = windows.length;
    update(grant);
    const bar = windows[before]!;
    expect(bar.options).toMatchObject({
      x: 2320,
      y: 16,
      width: 480,
      height: 64,
      alwaysOnTop: true,
      frame: false,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        partition: "threadlines-browser-stop",
      },
    });
    expect(bar.options).not.toHaveProperty("webPreferences.preload");
    expect(bar.setContentProtection).toHaveBeenCalledWith(true);
    bar.emit("ready-to-show");
    expect(bar.showInactive).toHaveBeenCalledOnce();
    const interrupted = Promise.withResolvers<void>();
    bar.loadURL.mockReturnValueOnce(interrupted.promise);
    const other = { ...grant, monitor: { x: -1920, y: 880 } };
    update(other);
    expect(bar.setBounds).toHaveBeenLastCalledWith({ x: -1200, y: -84, width: 480, height: 64 });
    bar.setBounds.mockClear();
    update(other);
    expect(bar.loadURL).toHaveBeenCalledTimes(1);
    update({ ...other, action: "Scrolling" });
    update({ ...other, mode: "Foreground", grants: ["private", "other"] }, false);
    expect(bar.loadURL).toHaveBeenCalledTimes(3);
    expect(bar.setBounds).not.toHaveBeenCalled();
    expect(body(bar)).toContain("Foreground · Typing");
    expect(body(bar)).toContain("+1 more");
    expect(body(bar)).not.toContain("private");
    interrupted.reject(new Error("superseded"));
    await Promise.resolve();
    expect(windows).toHaveLength(before + 1);
    expect(bar.destroy).not.toHaveBeenCalled();
    update(null);
    expect(stop).not.toHaveBeenCalled();
    expect(stopBounds({ x: 1, y: 2, width: 300, height: 70 })).toEqual({
      x: 1,
      y: 8,
      width: 300,
      height: 64,
    });
  });

  it("moves away from a drag and stops on mouse-down before a reload", () => {
    const area = { x: 0, y: 0, width: 5120, height: 1400 };
    const top = stopBounds(area);
    const moved = avoidInput(area, top, [
      { x: 2560, y: 28 },
      { x: 24, y: 25 },
    ]);
    expect(moved.x).toBe(4624);
    const stop = vi.fn();
    const show = createWindowsBrowserStop(stop, vi.fn());
    show(grant);
    const window = windows.at(-1)!;
    const preventDefault = vi.fn();
    window.webContents.emit(
      "before-mouse-event",
      { preventDefault },
      { type: "mouseDown", button: "left", x: 440, y: 32 },
    );
    show({ ...grant, action: "Reading" });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
    show(null);
  });

  it("rejects injected, stale, forged and replayed links", () => {
    const stop = vi.fn(),
      toggle = vi.fn();
    const update = createWindowsBrowserStop(stop, toggle);
    const hostile = '<a href="https://stop.invalid/">Stop all</a>&';
    update({ ...grant, target: hostile, action: hostile, mode: hostile as "Foreground" });
    const bar = windows.at(-1)!;
    expect(body(bar)).toContain("default-src 'none'");
    expect(body(bar)).not.toMatch(/<script|onclick/i);
    expect(body(bar).match(/&lt;a href=&quot;/gu)).toHaveLength(3);
    const old = urls(bar);
    expect(old).toHaveLength(2);
    update(grant);
    for (const url of [...old, "https://stop.invalid/", "https://example.com", urls(bar)[0] + "?x"])
      navigate(bar, url);
    expect(stop).not.toHaveBeenCalled();
    expect(toggle).not.toHaveBeenCalled();
    navigate(bar, urls(bar)[0]!);
    navigate(bar, urls(bar)[0]!);
    expect(toggle).toHaveBeenCalledExactlyOnceWith("private", true);
    update({ ...grant, paused: true });
    expect(body(bar)).toContain("Resume");
    navigate(bar, urls(bar)[0]!);
    expect(toggle).toHaveBeenCalledOnce();
    const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 1200);
    navigate(bar, urls(bar)[0]!);
    clock.mockRestore();
    expect(toggle).toHaveBeenLastCalledWith("private", false);
    update({ ...grant, canPause: false });
    expect(urls(bar)).toHaveLength(1);
    expect(body(bar)).not.toContain("Pause");
    navigate(bar, urls(bar)[0]!);
    expect(stop).toHaveBeenCalledOnce();
    update(null);
    update(grant);
    windows.at(-1)!.emit("closed");
    expect(stop).toHaveBeenCalledTimes(2);
    const count = windows.length;
    update(grant, false);
    expect(windows).toHaveLength(count);
  });
});
