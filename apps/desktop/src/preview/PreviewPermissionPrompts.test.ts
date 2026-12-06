import { EventEmitter } from "node:events";
import type {
  DesktopPreviewPermissionPromptDismiss,
  DesktopPreviewPermissionPromptRequest,
} from "@threadlines/contracts";
import type * as Electron from "electron";
import { describe, expect, it, vi } from "vite-plus/test";

import { makePreviewPermissionPromptController } from "./PreviewPermissionPrompts.ts";

function fakeWebContents(id: number) {
  const emitter = new EventEmitter();
  let destroyed = false;
  return Object.assign(emitter, {
    id,
    isDestroyed: () => destroyed,
    destroyForTest: () => {
      destroyed = true;
      emitter.emit("destroyed");
    },
  }) as unknown as Electron.WebContents & EventEmitter & { destroyForTest: () => void };
}

function fakeWindow() {
  const winEmitter = new EventEmitter();
  const wcEmitter = new EventEmitter();
  let destroyed = false;
  const webContents = Object.assign(wcEmitter, {
    isDestroyed: () => destroyed,
  });
  return Object.assign(winEmitter, {
    webContents,
    isDestroyed: () => destroyed,
    closeForTest: () => {
      destroyed = true;
      winEmitter.emit("closed");
    },
  }) as unknown as Electron.BrowserWindow & EventEmitter & { closeForTest: () => void };
}

describe("PreviewPermissionPrompts", () => {
  it("denies non-loopback origins and non-promptable permissions without prompting", () => {
    const prompts: DesktopPreviewPermissionPromptRequest[] = [];
    const controller = makePreviewPermissionPromptController({
      scopeOf: () => "scope-a",
      resolveTargetWindow: () => fakeWindow(),
      sendPrompt: (_w, req) => prompts.push(req),
      sendDismiss: () => {},
      ensureOsAccess: async () => true,
    });
    const wc = fakeWebContents(10);

    const results: boolean[] = [];
    controller.requestPermission(wc, "media", (ok) => results.push(ok), {
      requestingUrl: "https://example.com/",
      mediaTypes: ["video"],
    });
    controller.requestPermission(wc, "media", (ok) => results.push(ok), {
      requestingUrl: "http://192.168.1.50:3000/",
      mediaTypes: ["audio"],
    });
    controller.requestPermission(wc, "midi", (ok) => results.push(ok), {
      requestingUrl: "http://localhost:3000/",
    });

    expect(results).toEqual([false, false, false]);
    expect(prompts).toHaveLength(0);
  });

  it("keeps microphone and camera prompts and allow-site grants strictly separate, and scopes allow-site per project", async () => {
    const prompts: DesktopPreviewPermissionPromptRequest[] = [];
    let seq = 0;
    const ensureOsAccess = vi.fn(async () => true);
    const scopeById = new Map<number, string>([
      [1, "scope-project-a"],
      [2, "scope-project-b"],
    ]);
    const controller = makePreviewPermissionPromptController({
      scopeOf: (contents) => scopeById.get(contents.id) ?? null,
      resolveTargetWindow: () => fakeWindow(),
      sendPrompt: (_w, req) => prompts.push(req),
      sendDismiss: () => {},
      ensureOsAccess,
      createRequestId: () => `req-${++seq}`,
    });

    const wcA = fakeWebContents(1);
    const wcB = fakeWebContents(2);
    const mic1 = vi.fn();
    const mic2 = vi.fn();
    const cam1 = vi.fn();

    // Two concurrent microphone requests coalesce into one prompt, while a
    // camera request gets its own separate prompt so approving mic never grants camera.
    controller.requestPermission(wcA, "media", mic1, {
      requestingUrl: "http://localhost:5173/call",
      mediaTypes: ["audio"],
    });
    controller.requestPermission(wcA, "media", mic2, {
      requestingUrl: "http://localhost:5173/call",
      mediaTypes: ["audio"],
    });
    controller.requestPermission(wcA, "media", cam1, {
      requestingUrl: "http://localhost:5173/call",
      mediaTypes: ["video"],
    });
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toEqual({
      requestId: "req-1",
      webContentsId: 1,
      origin: "http://localhost:5173",
      permission: "media",
      mediaTypes: ["audio"],
    });
    expect(prompts[1]).toEqual({
      requestId: "req-2",
      webContentsId: 1,
      origin: "http://localhost:5173",
      permission: "media",
      mediaTypes: ["video"],
    });

    // Allow for site on microphone grants audio only; camera stays denied and unremembered.
    controller.resolve({ requestId: "req-1", decision: "allow-site" });
    await vi.waitFor(() => {
      expect(mic1).toHaveBeenCalledWith(true);
      expect(mic2).toHaveBeenCalledWith(true);
    });
    expect(ensureOsAccess).toHaveBeenCalledWith("media", ["audio"]);
    expect(cam1).not.toHaveBeenCalled();
    expect(
      controller.checkPermission(wcA, "media", "http://localhost:5173", { mediaType: "audio" }),
    ).toBe(true);
    expect(
      controller.checkPermission(wcA, "media", "http://localhost:5173", { mediaType: "video" }),
    ).toBe(false);

    controller.resolve({ requestId: "req-2", decision: "deny" });
    expect(cam1).toHaveBeenCalledWith(false);

    // Allow for site on geolocation remembers for scope-project-a only.
    const r3 = vi.fn();
    controller.requestPermission(wcA, "geolocation", r3, {
      requestingUrl: "http://localhost:5173/map",
    });
    expect(prompts).toHaveLength(3);
    controller.resolve({ requestId: "req-3", decision: "allow-site" });
    await vi.waitFor(() => expect(r3).toHaveBeenCalledWith(true));

    expect(controller.checkPermission(wcA, "geolocation", "http://localhost:5173")).toBe(true);
    // Different project scope on the same localhost port is NOT auto-granted.
    expect(controller.checkPermission(wcB, "geolocation", "http://localhost:5173")).toBe(false);

    const r4 = vi.fn();
    controller.requestPermission(wcA, "geolocation", r4, {
      requestingUrl: "http://localhost:5173/other",
    });
    await vi.waitFor(() => expect(r4).toHaveBeenCalledWith(true));
    expect(prompts).toHaveLength(3);
  });

  it("dismisses and denies pending prompts when the guest navigates or is destroyed", () => {
    const prompts: DesktopPreviewPermissionPromptRequest[] = [];
    const dismissed: DesktopPreviewPermissionPromptDismiss[] = [];
    const controller = makePreviewPermissionPromptController({
      scopeOf: () => "scope-a",
      resolveTargetWindow: () => fakeWindow(),
      sendPrompt: (_w, req) => prompts.push(req),
      sendDismiss: (_w, d) => dismissed.push(d),
      ensureOsAccess: async () => true,
      createRequestId: () => "req-nav",
    });

    const wc = fakeWebContents(7);
    const cb = vi.fn();
    controller.requestPermission(wc, "fullscreen", cb, {
      requestingUrl: "http://localhost:3000/",
    });
    expect(prompts).toHaveLength(1);

    // Same-document navigation does not cancel.
    wc.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
    expect(cb).not.toHaveBeenCalled();

    // Full main-frame navigation dismisses and denies.
    wc.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    expect(cb).toHaveBeenCalledWith(false);
    expect(dismissed).toEqual([{ requestId: "req-nav" }]);
  });
});
