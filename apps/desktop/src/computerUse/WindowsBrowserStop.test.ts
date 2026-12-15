import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createWindowsBrowserStop } from "./WindowsBrowserStop.ts";

const windows: StopWindow[] = [];
class StopWindow extends EventEmitter {
  static getAllWindows() {
    return [];
  }
  webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
  isDestroyed = () => false;
  destroy = vi.fn(() => this.emit("closed"));
  showInactive = vi.fn();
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
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 800 } }),
  },
}));

describe("Windows Stop bar", () => {
  it("keeps one sandboxed bar while the highest permission changes", async () => {
    const stop = vi.fn();
    const update = createWindowsBrowserStop(stop);
    const before = windows.length;
    update("control");
    const bar = windows[before]!;
    expect(bar.options).toMatchObject({
      alwaysOnTop: true,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    expect(bar.options).not.toHaveProperty("webPreferences.preload");
    bar.emit("ready-to-show");
    expect(bar.showInactive).toHaveBeenCalledOnce();
    const interrupted = Promise.withResolvers<void>();
    bar.loadURL.mockReturnValueOnce(interrupted.promise);
    update("interaction");
    update("interaction");
    update("foreground");
    update("foreground");
    update("interaction", false);
    update("control");
    interrupted.reject(new Error("superseded"));
    await Promise.resolve();
    expect(windows).toHaveLength(before + 1);
    expect(bar.destroy).not.toHaveBeenCalled();
    const pages = bar.loadURL.mock.calls.map(([url]) => decodeURIComponent(url));
    expect(pages).toEqual(
      [
        "Computer control",
        "App interaction active",
        "Mouse and keyboard active",
        "App interaction active",
        "Computer control",
      ].map((label) => expect.stringContaining(label)),
    );
    for (const page of pages) {
      expect(page).toContain("default-src 'none'");
      expect(page).not.toMatch(/<script|onclick/i);
      expect(page).toContain('href="https://stop.invalid/"');
    }
    update(null);
    expect(bar.destroy).toHaveBeenCalledOnce();
    expect(stop).not.toHaveBeenCalled();
  });

  it("stops all grants on the Stop link or close and blocks other navigation", () => {
    const stop = vi.fn();
    const update = createWindowsBrowserStop(stop);
    update("interaction");
    const bar = windows.at(-1)!;
    const preventDefault = vi.fn();
    bar.webContents.emit("will-navigate", { url: "https://example.com", preventDefault });
    expect(stop).not.toHaveBeenCalled();
    bar.webContents.emit("will-navigate", { url: "https://stop.invalid/", preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(2);
    expect(stop).toHaveBeenCalledOnce();
    update(null);
    update("interaction");
    windows.at(-1)!.emit("closed");
    expect(stop).toHaveBeenCalledTimes(2);
    const count = windows.length;
    update("control", false);
    expect(windows).toHaveLength(count);
  });
});
