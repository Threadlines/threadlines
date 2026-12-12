import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";

import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { WindowsUpdater } from "./WindowsUpdater.ts";

const { emit } = vi.hoisted(() => ({ emit: vi.fn() }));
vi.mock("electron", () => ({ autoUpdater: { emit } }));

function stagedUpdater() {
  const quit = vi.fn();
  const updater = new WindowsUpdater(null, {
    version: "1.0.0",
    name: "Threadlines test",
    isPackaged: true,
    appUpdateConfigPath: "",
    userDataPath: "",
    baseCachePath: "",
    whenReady: async () => {},
    relaunch: vi.fn(),
    onQuit: vi.fn(),
    quit,
  });
  updater.logger = null;
  const file = join(tmpdir(), `missing installer ${randomUUID()}.exe`);
  const downloadedUpdateHelper = { file, downloadedFileInfo: { isAdminRightsRequired: false } };
  Object.assign(updater, { downloadedUpdateHelper });
  return { updater, quit, file };
}

describe("Windows updates", () => {
  beforeEach(() => {
    emit.mockClear();
  });

  it("leaves no pending quit when the actual installer path has disappeared", async () => {
    const { updater, quit } = stagedUpdater();
    await expect(updater.quitAndInstall(true, true)).rejects.toMatchObject({ code: "ENOENT" });
    await setImmediate();
    expect(emit).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
  });

  it("reports a blocked installer and only quits on an explicit successful retry", async () => {
    const { updater, quit, file } = stagedUpdater();
    const denied = Object.assign(new Error("Access denied"), { code: "EACCES" });
    const spawn = vi.fn().mockRejectedValueOnce(denied).mockResolvedValueOnce(true);
    Object.assign(updater, { spawnLog: spawn });
    await expect(updater.quitAndInstall(true, true)).rejects.toBe(denied);
    await setImmediate();
    expect(spawn).toHaveBeenCalledExactlyOnceWith(file, ["--updated", "/S", "--force-run"]);
    expect(emit).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();

    await updater.quitAndInstall(true, true);
    await setImmediate();
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenCalledExactlyOnceWith("before-quit-for-update");
    expect(quit).toHaveBeenCalledOnce();
  });

  it("waits for Windows and launches once across duplicate requests", async () => {
    const { updater, quit } = stagedUpdater();
    const launch = Promise.withResolvers<boolean>();
    const spawn = vi.fn(() => launch.promise);
    Object.assign(updater, { spawnLog: spawn });
    const pending = updater.quitAndInstall(true, true);
    await updater.quitAndInstall(true, true);
    await setImmediate();
    expect(spawn).toHaveBeenCalledOnce();
    expect(emit).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
    launch.resolve(true);
    await pending;
    await setImmediate();
    expect(emit).toHaveBeenCalledExactlyOnceWith("before-quit-for-update");
    expect(quit).toHaveBeenCalledOnce();
  });
});
