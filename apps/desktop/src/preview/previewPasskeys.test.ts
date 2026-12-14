import { EventEmitter } from "node:events";
import * as Electron from "electron";
import { describe, expect, it, vi } from "vite-plus/test";
import { choosePasskeyAccount, configurePreviewPasskeys } from "./previewPasskeys.ts";

vi.mock("electron", () => ({
  app: { configureWebAuthn: vi.fn() },
  webContents: { fromFrame: vi.fn() },
  BrowserWindow: { fromWebContents: () => ({ isDestroyed: () => false }) },
  dialog: { showMessageBox: vi.fn() },
}));

function chooser() {
  const frame = { detached: false, isDestroyed: () => false };
  const contents = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  vi.mocked(Electron.webContents.fromFrame).mockReturnValue(
    contents as unknown as Electron.WebContents,
  );
  const details = {
    frame,
    relyingPartyId: "example.com",
    accounts: [
      { name: "Ada", credentialId: "one" },
      { name: "Sam", credentialId: "two" },
    ],
  } as unknown as Electron.SelectWebauthnAccountDetails;
  return { frame, details, contents, result: vi.fn() };
}

describe("browser passkeys", () => {
  it("leaves Windows Hello and unsigned Mac builds alone", () => {
    for (const platform of ["win32", "darwin"] as const) {
      expect(
        configurePreviewPasskeys({ platform, appPath: "", isPackaged: platform === "win32" }),
      ).toBe(false);
    }
    expect(Electron.app.configureWebAuthn).not.toHaveBeenCalled();
  });

  it("returns the selected account", async () => {
    const { details, result } = chooser();
    vi.mocked(Electron.dialog.showMessageBox).mockResolvedValueOnce({
      response: 1,
      checkboxChecked: false,
    });
    choosePasskeyAccount(details, result);
    await vi.waitFor(() => expect(result).toHaveBeenCalledWith("two"));
  });

  it.each(["navigate", "destroy"])("closes a stale chooser on %s", async (action) => {
    const { frame, details, contents, result } = chooser();
    const show = vi.mocked(Electron.dialog.showMessageBox);
    show.mockResolvedValueOnce({ response: 0, checkboxChecked: false });
    choosePasskeyAccount(details, result);
    const options = show.mock.lastCall?.at(-1) as Electron.MessageBoxOptions;
    contents.emit("did-start-navigation", { frame, isSameDocument: true });
    contents.emit("did-start-navigation", { frame: {}, isMainFrame: false });
    expect(options.signal?.aborted).toBe(false);
    if (action === "navigate") contents.emit("did-start-navigation", { frame });
    else contents.emit("destroyed");
    expect(options.signal?.aborted).toBe(true);
    await vi.waitFor(() => expect(result).toHaveBeenCalledWith(null));
    expect(contents.listenerCount("did-start-navigation")).toBe(0);
    expect(contents.listenerCount("destroyed")).toBe(0);
    expect(result).toHaveBeenCalledOnce();
  });

  it("cancels if the sign-in frame went away while choosing", async () => {
    const { frame, details, result } = chooser();
    vi.mocked(Electron.dialog.showMessageBox).mockResolvedValueOnce({
      response: 0,
      checkboxChecked: false,
    });
    choosePasskeyAccount(details, result);
    frame.detached = true;
    await vi.waitFor(() => expect(result).toHaveBeenCalledWith(null));
    expect(result).toHaveBeenCalledTimes(1);
  });

  it("checks the initiating frame again after the chooser closes", async () => {
    const { details, result } = chooser();
    vi.mocked(Electron.dialog.showMessageBox).mockResolvedValueOnce({
      response: 0,
      checkboxChecked: false,
    });
    choosePasskeyAccount(details, result);
    details.frame = null;
    await vi.waitFor(() => expect(result).toHaveBeenCalledWith(null));
  });

  it("does not select even a single account after navigation", () => {
    const { details, result } = chooser();
    choosePasskeyAccount(
      { ...details, frame: null, accounts: details.accounts.slice(0, 1) },
      result,
    );
    expect(result).toHaveBeenCalledWith();
  });

  it("cancels once if the native chooser cannot open", async () => {
    const { details, result } = chooser();
    vi.mocked(Electron.dialog.showMessageBox).mockImplementationOnce(() => {
      throw new Error("Window closed");
    });
    choosePasskeyAccount(details, result);
    await vi.waitFor(() => expect(result).toHaveBeenCalledWith());
    expect(result).toHaveBeenCalledTimes(1);
  });
});
