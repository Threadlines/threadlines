import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { type ActiveComputerControl, DesktopControlRuntime } from "./DesktopControlServer.ts";
import { WindowsComputerUseHelper } from "./WindowsComputerUseHelper.ts";
import { COMPUTER_CONTROL_PANIC_ACCELERATOR } from "./DesktopOverlayCoordinator.ts";
import {
  isSupportedMacosComputerUseDarwinRelease,
  MacosComputerUseHelper,
  resolveMacosHelperBinaryPath,
} from "./MacosComputerUseHelper.ts";

const desktopRootDir = path.resolve(import.meta.dirname, "..", "..");
const helperBinaryPath = resolveMacosHelperBinaryPath({ desktopRootDir });

const testCaller = {
  desktopLaunchId: "launch_test_1",
  sessionKey: "session_test_1",
  sessionGeneration: 1,
  threadId: "thread_test_1",
  participantId: "part_claude",
  agentId: "agent_claude",
};

async function postJson(
  url: string,
  route: string,
  token: string,
  body: Record<string, unknown> = {},
): Promise<{ readonly status: number; readonly json: Record<string, unknown> }> {
  const res = await fetch(`${url}${route}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    json: (await res.json()) as Record<string, unknown>,
  };
}

describe("DesktopControlRuntime loopback bridge and overlay lifecycle", () => {
  // The fixture PIDs do not belong to this test process on Windows runners.
  beforeEach(() => {
    const probe = vi
      .spyOn(
        DesktopControlRuntime.prototype as unknown as { processExited(pid: number): boolean },
        "processExited",
      )
      .mockReturnValue(false);
    return () => probe.mockRestore();
  });
  it("binds launch tickets to the caller and verified file and consumes them once", async () => {
    const runtime = new DesktopControlRuntime({ helperOptions: { platform: "win32" } });
    const caller = testCaller;
    const app = {
      launchId: "opaque",
      bundleId: "win:package:Example!Notes",
      appName: "Notes",
      publisher: "Demo",
      source: "package",
      resolvedTarget: "C:\\Private\\Notes.exe",
    };
    const bind = {
      ...app,
      launched: true,
      bound: true,
      disabled: true,
      pid: 55,
      windowId: 7,
      title: "New",
      blockId: app.bundleId,
    };
    let info = app;
    const started = Promise.withResolvers<void>(),
      finish = Promise.withResolvers<void>();
    let stall = false;
    const cancel = vi.spyOn(WindowsComputerUseHelper.prototype, "cancelLaunch").mockResolvedValue();
    const call = vi
      .spyOn(WindowsComputerUseHelper.prototype, "call")
      .mockImplementation(async (method) => {
        if (method === "launch_app" && stall) {
          started.resolve();
          await finish.promise;
        }
        return {
          ok: true,
          result:
            method === "probe"
              ? {
                  canInspect: true,
                  accessibility: "ready",
                  canLaunch: true,
                  canForeground: true,
                  launchEnabled: false,
                  protocolVersion: 4,
                }
              : method === "installed_apps"
                ? { apps: [app, { ...app, blockId: "win:exe:blocked" }] }
                : method === "launch_info"
                  ? info
                  : bind,
        };
      });
    const { url, token, windowsAppLaunch } = await runtime.start();
    const post = async (route: string, body: Record<string, unknown>) =>
      (await postJson(url, "/v1/" + route, token, body)).json;
    const sync = (on: boolean) =>
      post("settings/sync", {
        enableWindowsAppInspection: true,
        enableWindowsAppLaunch: on,
        windowsBlockedApps: ["win:exe:blocked"],
      });
    const ticket = async () => ({
      caller,
      launchId: app.launchId,
      bundleId: app.bundleId,
      bind: true,
      confirmLaunch: true,
      ...((await post("computer/launch_info", { caller, launchId: app.launchId })).result as {
        launchTicket: string;
        access: string;
      }),
    });
    const run = (input: Record<string, unknown>) => post("computer/launch_app", input);
    try {
      expect(windowsAppLaunch).toBe(true);
      await sync(false);
      expect(await post("computer/installed_apps", { caller })).toMatchObject({ ok: false });
      await sync(true);
      expect(await post("computer/installed_apps", { caller })).toMatchObject({
        result: { apps: [{ resolvedTarget: "Notes.exe" }] },
      });
      const t = await ticket();
      expect(t.access).toBe("snapshot");
      for (const patch of [
        { caller: { ...caller, threadId: "other" } },
        { launchId: "fake" },
        { launchTicket: "fake" },
        { automatic: true },
        { confirmLaunch: false, localDesktopClient: true },
      ])
        expect(await run({ ...t, ...patch })).toMatchObject({ ok: false });
      info = { ...app, resolvedTarget: "changed" };
      expect(await run(t)).toMatchObject({ ok: false });
      info = app;
      expect(await run(t)).toMatchObject({ ok: false });
      expect(call.mock.calls.filter(([m]) => m === "launch_app")).toHaveLength(0);
      const fresh = await ticket();
      const mutex = runtime.registry.foregroundMutex;
      await mutex.acquire("background", true);
      const pendingTicket = runtime["launches"].get(fresh.launchTicket)!;
      const waiting = run(fresh);
      try {
        await vi.waitFor(() => expect(pendingTicket.running).toBe(true));
        await post("grants/revoke-session", { sessionKey: "unrelated", sessionGeneration: 1 });
        expect(call.mock.calls.filter(([m]) => m === "launch_app")).toHaveLength(0);
      } finally {
        mutex.release("background");
      }
      expect(await waiting).toMatchObject({ result: { bound: true, disabled: true, windowId: 7 } });
      expect(await run(fresh)).toMatchObject({ ok: false });
      const grant = {
        caller,
        kind: "app",
        bundleId: app.bundleId,
        once: false,
        windowId: 7,
        pickerId: fresh.launchTicket,
        confirmLaunch: true,
        confirmWindow: true,
        targetLabel: "Notes",
        agentLabel: "Agent",
      };
      const registered = await post("grants/register", { ...grant, remember: "local" });
      const { grantId, threadToken } = registered.result as {
        grantId: string;
        threadToken: string;
      };
      expect(threadToken).toBeTruthy();
      expect(await post("grants/register", grant)).toMatchObject({ ok: false });
      await post("grants/revoke", { grantId, reason: "TURN_ENDED" });
      const stillOpen = await ticket();
      expect(stillOpen).not.toHaveProperty("reuseToken");
      expect(await run({ ...stillOpen, reuseToken: threadToken })).toMatchObject({ ok: false });
      vi.mocked(runtime["processExited"]).mockImplementation((pid) => pid === 55);
      bind.pid = 56;
      const reopen = await ticket();
      expect(reopen).toMatchObject({ reuseToken: threadToken });
      expect(await run({ ...reopen, reuseToken: "unrecognized" })).toMatchObject({ ok: false });
      expect(await run(reopen)).toMatchObject({ result: { bound: true } });
      expect(await run(reopen)).toMatchObject({ ok: false });
      expect(
        await post("grants/register", { ...grant, pickerId: reopen.launchTicket, threadToken }),
      ).toMatchObject({ ok: true, result: { threadToken } });
      const stale = await ticket();
      stall = true;
      const pending = run(await ticket());
      await started.promise;
      expect([...runtime["launches"].values()].find((t) => t.running)?.expires).toBe(Infinity);
      await sync(false);
      expect(cancel).toHaveBeenCalledOnce();
      finish.resolve();
      expect(await pending).toMatchObject({ ok: false });
      await sync(true);
      expect(await run(stale)).toMatchObject({ ok: false });
      expect(await ticket()).not.toHaveProperty("reuseToken");
      await post("settings/sync", {
        enableWindowsAppLaunch: true,
        enableWindowsAppInspection: true,
        enableWindowsAppInteraction: true,
        enableWindowsForegroundControl: true,
      });
      const full = await ticket();
      expect(full.access).toBe("foreground");
      runtime["windowsThreads"].get(caller.threadId)!["onEvent"]({ event: "takeover" });
      expect(
        await run({ ...full, confirmInteraction: true, confirmForeground: true }),
      ).toMatchObject({ ok: false });
      const limited = await ticket();
      expect(limited.access).toBe("interact");
      expect(await run({ ...limited, confirmInteraction: true })).toMatchObject({
        result: { bound: true },
      });
      const stopped = await ticket();
      await post("grants/revoke-session", {
        sessionKey: caller.sessionKey,
        sessionGeneration: caller.sessionGeneration,
      });
      expect(await run(stopped)).toMatchObject({ ok: false });
    } finally {
      finish.resolve();
      await runtime.close();
      vi.restoreAllMocks();
    }
  });

  it("hides only the idle thread, prunes closed processes and requires a live approval receipt", async () => {
    const pill = vi.fn();
    const runtime = new DesktopControlRuntime({
      helperOptions: { platform: "win32" },
      overlayHooks: { setWindowsStop: pill },
    });
    const dead = new Set<number>();
    vi.mocked(runtime["processExited"]).mockImplementation((pid) => dead.has(pid));
    const signed = "win:package:Demo!Notes";
    let publisher = "Demo";
    let windows = [{ windowId: 1, title: "Notes" }];
    vi.spyOn(WindowsComputerUseHelper.prototype, "call").mockImplementation(
      async (method, params) => ({
        ok: true,
        result:
          method === "probe"
            ? { canInspect: true, accessibility: "ready", protocolVersion: 4 }
            : {
                appName: "Notes",
                blockId: (params as { bundleId: string }).bundleId,
                publisher,
                windows,
              },
      }),
    );
    const { url, token } = await runtime.start();
    const post = async (route: string, body: Record<string, unknown>) =>
      (await postJson(url, "/v1/" + route, token, body)).json;
    async function register(
      pid: number,
      threadToken?: string,
      caller = testCaller,
      bundleId = signed,
    ) {
      const offer = await post("computer/app_windows", {
        caller,
        pid,
        bundleId,
        operation: "snapshot",
        access: "snapshot",
        threadToken,
      });
      const { pickerId } = offer.result as { pickerId: string };
      const res = await post("grants/register", {
        caller,
        pickerId,
        bundleId,
        kind: "app",
        windowId: 1,
        confirmWindow: true,
        once: false,
        ...(threadToken ? { threadToken } : { remember: "local" }),
      });
      return res.result as { grantId: string; threadToken: string } | undefined;
    }
    try {
      await post("settings/sync", { enableWindowsAppInspection: true });
      const first = (await register(42))!;
      const other = (await register(19, undefined, { ...testCaller, threadId: "other" }))!;
      const hide = vi.spyOn(runtime["windowsThreads"].get(testCaller.threadId)!, "hideOverlay");
      const border = runtime.registry.getGrant(first.grantId)!;
      runtime.overlay.beginWindowsAction(border, "Reading controls");
      runtime.overlay.beginWindowsAction(
        runtime.registry.getGrant(other.grantId)!,
        "Reading controls",
      );
      expect(hide).toHaveBeenCalledTimes(1);
      runtime.overlay.beginWindowsAction(border, "Reading controls");
      await post("overlay/thread-idle", { threadId: testCaller.threadId });
      expect(hide).toHaveBeenCalledTimes(2);
      expect(pill).toHaveBeenLastCalledWith(
        expect.objectContaining({ grants: [other.grantId] }),
        false,
      );
      await post("grants/revoke", { grantId: first.grantId, reason: "TURN_ENDED" });
      const next = (await register(42, first.threadToken))!;
      expect(next.grantId).not.toBe(first.grantId);
      await post("overlay/thread-idle", {
        threadId: testCaller.threadId,
        endedWindows: [first.grantId],
      });
      expect(pill).toHaveBeenLastCalledWith(
        expect.objectContaining({ grantId: next.grantId }),
        false,
      );
      expect(await register(43, first.threadToken)).toBeUndefined();
      dead.add(42);
      expect(
        await post("grants/renew", { grantId: next.grantId, caller: testCaller }),
      ).toMatchObject({ ok: false, error: { code: "TARGET_EXITED" } });
      windows.push({ windowId: 2, title: "More" });
      expect(await register(43, first.threadToken)).toBeUndefined();
      windows = windows.slice(0, 1);
      publisher = "Different";
      expect(await register(43, first.threadToken)).toBeUndefined();
      publisher = "Demo";
      const reopened = (await register(43, first.threadToken))!;
      dead.add(43);
      expect(await register(44, first.threadToken)).toMatchObject({
        exitedGrantIds: expect.arrayContaining([reopened.grantId]),
      });
      expect(runtime.registry.listActiveGrants()).toHaveLength(2);
      await runtime.overlay.stopAll("USER_STOPPED_PILL");
      expect(pill).toHaveBeenLastCalledWith(null, false);
      expect(await register(44, first.threadToken)).toBeUndefined();
      const idleReceipt = async () => {
        const grant = (await register(44))!;
        await post("grants/revoke", { grantId: grant.grantId, reason: "TURN_ENDED" });
        return grant.threadToken;
      };
      const blocked = await idleReceipt();
      await post("settings/sync", {
        enableWindowsAppInspection: true,
        windowsBlockedApps: [signed],
      });
      await post("settings/sync", { enableWindowsAppInspection: true, windowsBlockedApps: [] });
      expect(await register(44, blocked)).toBeUndefined();
      const beforeTakeover = await idleReceipt();
      runtime["windowsThreads"].get(testCaller.threadId)!["onEvent"]({ event: "takeover" });
      expect(await register(44, beforeTakeover)).toBeUndefined();
      const beforePanic = await idleReceipt();
      await runtime.overlay.stopAll("PANIC_SHORTCUT");
      expect(await register(44, beforePanic)).toBeUndefined();
      publisher = "";
      const unsigned = "win:session:demo";
      const unverified = (await register(51, undefined, testCaller, unsigned))!;
      await post("grants/revoke", { grantId: unverified.grantId, reason: "TURN_ENDED" });
      expect(await register(51, unverified.threadToken, testCaller, unsigned)).toBeTruthy();
      dead.add(51);
      expect(await register(52, unverified.threadToken, testCaller, unsigned)).toBeUndefined();
      await post("grants/revoke-session", {
        sessionKey: testCaller.sessionKey,
        sessionGeneration: 1,
      });
      expect(runtime["approvals"].size).toBe(0);
    } finally {
      await runtime.close();
      vi.restoreAllMocks();
    }
  });

  it("binds unified consent to one window and cancels foreground input without losing read access", async () => {
    const stopMode = vi.fn();
    const runtime = new DesktopControlRuntime({
      helperOptions: { platform: "win32" },
      overlayHooks: { setWindowsStop: stopMode },
    });
    const app = { pid: 55, bundleId: "win:package:Example!Notes" },
      caller = testCaller;
    const started = Promise.withResolvers<void>(),
      late = Promise.withResolvers<{ ok: true; result: string }>();
    const cancel = vi
      .spyOn(WindowsComputerUseHelper.prototype, "cancelForeground")
      .mockResolvedValue();
    const call = vi
      .spyOn(WindowsComputerUseHelper.prototype, "call")
      .mockImplementation(async (method) => {
        if (method === "foreground_press") {
          started.resolve();
          return late.promise;
        }
        return {
          ok: true,
          result:
            method === "probe"
              ? {
                  canInspect: true,
                  accessibility: "ready",
                  canForeground: true,
                  protocolVersion: 4,
                }
              : {
                  ...app,
                  appName: "Notes",
                  blockId: app.bundleId,
                  publisher: "Demo",
                  windows: [{ windowId: 7, title: "Live" }],
                },
        };
      });
    const { url, token } = await runtime.start();
    const post = async (route: string, body: Record<string, unknown>) =>
      (await postJson(url, "/v1/" + route, token, body)).json;
    const sync = (enabled: boolean) =>
      post("settings/sync", {
        enableWindowsAppInspection: true,
        enableWindowsAppInteraction: true,
        enableWindowsForegroundControl: enabled,
      });
    try {
      await sync(true);
      const offer = await post("computer/app_windows", {
        ...app,
        caller,
        operation: "snapshot",
        access: "foreground",
      });
      const consent = {
        caller,
        kind: "app",
        ...app,
        pickerId: (offer.result as { pickerId: string }).pickerId,
        windowId: 7,
        once: false,
        confirmWindow: true,
        confirmForeground: true,
        confirmInteraction: true,
      };
      for (const field of ["confirmWindow", "confirmForeground", "confirmInteraction"])
        expect(await post("grants/register", { ...consent, [field]: false })).toMatchObject({
          ok: false,
        });
      const { grantId } = (await post("grants/register", consent)).result as { grantId: string };
      const params = { ...app, windowId: 7 };
      expect(stopMode).toHaveBeenLastCalledWith(
        expect.objectContaining({ mode: "Background" }),
        true,
      );
      const read = { caller, grantId, params };
      expect(await post("grants/pause", { grantId, paused: true })).toMatchObject({ ok: true });
      expect(await post("grants/pause", { grantId, paused: false })).toMatchObject({ ok: false });
      expect(
        await post("grants/pause", { grantId, paused: false, localDesktopClient: true }),
      ).toMatchObject({ ok: true });
      const worker = runtime["windowsThreads"].get(caller.threadId)!;
      const hide = vi.spyOn(worker, "hideOverlay");
      const grant = runtime.registry.getGrant(grantId)!;
      const before = runtime.overlay.beginWindowsAction(grant, "Reading controls");
      runtime.overlay.finishWindowsAction(before);
      const after = runtime.overlay.beginWindowsAction(grant, "Taking screenshot");
      expect(hide).not.toHaveBeenCalled();
      worker["onEvent"]({ event: "monitor", overlayId: after, x: -960, y: 540 });
      worker["onEvent"]({ event: "monitor", overlayId: before, x: 500, y: 500 });
      expect(stopMode).toHaveBeenLastCalledWith(
        expect.objectContaining({
          action: "Taking screenshot",
          monitor: { x: -960, y: 540 },
        }),
        false,
      );
      runtime.overlay.finishWindowsAction(after);
      await new Promise((resolve) => setTimeout(resolve, 720));
      expect(hide).not.toHaveBeenCalled();
      worker["onEvent"]({ event: "takeover" });
      expect(hide).toHaveBeenCalled();
      expect(runtime["foregroundTakenOver"]).toBe(true);
      expect(stopMode).toHaveBeenLastCalledWith(
        expect.objectContaining({ paused: true, canPause: true }),
        false,
      );
      await post("settings/sync", {
        enableWindowsAppInspection: true,
        enableWindowsAppInteraction: true,
        enableWindowsForegroundControl: true,
        computerAppApprovalMode: "always",
      });
      const afterTakeover = await post("computer/app_windows", {
        ...app,
        caller,
        operation: "snapshot",
        access: "foreground",
      });
      expect(afterTakeover.result).toMatchObject({ requiresConfirmation: true });
      expect(
        await post("grants/register", {
          ...consent,
          pickerId: (afterTakeover.result as { pickerId: string }).pickerId,
          automatic: true,
        }),
      ).toMatchObject({ ok: false, error: { code: "INVALID_APPROVAL_DECISION" } });
      expect(runtime["foregroundTakenOver"]).toBe(true);
      runtime.pauseFromWindowsPill(grantId, false);
      expect(runtime["foregroundTakenOver"]).toBe(false);
      expect((await post("grants/renew", { grantId, caller })).result).toMatchObject({
        paused: false,
      });
      for (const route of ["snapshot", "screenshot"])
        expect(await post("computer/" + route, read)).toMatchObject({ ok: true });
      expect(
        await post("computer/snapshot", { ...read, params: { ...params, windowId: 9 } }),
      ).toMatchObject({ ok: false });
      const menu = { ...params, action: "menu", menuPath: ["View", "Refresh"] };
      expect(await post("computer/action", { ...read, action: "app", params: menu })).toMatchObject(
        { ok: true },
      );
      expect(call).toHaveBeenLastCalledWith("menu", expect.objectContaining(menu));
      expect(
        await post("computer/action", {
          ...read,
          action: "app",
          params: { ...menu, mode: "foreground" },
        }),
      ).toMatchObject({ ok: false });
      const press = {
        caller,
        grantId,
        action: "press",
        params: { ...params, mode: "foreground", snapshotId: "s", ref: "e2", key: "Enter" },
      };
      const point = { x: 23, y: 48 };
      for (const [action, coordinates] of [
        ["click", { frameId: "frame", point }],
        ["scroll", { snapshotId: "snap", point, deltaY: 120 }],
        ["drag", { frameId: "frame", from: point, to: { x: 60, y: 48 } }],
      ] as const) {
        const pointer = { ...params, ...coordinates };
        expect(await post("computer/action", { ...read, action, params: pointer })).toMatchObject({
          ok: false,
          error: { code: "UNSUPPORTED_ACTION" },
        });
        expect(
          await post("computer/action", {
            ...read,
            action,
            params: { ...pointer, mode: "foreground" },
          }),
        ).toMatchObject({ ok: true });
        expect(call).toHaveBeenLastCalledWith(
          "foreground_" + action,
          expect.objectContaining(pointer),
        );
      }
      const ocrTarget = { ...params, ref: "t1", snapshotId: "ocr-snapshot" };
      for (const action of ["click", "scroll"]) {
        const input = {
          ...read,
          action,
          params: { ...ocrTarget, ...(action === "scroll" ? { deltaY: 120 } : {}) },
        };
        expect(await post("computer/action", input)).toMatchObject({
          ok: false,
          error: { code: "NEEDS_FOREGROUND" },
        });
        expect(
          await post("computer/action", {
            ...input,
            params: { ...input.params, mode: "foreground" },
          }),
        ).toMatchObject({ ok: true });
        expect(call).toHaveBeenLastCalledWith(
          "foreground_" + action,
          expect.objectContaining(ocrTarget),
        );
      }
      expect(
        await post("computer/action", { ...press, params: { ...press.params, ref: "t1" } }),
      ).toMatchObject({ ok: false, error: { code: "UNSUPPORTED_ACTION" } });
      const reading = Promise.withResolvers<void>();
      const recognized = Promise.withResolvers<{
        ok: true;
        result: { ocrItems: { text: string }[] };
      }>();
      call.mockImplementationOnce(async () => {
        reading.resolve();
        return recognized.promise;
      });
      const ocrRead = post("computer/snapshot", { ...read, params: { ...params, ocr: true } });
      await reading.promise;
      expect(call).toHaveBeenLastCalledWith("snapshot", expect.objectContaining({ ocr: true }));
      runtime.pauseFromWindowsPill(grantId, true);
      runtime.pauseFromWindowsPill(grantId, false);
      recognized.resolve({ ok: true, result: { ocrItems: [{ text: "PRIVATE OCR" }] } });
      const discarded = await ocrRead;
      expect(discarded).toMatchObject({ ok: false, error: { code: "GRANT_REVOKED" } });
      expect(JSON.stringify([discarded, stopMode.mock.calls])).not.toContain("PRIVATE OCR");
      const pending = post("computer/action", press);
      await started.promise;
      expect(runtime.overlay.beginWindowsAction(grant, "Reading controls")).toBe("");
      expect(stopMode).toHaveBeenLastCalledWith(
        expect.objectContaining({ mode: "Foreground", action: "Pressing a key" }),
        true,
      );
      await sync(false);
      expect(stopMode).toHaveBeenLastCalledWith(
        expect.objectContaining({ mode: "Background" }),
        false,
      );
      expect(cancel).toHaveBeenCalledOnce();
      late.resolve({ ok: true, result: "late" });
      expect(await pending).toMatchObject({ ok: false, error: { code: "OUTCOME_UNKNOWN" } });
      await sync(true);
      expect(await post("computer/action", press)).toMatchObject({ ok: false });
      expect(await post("computer/snapshot", read)).toMatchObject({ ok: true });
    } finally {
      late.resolve({ ok: true, result: "late" });
      await runtime.close();
      vi.restoreAllMocks();
    }
  });
  it("requires fresh foreground consent, suppresses focus and cancels on disable", async () => {
    const focus = vi.fn();
    const stopMode = vi.fn();
    const runtime = new DesktopControlRuntime({
      helperOptions: { platform: "win32" },
      overlayHooks: { onFocusThread: focus, setWindowsStop: stopMode },
    });
    const app = { pid: 55, bundleId: "win:exe:sample", windowId: 7 },
      caller = testCaller;
    const started = Promise.withResolvers<void>(),
      late = Promise.withResolvers<{ ok: true; result: string }>();
    const cancel = vi
      .spyOn(WindowsComputerUseHelper.prototype, "cancelForeground")
      .mockResolvedValue();
    const call = vi
      .spyOn(WindowsComputerUseHelper.prototype, "call")
      .mockImplementation(async (method) => {
        if (method === "foreground_press") {
          started.resolve();
          return late.promise;
        }
        return {
          ok: true,
          result:
            method === "probe"
              ? {
                  canInspect: true,
                  accessibility: "ready",
                  canForeground: true,
                  protocolVersion: 4,
                }
              : {
                  ...app,
                  appName: "Demo",
                  publisher: "Demo",
                  blockId: app.bundleId,
                  title: "Live",
                },
        };
      });
    const { url, token, windowsForegroundControl } = await runtime.start();
    const post = async (route: string, body: Record<string, unknown>) =>
      (await postJson(url, "/v1/" + route, token, body)).json;
    const sync = (enabled: boolean) =>
      post("settings/sync", {
        enableWindowsAppInspection: true,
        enableWindowsAppInteraction: true,
        enableWindowsForegroundControl: enabled,
      });
    const offer = async (operation = "foreground") => {
      const picker = await post("computer/window_info", {
        ...app,
        caller,
        operation,
      });
      return {
        ...app,
        kind: "app",
        caller,
        pickerId: (picker.result as { pickerId: string }).pickerId,
        once: true,
        confirmForeground: true,
      };
    };
    try {
      expect(windowsForegroundControl).toBe(true);
      await sync(true);
      expect(
        await post("grants/register", {
          ...(await offer("interact")),
          once: false,
          confirmForeground: false,
        }),
      ).toMatchObject({ ok: true });
      expect(stopMode).toHaveBeenLastCalledWith(
        expect.objectContaining({ mode: "Background" }),
        true,
      );
      const p = await offer(),
        second = await offer();
      for (const patch of [{ once: false }, { confirmForeground: false }]) {
        expect(await post("grants/register", { ...p, ...patch })).toMatchObject({ ok: false });
      }
      const { grantId } = (await post("grants/register", p)).result as { grantId: string };
      expect(stopMode).toHaveBeenLastCalledWith(
        expect.objectContaining({ mode: "Foreground" }),
        true,
      );
      const params = { ...app, snapshotId: "s", ref: "e1", mode: "foreground", key: "Enter" };
      const request = { caller, grantId, params, action: "press" };
      expect(
        await post("computer/action", {
          ...request,
          action: "click",
          params: { ...params, mode: "background" },
        }),
      ).toMatchObject({ ok: false });
      const pending = post("computer/action", request);
      await started.promise;
      runtime.overlay.handlePillEvent({ event: "pill_focus_thread", threadId: caller.threadId });
      expect(focus).not.toHaveBeenCalled();
      expect(await post("grants/register", second)).toMatchObject({ ok: false });
      await sync(false);
      expect(cancel).toHaveBeenCalledOnce();
      expect(stopMode).toHaveBeenLastCalledWith(
        expect.objectContaining({ mode: "Background" }),
        false,
      );
      expect(await pending).toMatchObject({
        ok: false,
        error: { code: "OUTCOME_UNKNOWN", inspectBeforeRetry: true },
      });
      late.resolve({ ok: true, result: "late" });
      await sync(true);
      expect(await post("computer/action", request)).toMatchObject({ ok: false });
      expect(call.mock.calls.filter(([m]) => m === "foreground_press")).toHaveLength(1);
      await vi.waitFor(() => expect(runtime.registry.foregroundMutex.currentHolder()).toBeNull());
      runtime.overlay.handlePillEvent({ event: "pill_focus_thread", threadId: caller.threadId });
      expect(focus).toHaveBeenCalledOnce();
    } finally {
      late.resolve({ ok: true, result: "late" });
      await runtime.close();
      vi.restoreAllMocks();
    }
  });
  it("pins Windows writes to a live title and aborts only the writing thread", async () => {
    const stopMode = vi.fn();
    const runtime = new DesktopControlRuntime({
      helperOptions: { platform: "win32" },
      overlayHooks: { setWindowsStop: stopMode },
    });
    const app = { pid: 55, bundleId: "win:exe:sample", windowId: 7 };
    const call = vi
      .spyOn(WindowsComputerUseHelper.prototype, "call")
      .mockImplementation(async (method) => ({
        ok: true,
        result:
          method === "probe"
            ? { canInspect: true, protocolVersion: 3, accessibility: "ready" }
            : {
                ...app,
                appName: "Demo",
                blockId: app.bundleId,
                title: "Live",
                publisher: "Demo",
                windows: [{ windowId: 7, title: "Live" }],
              },
      }));
    const abort = vi.spyOn(WindowsComputerUseHelper.prototype, "abortInFlight").mockResolvedValue();
    const { url, token, windowsAppInteraction } = await runtime.start();
    const post = async (route: string, body: Record<string, unknown>) =>
      (await postJson(url, "/v1/" + route, token, body)).json;
    const sync = (enabled: boolean) =>
      post("settings/sync", {
        enableWindowsAppInspection: true,
        enableWindowsAppInteraction: enabled,
      });
    const caller = testCaller;
    const prepare = async (operation: string, identity = caller) => {
      const picker = await post(
        operation === "interact" ? "computer/window_info" : "computer/app_windows",
        { ...app, caller: identity, title: "Forged", operation },
      );
      expect(picker).toMatchObject({
        ok: true,
        result: { windows: [{ windowId: 7, title: "Live" }] },
      });
      return {
        caller: identity,
        ...app,
        kind: "app",
        pickerId: (picker.result as { pickerId: string }).pickerId,
        once: false,
      };
    };
    const register = async (p: Record<string, unknown>) =>
      ((await post("grants/register", p)).result as { grantId: string }).grantId;
    try {
      expect(windowsAppInteraction).toBe(true);
      await sync(true);
      const params = { ...app, ref: "e1", snapshotId: "s1" };
      const snapshot = await register(await prepare("snapshot"));
      expect(stopMode).toHaveBeenLastCalledWith(
        expect.objectContaining({ mode: "Background" }),
        true,
      );
      const action = { caller, action: "click", params, grantId: snapshot };
      expect(await post("computer/action", action)).toMatchObject({ ok: false });
      const offer = await prepare("interact");
      expect(await post("grants/register", { ...offer, windowId: 9 })).toMatchObject({ ok: false });
      const once = await register({ ...offer, once: true });
      expect(await post("computer/action", { ...action, grantId: once })).toMatchObject({
        ok: true,
      });
      expect(await post("computer/action", { ...action, grantId: once })).toMatchObject({
        ok: false,
      });
      const grantId = await register(await prepare("interact"));
      expect(stopMode).toHaveBeenLastCalledWith(
        expect.objectContaining({ mode: "Background" }),
        true,
      );
      const other = { ...caller, threadId: "reader" };
      await register(await prepare("screenshot", other));
      await runtime.overlay.hideOverlayForIdleThread(caller.threadId);
      expect(stopMode).toHaveBeenLastCalledWith(
        expect.objectContaining({ mode: "Background" }),
        false,
      );
      const body = { ...action, grantId };
      for (const patch of [
        { params: { ...params, windowId: 8 } },
        { caller: { ...caller, threadId: "other" } },
        { grantId: "fake" },
        { params: { ...params, submit: true } },
        ...["press", "drag", "app", "submit"].map((action) => ({ action })),
      ])
        expect(await post("computer/action", { ...body, ...patch })).toMatchObject({ ok: false });
      for (const op of ["snapshot", "screenshot"])
        expect(await post("computer/" + op, body)).toMatchObject({ ok: false });
      const pending = await prepare("interact");
      await sync(false);
      expect(stopMode).toHaveBeenLastCalledWith(
        expect.objectContaining({ mode: "Background" }),
        false,
      );
      expect(await post("grants/register", pending)).toMatchObject({ ok: false });
      expect(await post("computer/snapshot", action)).toMatchObject({ ok: true });
      await sync(true);
      expect(await post("computer/action", body)).toMatchObject({ ok: false });
      const worker = call.mock.instances.at(-1);
      await prepare("interact", { ...caller, threadId: "other" });
      expect(call.mock.instances.at(-1)).not.toBe(worker);
      for (const route of ["pause", "revoke"]) {
        const id = await register(await prepare("interact"));
        const started = Promise.withResolvers<void>(),
          late = Promise.withResolvers<{ ok: true; result: string }>();
        call.mockImplementationOnce(() => {
          started.resolve();
          return late.promise;
        });
        const running = post("computer/action", { ...body, grantId: id });
        await started.promise;
        await post("grants/" + route, { grantId: id, paused: true });
        late.resolve({ ok: true, result: "late" });
        expect(await running).toMatchObject({
          ok: false,
          error: { code: "OUTCOME_UNKNOWN", retryable: false, inspectBeforeRetry: true },
        });
        expect(abort.mock.instances.at(-1)).toBe(worker);
      }
    } finally {
      call.mockRestore();
      abort.mockRestore();
      await runtime.close();
    }
  });
  it("pins Windows reads to the chosen app, caller, window and operation and discards late replies", async () => {
    const runtime = new DesktopControlRuntime({ helperOptions: { platform: "win32" } });
    const call = vi
      .spyOn(WindowsComputerUseHelper.prototype, "call")
      .mockImplementation(async (method) => ({
        ok: true,
        result:
          method === "probe"
            ? { canInspect: true, accessibility: "ready" }
            : { appName: "Notes", publisher: "", windows: [{ windowId: 7, title: "Draft" }] },
      }));
    const { url, token } = await runtime.start();
    const caller = testCaller;
    const post = async (route: string, body: Record<string, unknown>) =>
      (await postJson(url, "/v1/" + route, token, body)).json;
    try {
      await post("settings/sync", {
        enableWindowsAppInspection: true,
        enableComputerUse: true,
        enableChromeControl: false,
      });
      const bundleId = "win:exe:test";
      const app = { bundleId, pid: 55 };
      expect(await post("computer/action", { caller, action: "click" })).toMatchObject({
        ok: false,
        error: { code: "UNSUPPORTED_ACTION" },
      });
      const picker = await post("computer/app_windows", { caller, ...app, operation: "snapshot" });
      const registration = {
        caller,
        kind: "app",
        bundleId,
        pickerId: (picker.result as { pickerId: string }).pickerId,
        windowId: 7,
        once: false,
      };
      expect(await post("grants/register", { ...registration, windowId: 8 })).toMatchObject({
        ok: false,
      });
      await post("computer/cancel_picker", { caller, pickerId: registration.pickerId });
      expect(await post("grants/register", registration)).toMatchObject({ ok: false });
      const next = await post("computer/app_windows", { caller, ...app, operation: "snapshot" });
      registration.pickerId = (next.result as { pickerId: string }).pickerId;
      const grantId = ((await post("grants/register", registration)).result as { grantId: string })
        .grantId;
      const params = { ...app, windowId: 7 };
      const body = { caller, grantId, params };
      for (const patch of [
        { caller: { ...caller, threadId: "wrong" } },
        { caller: { ...caller, sessionGeneration: 2 } },
        { params: { ...params, pid: 1 } },
        { params: { ...params, windowId: 8 } },
        { params: { ...params, bundleId: "wrong" } },
      ]) {
        expect(await post("computer/snapshot", { ...body, ...patch })).toMatchObject({ ok: false });
      }
      expect(await post("computer/screenshot", body)).toMatchObject({ ok: false });
      expect(await post("computer/snapshot", body)).toMatchObject({ ok: true });
      const other = { ...caller, threadId: "another-thread", sessionKey: "another-key" };
      const offered = await post("computer/app_windows", {
        caller: other,
        ...app,
        operation: "snapshot",
      });
      const second = await post("grants/register", {
        ...registration,
        caller: other,
        pickerId: (offered.result as { pickerId: string }).pickerId,
      });
      const secondGrant = (second.result as { grantId: string }).grantId;
      const otherWorker = call.mock.instances.at(-1);
      const pending = Promise.withResolvers<{ ok: true; result: string }>();
      const started = Promise.withResolvers<void>();
      call.mockImplementationOnce(() => {
        started.resolve();
        return pending.promise;
      });
      const late = post("computer/snapshot", { ...body, params: { ...params, ocr: true } });
      await started.promise;
      expect(call.mock.instances.at(-1)).not.toBe(otherWorker);
      await post("grants/pause", { grantId, paused: true });
      pending.resolve({ ok: true, result: "secret" });
      expect(await late).toMatchObject({ ok: false, error: { code: "GRANT_REVOKED" } });
      expect(runtime.registry.listActiveGrants().map((g) => g.grantId)).toEqual([secondGrant]);
      expect(
        await post("computer/snapshot", { caller: other, grantId: secondGrant, params }),
      ).toMatchObject({ ok: true });
      await post("settings/sync", { enableWindowsAppInspection: false });
      expect(runtime.registry.listActiveGrants()).toHaveLength(0);
    } finally {
      call.mockRestore();
      await runtime.close();
    }
  });
  it("keeps Stop visible across threads and restores it when an idle tab is used again", async () => {
    const visible = vi.fn();
    const runtime = new DesktopControlRuntime({
      initialFlags: { enableComputerUse: false, enableChromeControl: true },
      overlayHooks: { setWindowsStop: visible },
      helperOptions: { platform: "win32" },
    });
    const tab = (threadId: string) => {
      const result = runtime.registry.registerGrant({
        kind: "chrome_tab",
        caller: { ...testCaller, threadId },
        agentLabel: "Agent",
        targetLabel: "Orders",
        chromeTargetId: threadId,
        approvedOrigin: "https://example.com",
      });
      if (!result.ok) throw new Error(result.error.message);
      return result.grant;
    };
    await runtime.start();
    try {
      const first = tab("one");
      const second = tab("two");
      await runtime.overlay.showGrantOnPill(first);
      await runtime.overlay.showGrantOnPill(second);
      expect(visible).toHaveBeenLastCalledWith(
        expect.objectContaining({
          grantId: second.grantId,
          grants: [first.grantId, second.grantId],
          canPause: true,
        }),
        true,
      );
      runtime.pauseFromWindowsPill(first.grantId, true);
      expect(first.status).toBe("active");
      runtime.pauseFromWindowsPill(second.grantId, true);
      await runtime.overlay.hideOverlayForIdleThread("two");
      await runtime.overlay.hideOverlayForIdleThread("one");
      expect(visible).toHaveBeenLastCalledWith(
        expect.objectContaining({
          grantId: second.grantId,
          mode: "Browser tab",
          paused: true,
        }),
        false,
      );
      runtime.pauseFromWindowsPill(second.grantId, false);
      expect(second.status).toBe("active");
      runtime.registry.revokeGrant(second.grantId, "USER_STOP");
      expect(visible).toHaveBeenLastCalledWith(null, false);
      expect(runtime.registry.listActiveGrants()).toEqual([first]);
      runtime.registry.setPaused(first.grantId, true);
      await runtime.overlay.refreshGrantOnPill(first, "Paused for sign-in");
      runtime.registry.setPaused(first.grantId, false);
      expect(visible).toHaveBeenLastCalledWith(null, false);
      await runtime.overlay.showGrantOnPill(first);
      expect(visible).toHaveBeenLastCalledWith(
        expect.objectContaining({ mode: "Browser tab" }),
        true,
      );
      await runtime.overlay.stopAll("USER_STOPPED_PILL");
      expect(visible).toHaveBeenLastCalledWith(null, false);
      expect(runtime.registry.listActiveGrants()).toEqual([]);
      await runtime.overlay.showGrantOnPill(first);
      expect(visible).toHaveBeenLastCalledWith(null, false);
    } finally {
      await runtime.close();
    }
  });

  it("limits the private update route to authenticated, current desktop commands", async () => {
    const runtime = new DesktopControlRuntime();
    const { url, token } = await runtime.start();
    const command = { action: "check" };
    const input = { command, validUntil: Date.now() + 4000 };
    try {
      const route = "/v1/updates";
      expect((await postJson(url, route, "wrong", input)).status).toBe(401);
      expect((await postJson(url, route, token, input)).json.result).toBeNull();
      const handler = vi.fn(async () => ({
        currentVersion: "1",
        channel: "latest" as const,
        stage: "checking" as const,
        offerId: null,
        version: null,
        percent: null,
        error: null,
        downloadedAt: null,
      }));
      runtime.updateHandler = handler;
      for (const body of [
        { ...input, validUntil: 0 },
        { ...input, command: { ...command, channel: "nightly" } },
        { ...input, command: { action: "restart", url: "https://example.test" } },
        { ...input, command: { action: "access" } },
      ])
        expect((await postJson(url, route, token, body)).status).toBe(400);
      expect(handler).not.toHaveBeenCalled();
      expect((await postJson(url, route, token, input)).status).toBe(200);
      expect(handler).toHaveBeenCalledWith(command);
    } finally {
      await runtime.close();
    }
  });

  it("manages expiring desktop sleep-inhibition leases, rejects late engages after exit, and isolates backend launches", async () => {
    let nextBlockerId = 100;
    const activeBlockers = new Set<number>();
    const preventAppSuspension = vi.fn(async () => {
      const id = nextBlockerId++;
      activeBlockers.add(id);
      return id;
    });
    const stop = vi.fn(async (id: number) => {
      activeBlockers.delete(id);
    });

    const runtime = new DesktopControlRuntime({
      powerSaveBlockerHooks: {
        preventAppSuspension,
        stop,
      },
      sleepInhibitionLeaseMs: 120,
    });
    const { url, token } = await runtime.start();
    const route = "/v1/power/sleep-inhibition";

    try {
      // Auth and payload validation.
      expect((await postJson(url, route, "wrong", { active: true })).status).toBe(401);
      expect((await postJson(url, route, token, {})).status).toBe(400);

      // Start launch-1, engage, and renew without allocating a second blocker.
      await runtime.onBackendStarting("launch-1");
      const first = await postJson(url, route, token, {
        active: true,
        desktopLaunchId: "launch-1",
      });
      expect(first.status).toBe(200);
      expect(first.json).toEqual({
        ok: true,
        result: { supported: true, active: true, leaseMs: 120 },
      });
      expect(preventAppSuspension).toHaveBeenCalledTimes(1);
      expect(activeBlockers.size).toBe(1);

      const renew = await postJson(url, route, token, {
        active: true,
        desktopLaunchId: "launch-1",
      });
      expect(renew.status).toBe(200);
      expect(preventAppSuspension).toHaveBeenCalledTimes(1);
      expect(activeBlockers.size).toBe(1);

      // Backend exit releases the blocker and blocks late buffered engages until next launch.
      await runtime.onBackendExited();
      expect(stop).toHaveBeenCalledWith(100);
      expect(activeBlockers.size).toBe(0);

      const lateEngage = await postJson(url, route, token, {
        active: true,
        desktopLaunchId: "launch-1",
      });
      expect(lateEngage.status).toBe(200);
      expect(lateEngage.json).toEqual({
        ok: true,
        result: { supported: false, active: false },
      });
      expect(preventAppSuspension).toHaveBeenCalledTimes(1);
      expect(activeBlockers.size).toBe(0);

      // Launch-2 starts: stale launch-1 cannot engage or release launch-2's blocker.
      await runtime.onBackendStarting("launch-2");
      const staleEngage = await postJson(url, route, token, {
        active: true,
        desktopLaunchId: "launch-1",
      });
      expect(staleEngage.json).toEqual({
        ok: true,
        result: { supported: false, active: false },
      });
      expect(activeBlockers.size).toBe(0);

      const launch2Engage = await postJson(url, route, token, {
        active: true,
        desktopLaunchId: "launch-2",
      });
      expect(launch2Engage.json).toEqual({
        ok: true,
        result: { supported: true, active: true, leaseMs: 120 },
      });
      expect(activeBlockers.size).toBe(1);

      const staleRelease = await postJson(url, route, token, {
        active: false,
        desktopLaunchId: "launch-1",
      });
      expect(staleRelease.json).toEqual({
        ok: true,
        result: { supported: true, active: true },
      });
      expect(activeBlockers.size).toBe(1);

      // Explicit release from launch-2 stops the blocker.
      const release = await postJson(url, route, token, {
        active: false,
        desktopLaunchId: "launch-2",
      });
      expect(release.json).toEqual({
        ok: true,
        result: { supported: true, active: false },
      });
      expect(activeBlockers.size).toBe(0);

      // An unrenewed lease auto-expires after the runtime's configured lease window.
      const expiring = await postJson(url, route, token, {
        active: true,
        desktopLaunchId: "launch-2",
      });
      expect(expiring.json).toEqual({
        ok: true,
        result: { supported: true, active: true, leaseMs: 120 },
      });
      expect(activeBlockers.size).toBe(1);

      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(activeBlockers.size).toBe(0);
    } finally {
      await runtime.close();
    }
  });

  it("retains and retries sleep-inhibition blocker IDs when Electron stop fails on release or aborted engage", async () => {
    let nextBlockerId = 200;
    const activeBlockers = new Set<number>();
    let failNextStops = 1;
    const resolveDelayedRef: { fn: (() => void) | null } = { fn: null };
    let markDelayedStartEntered!: () => void;
    const delayedStartEntered = new Promise<void>((resolve) => {
      markDelayedStartEntered = resolve;
    });
    const preventAppSuspension = vi.fn(async () => {
      const id = nextBlockerId++;
      if (id === 201) {
        await new Promise<void>((resolve) => {
          resolveDelayedRef.fn = () => {
            activeBlockers.add(id);
            resolve();
          };
          markDelayedStartEntered();
        });
        return id;
      }
      activeBlockers.add(id);
      return id;
    });
    const stop = vi.fn(async (id: number) => {
      if (failNextStops > 0) {
        failNextStops -= 1;
        throw new Error("transient Electron stop failure");
      }
      activeBlockers.delete(id);
    });

    const runtime = new DesktopControlRuntime({
      powerSaveBlockerHooks: { preventAppSuspension, stop },
      sleepInhibitionStopRetryMs: 40,
    });
    const { url, token } = await runtime.start();
    const route = "/v1/power/sleep-inhibition";

    try {
      await runtime.onBackendStarting("launch-retry");
      const engaged = await postJson(url, route, token, {
        active: true,
        desktopLaunchId: "launch-retry",
      });
      expect(engaged.json).toEqual({
        ok: true,
        result: { supported: true, active: true, leaseMs: 90_000 },
      });
      expect(activeBlockers.has(200)).toBe(true);

      // First stop fails: response still reports active until retry clears it.
      const failedRelease = await postJson(url, route, token, {
        active: false,
        desktopLaunchId: "launch-retry",
      });
      expect(failedRelease.json).toEqual({
        ok: true,
        result: { supported: true, active: true },
      });
      expect(activeBlockers.has(200)).toBe(true);

      // Scheduled retry calls stop(200) again and clears the blocker.
      await vi.waitFor(() => {
        expect(activeBlockers.size).toBe(0);
        expect(stop).toHaveBeenCalledTimes(2);
      });
      expect(stop).toHaveBeenNthCalledWith(2, 200);

      // Aborted/exited engage whose immediate stop fails must also retain and retry the blocker ID.
      failNextStops = 1;
      const pendingEngage = postJson(url, route, token, {
        active: true,
        desktopLaunchId: "launch-retry",
      });
      await delayedStartEntered;
      const exitPromise = runtime.onBackendExited();
      resolveDelayedRef.fn?.();
      const engageRes = await pendingEngage;
      await exitPromise;
      expect(engageRes.json).toEqual({
        ok: true,
        result: { supported: false, active: false },
      });
      // onBackendExited() runs right after the aborted engage in the chain and retries stop(201).
      expect(activeBlockers.size).toBe(0);
      expect(stop).toHaveBeenCalledWith(201);
    } finally {
      await runtime.close();
    }
  });

  it("requires the matching automatic mode and revokes only grants it authorized", async () => {
    const runtime = new DesktopControlRuntime({
      helperOptions: { platform: "darwin", binaryPath: "/nonexistent-helper-for-pure-bridge-test" },
    });
    const { url, token } = await runtime.start();
    const post = async (route: string, body: Record<string, unknown>) =>
      (await postJson(url, "/v1/" + route, token, body)).json;
    const sync = (computerAppApprovalMode: string, chromeApprovalMode: string) =>
      post("settings/sync", {
        enableComputerUse: true,
        enableChromeControl: true,
        computerAppApprovalMode,
        chromeApprovalMode,
        computerBlockedApps: ["com.example.blocked"],
      });
    const app = {
      kind: "app",
      caller: testCaller,
      bundleId: "com.apple.TextEdit",
      automatic: true,
    };
    const tab = {
      kind: "chrome_tab",
      caller: testCaller,
      chromeTargetId: "one",
      approvedOrigin: "https://example.com",
      automatic: true,
    };
    try {
      await sync("ask", "always");
      expect((await post("grants/register", app)).ok).toBe(false);
      expect((await post("grants/register", tab)).ok).toBe(true);
      await sync("always", "ask");
      expect(runtime.registry.listActiveGrants()).toHaveLength(0);
      expect((await post("grants/register", tab)).ok).toBe(false);
      for (const bundleId of [
        "com.example.blocked",
        "com.apple.keychainaccess",
        "com.google.chrome",
      ])
        expect(
          (await post("grants/register", { ...app, bundleId, allowWholeWindowBrowser: true })).ok,
        ).toBe(false);
      expect((await post("grants/register", app)).ok).toBe(true);
      expect(
        (await post("grants/register", { ...app, automatic: false, bundleId: "com.apple.mail" }))
          .ok,
      ).toBe(true);
      await sync("invalid", "ask");
      expect(runtime.registry.listActiveGrants().map((g) => g.bundleId)).toEqual([
        "com.apple.mail",
      ]);
    } finally {
      await runtime.close();
    }
  });

  it("enforces bearer auth, registers panic shortcut for Chrome-only grants, and tears down on suspend and backend exit", async () => {
    const registerShortcut = vi.fn();
    const unregisterShortcut = vi.fn();
    const focusThread = vi.fn();
    const suspendRef: { fn: (() => void) | null } = { fn: null };

    const runtime = new DesktopControlRuntime({
      initialFlags: { enableComputerUse: true, enableChromeControl: true },
      helperOptions: {
        platform: "darwin",
        binaryPath: "/nonexistent-helper-for-pure-bridge-test",
        idleTimeoutMs: 500,
      },
      overlayHooks: {
        registerGlobalShortcut: registerShortcut,
        unregisterGlobalShortcut: unregisterShortcut,
        subscribePowerSuspend: (cb) => {
          suspendRef.fn = cb;
          return () => {
            suspendRef.fn = null;
          };
        },
        onFocusThread: focusThread,
      },
    });
    const endpoint = await runtime.start();

    try {
      // Unauthenticated request is rejected with 401.
      const unauth = await postJson(endpoint.url, "/v1/grants/stop-all", "wrong-token");
      expect(unauth.status).toBe(401);

      // Registering a Chrome-only tab grant activates the global panic shortcut immediately.
      const reg = await postJson(endpoint.url, "/v1/grants/register", endpoint.token, {
        kind: "chrome_tab",
        caller: testCaller,
        agentLabel: "Claude",
        targetLabel: "app.linear.app",
        chromeTargetId: "target_42",
        approvedOrigin: "https://app.linear.app",
      });
      expect(reg.status).toBe(200);
      expect(reg.json.ok).toBe(true);
      const grant = reg.json.result as { readonly grantId: string };
      expect(registerShortcut).toHaveBeenCalledWith(
        COMPUTER_CONTROL_PANIC_ACCELERATOR,
        expect.any(Function),
      );

      // A Chrome tab grant cannot authorize native Mac computer-use endpoints.
      const chromeOnNative = await postJson(endpoint.url, "/v1/computer/snapshot", endpoint.token, {
        grantId: grant.grantId,
        caller: testCaller,
        params: { pid: 1, windowId: 1, bundleId: "com.apple.finder" },
      });
      expect(chromeOnNative.json.ok).toBe(false);
      expect((chromeOnNative.json.error as { code: string }).code).toBe("GRANT_KIND_MISMATCH");

      // Stopping one grant via the pill while another grant stays active keeps the panic shortcut active.
      const regOther = await postJson(endpoint.url, "/v1/grants/register", endpoint.token, {
        kind: "app",
        caller: { ...testCaller, threadId: "thread_2", agentId: "agent_2" },
        agentLabel: "Codex",
        targetLabel: "Figma",
        bundleId: "com.figma.Desktop",
      });
      const otherGrant = regOther.json.result as { readonly grantId: string };
      runtime.overlay.handlePillEvent({
        event: "pill_stop",
        grantId: otherGrant.grantId,
        threadId: "thread_2",
      });
      expect(runtime.registry.listActiveGrants().map((g) => g.grantId)).toEqual([grant.grantId]);
      expect(unregisterShortcut).not.toHaveBeenCalled();

      // Pill events pause, resume, and focus thread cleanly.
      runtime.overlay.handlePillEvent({
        event: "pill_pause",
        grantId: grant.grantId,
        threadId: testCaller.threadId,
      });
      expect(runtime.registry.getGrant(grant.grantId)?.status).toBe("paused");
      runtime.overlay.handlePillEvent({
        event: "pill_resume",
        grantId: grant.grantId,
        threadId: testCaller.threadId,
      });
      expect(runtime.registry.getGrant(grant.grantId)?.status).toBe("active");
      runtime.overlay.handlePillEvent({
        event: "pill_focus_thread",
        grantId: grant.grantId,
        threadId: testCaller.threadId,
      });
      expect(focusThread).toHaveBeenCalledWith(testCaller.threadId);

      // Turn-end thread-idle hides overlays without revoking the thread's permission grant.
      const invalidIdle = await postJson(
        endpoint.url,
        "/v1/overlay/thread-idle",
        endpoint.token,
        {},
      );
      expect(invalidIdle.status).toBe(400);
      expect((invalidIdle.json.error as { code: string }).code).toBe("INVALID_REQUEST");

      const otherThreadIdle = await postJson(
        endpoint.url,
        "/v1/overlay/thread-idle",
        endpoint.token,
        { threadId: "unrelated_thread" },
      );
      expect(otherThreadIdle.status).toBe(200);
      expect(otherThreadIdle.json.ok).toBe(true);
      expect(runtime.registry.getGrant(grant.grantId)?.status).toBe("active");

      const matchingIdle = await postJson(endpoint.url, "/v1/overlay/thread-idle", endpoint.token, {
        threadId: testCaller.threadId,
      });
      expect(matchingIdle.status).toBe(200);
      expect(matchingIdle.json.ok).toBe(true);
      expect(runtime.registry.getGrant(grant.grantId)?.status).toBe("active");

      // macOS suspend revokes all grants and unregisters the panic shortcut.
      suspendRef.fn?.();
      await new Promise((r) => setTimeout(r, 20));
      expect(runtime.registry.listActiveGrants()).toHaveLength(0);
      expect(unregisterShortcut).toHaveBeenCalledWith(COMPUTER_CONTROL_PANIC_ACCELERATOR);

      // Register another grant and verify backend exit revokes it cleanly too.
      const reg2 = await postJson(endpoint.url, "/v1/grants/register", endpoint.token, {
        kind: "app",
        caller: testCaller,
        agentLabel: "Claude",
        targetLabel: "Figma",
        bundleId: "com.figma.Desktop",
      });
      expect(reg2.json.ok).toBe(true);
      expect(runtime.registry.listActiveGrants()).toHaveLength(1);
      await runtime.onBackendExited();
      expect(runtime.registry.listActiveGrants()).toHaveLength(0);
    } finally {
      await runtime.close();
    }
  });

  it("closes idle Chrome transport on toggle-off, stop-all, macOS suspend, and explicit disconnect even with zero active grants", async () => {
    const suspendRef: { fn: (() => void) | null } = { fn: null };
    const runtime = new DesktopControlRuntime({
      initialFlags: { enableComputerUse: true, enableChromeControl: true },
      helperOptions: {
        platform: "darwin",
        binaryPath: "/nonexistent-helper-for-pure-bridge-test",
        idleTimeoutMs: 500,
      },
      overlayHooks: {
        subscribePowerSuspend: (cb) => {
          suspendRef.fn = cb;
          return () => {
            suspendRef.fn = null;
          };
        },
      },
    });
    const endpoint = await runtime.start();
    const closeAllSpy = vi.spyOn(runtime.liveChrome, "closeAll");
    const disconnectSpy = vi.spyOn(runtime.liveChrome, "disconnectBrowser");

    try {
      expect(runtime.registry.listActiveGrants()).toHaveLength(0);

      // 1) Turning off Control real Chrome closes idle Chrome sockets immediately.
      const toggleOff = await postJson(endpoint.url, "/v1/settings/sync", endpoint.token, {
        enableComputerUse: true,
        enableChromeControl: false,
      });
      expect(toggleOff.status).toBe(200);
      expect(closeAllSpy).toHaveBeenCalledWith("CHROME_CONTROL_DISABLED");

      closeAllSpy.mockClear();
      await postJson(endpoint.url, "/v1/settings/sync", endpoint.token, {
        enableComputerUse: true,
        enableChromeControl: true,
      });

      // 2) Stop all closes idle Chrome sockets even with zero active grants.
      const stopAllRes = await postJson(endpoint.url, "/v1/grants/stop-all", endpoint.token, {
        reason: "USER_STOPPED",
      });
      expect(stopAllRes.status).toBe(200);
      expect(closeAllSpy).toHaveBeenCalledWith("USER_STOPPED");

      // 3) macOS suspend closes idle Chrome sockets even with zero active grants.
      closeAllSpy.mockClear();
      suspendRef.fn?.();
      await new Promise((r) => setTimeout(r, 20));
      expect(closeAllSpy).toHaveBeenCalledWith("SYSTEM_SUSPENDED");

      // 4) Explicit /v1/chrome/disconnect invokes liveChrome.disconnectBrowser cleanly.
      const discRes = await postJson(endpoint.url, "/v1/chrome/disconnect", endpoint.token, {
        browserId: "chrome",
        reason: "USER_DISCONNECTED",
      });
      expect(discRes.status).toBe(200);
      expect(discRes.json.ok).toBe(true);
      expect(disconnectSpy).toHaveBeenCalledWith({
        browserId: "chrome",
        idleOnly: false,
        reason: "USER_DISCONNECTED",
      });
    } finally {
      await runtime.close();
    }
  });

  it("tells subscribers how many apps and browser tabs agents control, once per burst", async () => {
    const runtime = new DesktopControlRuntime({
      initialFlags: { enableComputerUse: true, enableChromeControl: true },
      helperOptions: {
        platform: "darwin",
        binaryPath: "/nonexistent-helper-for-pure-bridge-test",
        idleTimeoutMs: 500,
      },
    });
    const seen: ActiveComputerControl[] = [];
    const unsubscribe = runtime.subscribeActiveControl((control) => {
      seen.push(control);
    });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    try {
      expect(seen).toEqual([{ apps: 0, browserTabs: 0 }]);

      runtime.registry.registerGrant({
        kind: "app",
        caller: testCaller,
        agentLabel: "Codex",
        targetLabel: "Figma",
        bundleId: "com.figma.Desktop",
      });
      runtime.registry.registerGrant({
        kind: "chrome_tab",
        caller: { ...testCaller, threadId: "thread_2" },
        agentLabel: "Claude",
        targetLabel: "app.linear.app",
        chromeTargetId: "target_42",
        approvedOrigin: "https://app.linear.app",
      });
      await settle();
      expect(seen).toEqual([
        { apps: 0, browserTabs: 0 },
        { apps: 1, browserTabs: 1 },
      ]);
      expect(runtime.currentActiveControl()).toEqual({ apps: 1, browserTabs: 1 });

      await runtime.overlay.stopAll("TRAY_STOP");
      await settle();
      expect(seen.at(-1)).toEqual({ apps: 0, browserTabs: 0 });
      expect(seen).toHaveLength(3);

      unsubscribe();
      runtime.registry.registerGrant({
        kind: "app",
        caller: testCaller,
        agentLabel: "Codex",
        targetLabel: "Figma",
        bundleId: "com.figma.Desktop",
      });
      await settle();
      expect(seen).toHaveLength(3);
    } finally {
      await runtime.close();
    }
  });

  it.each(["success", "lost focus", "paused"])(
    "binds Return to the edited field after background typing (%s)",
    async (scenario) => {
      const runtime = new DesktopControlRuntime({
        helperOptions: { platform: "darwin" },
        initialFlags: { enableComputerUse: true, enableChromeControl: false },
      });
      const { url, token } = await runtime.start();
      try {
        const grant = runtime.registry.registerGrant({
          kind: "app",
          caller: testCaller,
          agentLabel: "Agent",
          targetLabel: "Test",
          bundleId: "com.example.Test",
        });
        if (!grant.ok) throw new Error(grant.error.message);
        const { grantId } = grant.grant;
        const target = { pid: 42, windowId: 5, snapshotId: "snap_1", ref: "e2" };
        const calls: unknown[] = [];
        const helper = vi
          .spyOn(runtime.helper, "call")
          .mockImplementation(async (method, params) => {
            if (method.startsWith("overlay_")) return { ok: true, result: {} };
            calls.push([method, params]);
            if (method === "type") {
              if (scenario === "paused") runtime.registry.setPaused(grantId, true);
              return {
                ok: false,
                error: {
                  code: "NEEDS_FOREGROUND_SUBMIT_ONLY",
                  message: "Edited",
                  retryable: false,
                },
              };
            }
            if (scenario === "lost focus") {
              return {
                ok: false,
                error: { code: "WINDOW_OCCLUDED", message: "Lost focus", retryable: true },
              };
            }
            return { ok: true, result: {} };
          });
        const { json } = await postJson(url, "/v1/computer/action", token, {
          caller: testCaller,
          grantId,
          action: "type",
          params: { ...target, text: "hello", submit: true },
        });
        expect(calls).toEqual([
          [
            "type",
            expect.objectContaining({ ...target, text: "hello", allowForegroundFallback: false }),
          ],
          ...(scenario === "paused"
            ? []
            : [["submit", { ...target, bundleId: "com.example.Test" }]]),
        ]);
        if (scenario === "success") expect(json.ok).toBe(true);
        else
          expect(json.error).toMatchObject({
            code: "OUTCOME_UNKNOWN",
            retryable: false,
            inspectBeforeRetry: true,
          });
        helper.mockRestore();
      } finally {
        await runtime.close();
      }
    },
  );

  it.skipIf(
    process.platform !== "darwin" || helperBinaryPath === null || !fs.existsSync(helperBinaryPath),
  )(
    "runs live macOS Swift helper probe, redacted apps, self-click block, idle shutdown, and SIGKILL parent-death teardown",
    async () => {
      const runtime = new DesktopControlRuntime({
        initialFlags: { enableComputerUse: true, enableChromeControl: true },
        helperOptions: {
          binaryPath: helperBinaryPath!,
          idleTimeoutMs: 300,
          ownerPid: process.pid,
        },
      });
      const endpoint = await runtime.start();

      try {
        // 1. Live macOS TCC & ScreenCaptureKit readiness probe.
        const probe = await postJson(endpoint.url, "/v1/probe", endpoint.token);
        expect(probe.status).toBe(200);
        expect(probe.json.ok).toBe(true);
        const probeResult = probe.json.result as {
          readonly accessibility: string;
          readonly screenRecording: string;
        };
        expect(["ready", "not_granted"]).toContain(probeResult.accessibility);
        expect(["ready", "not_granted", "relaunch_required"]).toContain(
          probeResult.screenRecording,
        );

        // 2. Redacted pre-approval app inventory hides all window titles and bounds.
        const appsRes = await postJson(endpoint.url, "/v1/computer/apps", endpoint.token, {
          caller: testCaller,
        });
        expect(appsRes.status).toBe(200);
        expect(appsRes.json.ok).toBe(true);
        const appsPayload = appsRes.json.result as {
          readonly apps: ReadonlyArray<{
            readonly bundleId: string;
            readonly approved: boolean;
            readonly windows?: unknown;
          }>;
        };
        expect(appsPayload.apps.length).toBeGreaterThan(0);
        for (const app of appsPayload.apps) {
          expect(app.approved).toBe(false);
          expect(app.windows).toBeUndefined();
        }

        // 3. Hard self-click block inside Swift helper refuses ownerPid AND rejects live PID/bundleId mismatch.
        const selfClick = await runtime.helper.call("click", {
          pid: process.pid,
          windowId: 1,
          bundleId: "com.example.spoofed",
          point: { x: 10, y: 10 },
        });
        expect(selfClick.ok).toBe(false);
        if (!selfClick.ok) expect(selfClick.error.code).toBe("TARGET_BLOCKED");

        const finderApp = appsPayload.apps.find((a) => a.bundleId === "com.apple.finder") as
          | { readonly pid: number; readonly bundleId: string }
          | undefined;
        if (finderApp !== undefined) {
          // Passing Finder's live PID under a spoofed approved bundleId must be rejected by Swift.
          const spoofedPid = await runtime.helper.call("click", {
            pid: finderApp.pid,
            windowId: 1,
            bundleId: "com.figma.Desktop",
            point: { x: 10, y: 10 },
          });
          expect(spoofedPid.ok).toBe(false);
          if (!spoofedPid.ok) expect(spoofedPid.error.code).toBe("TARGET_BLOCKED");

          // Passing ref: null with allowForegroundFallback: false must refuse unguarded foreground click.
          const nullRefBypass = await runtime.helper.call("click", {
            pid: finderApp.pid,
            windowId: 1,
            bundleId: "com.apple.finder",
            ref: null,
            point: { x: 10, y: 10 },
            allowForegroundFallback: false,
          });
          expect(nullRefBypass.ok).toBe(false);
          if (!nullRefBypass.ok) expect(nullRefBypass.error.code).toBe("NEEDS_FOREGROUND");
        }

        // 4. Overlay update + hide round-trip succeeds without leaving overlays behind.
        const ov = await postJson(endpoint.url, "/v1/overlay/update", endpoint.token, {
          grantId: "g_smoke",
          threadId: testCaller.threadId,
          agentLabel: "Claude",
          targetLabel: "Finder",
          modeLabel: "Background",
          actionLabel: "Testing overlay",
          pointerPoint: { x: 240, y: 240 },
          pulse: true,
        });
        expect(ov.json.ok).toBe(true);
        const hideRes = await runtime.helper.call("overlay_hide");
        expect(hideRes.ok).toBe(true);

        // 5. Idle timeout shuts down the Swift helper cleanly when zero grants are active.
        expect(runtime.helper.isRunning()).toBe(true);
        await new Promise((r) => setTimeout(r, 650));
        expect(runtime.helper.isRunning()).toBe(false);
      } finally {
        await runtime.close();
      }

      // 6. Parent-death SIGKILL watchdog: if Electron is SIGKILLed, the Swift helper exits by itself!
      const launcherScript = `
        const { spawn } = require("node:child_process");
        const helper = spawn(${JSON.stringify(helperBinaryPath!)}, ["--owner-pid", String(process.pid)], {
          stdio: ["pipe", "pipe", "pipe"],
        });
        helper.stdout.once("data", (d) => {
          process.stdout.write(JSON.stringify({ helperPid: helper.pid, probe: d.toString().trim() }) + "\\n");
        });
        helper.stdin.write(JSON.stringify({ id: "p1", method: "probe" }) + "\\n");
        setInterval(() => {}, 10000);
      `;
      const parentProc = spawn(process.execPath, ["-e", launcherScript], {
        stdio: ["ignore", "pipe", "pipe"],
      });

      const info = await new Promise<{ readonly helperPid: number }>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for helper spawn")),
          5_000,
        );
        parentProc.stdout.once("data", (chunk: Buffer) => {
          clearTimeout(timer);
          resolve(JSON.parse(chunk.toString("utf8")) as { readonly helperPid: number });
        });
        parentProc.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

      // Verify helper PID is alive before SIGKILLing its parent.
      expect(() => process.kill(info.helperPid, 0)).not.toThrow();

      // SIGKILL parent abruptly (simulating Electron crash).
      parentProc.kill("SIGKILL");

      let exited = false;
      for (let i = 0; i < 30; i += 1) {
        try {
          process.kill(info.helperPid, 0);
        } catch {
          exited = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(exited).toBe(true);
    },
    20_000,
  );

  it("rejects macOS 13 cleanly without spawning the macOS 14+ Swift helper", async () => {
    expect(isSupportedMacosComputerUseDarwinRelease("22.6.0")).toBe(false);
    expect(isSupportedMacosComputerUseDarwinRelease("23.0.0")).toBe(true);
    expect(isSupportedMacosComputerUseDarwinRelease("24.3.0")).toBe(true);
    expect(isSupportedMacosComputerUseDarwinRelease("invalid")).toBe(false);

    const helper = new MacosComputerUseHelper({
      binaryPath: "/nonexistent-helper",
      platform: "darwin",
      darwinRelease: "22.6.0",
    });
    const outcome = await helper.call("probe");
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe("UNSUPPORTED_OS_VERSION");
      expect(outcome.error.message).toContain("macOS 14");
    }
    expect(helper.isRunning()).toBe(false);
  });
});
