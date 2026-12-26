import {
  readWindowsProcessSnapshot,
  teardownWindowsPowerShellWorker,
} from "@threadlines/shared/windowsPowerShellWorker";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  WindowsComputerUseHelper,
  resolveWindowsHelperBinaryPath,
} from "./WindowsComputerUseHelper.ts";
import { DEFAULT_HELPER_IDLE_TIMEOUT_MS } from "./NativeHelperSupervisor.ts";

let stalledChild: import("node:child_process").ChildProcess;

// Exercise real pipes on every host. Only replace the fixture executable.
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return {
    ...original,
    spawn(file: string, args: string[], options: import("node:child_process").SpawnOptions) {
      if (file !== process.execPath) return original.spawn(file, args, options);
      const script = `
        const lines = require("node:readline").createInterface({input: process.stdin});
        let pending,launchEnabled=false;
        const send = msg => process.stdout.write(JSON.stringify(msg) + "\\n");
        lines.on("line", line => {
          const req = JSON.parse(line);
          if (req.method === "foreground_type") return;
          if(req.method==="set_launch") launchEnabled=req.params.enabled;
          if(req.method==="installed_apps")return send({id:req.id,ok:true,result:{launchEnabled,owner:process.argv.slice(1)}});
          if (req.method === "cancel_foreground" || req.method==="set_foreground") {
            send({id:req.id,ok:true,result:{released:true}});
            return;
          }
          if (req.method === "shutdown" && process.argv.includes("--foreground")) {
            if (process.argv.includes("--stall-release")) {
              setTimeout(() => process.exit(1), 8_000);
              return;
            }
            setTimeout(() => send({ id:req.id, ok:true, result:{ released:true } }), 250);
            return;
          }
          if (req.method === "click" && req.params?.interrupt) {
            send({id:req.id,ok:false,workerReset:true,error:{code:"OUTCOME_UNKNOWN",message:"Stopped",retryable:false,inspectBeforeRetry:true}});
            return;
          }
          if (req.method === "snapshot") { pending = req.id; return; }
          if (req.method === "abort" && pending) {
            send({id:pending, ok:false, error:{code:"ABORTED",message:"Stopped",retryable:false,inspectBeforeRetry:true}});
            pending = null;
          }
          send({id:req.id,ok:true,result:{method:req.method,owner:process.argv.slice(1)}});
          if (req.method === "shutdown") lines.close();
        });
      `;
      const proc = original.spawn(file, ["-e", script, "--", ...args], options);
      if (args.includes("--stall-release")) stalledChild = proc;
      return proc;
    },
  };
});

const helperOptions = { platform: "win32", arch: "x64", binaryPath: process.execPath } as const;
// Only this fixture launches the new protocol. The production helper
// must reject all foreground operations even when interaction is on.
class ForegroundFixture extends WindowsComputerUseHelper {
  protected override launchArgs() {
    return ["--foreground"];
  }
  rpc(method: string, params?: unknown, timeout = 3_000) {
    return this.sendRpc(method, params, timeout);
  }
}
class LaunchFixture extends WindowsComputerUseHelper {
  protected override launchArgs() {
    return ["--managed", "--launch"];
  }
  rpc<T>(method: string, params?: unknown) {
    return this.sendRpc<T>(method, params, 20_000);
  }
}

let helper: WindowsComputerUseHelper;
afterEach(async () => {
  await helper?.stop();
});
afterAll(() => {
  teardownWindowsPowerShellWorker();
});

describe("Windows inspection helper", () => {
  it("opens the launch gate before discovery on cold start and after a restart", async () => {
    helper = new WindowsComputerUseHelper({
      ...helperOptions,
      launchCapable: true,
      launchEnabled: true,
      managed: true,
    });
    const list = () => helper.call("installed_apps");
    expect(await list()).toMatchObject({
      result: { launchEnabled: true, owner: expect.arrayContaining(["--launch", "--managed"]) },
    });
    const pid = helper.getPid();
    await helper.setLaunch(false);
    expect(await list()).toMatchObject({ ok: false });
    await helper.setLaunch(true);
    expect(helper.getPid()).toBe(pid);
    await helper.stop();
    expect(await list()).toMatchObject({ result: { launchEnabled: true } });
  });
  it("keeps production launches and method validation foreground-off", async () => {
    for (const interaction of [false, true]) {
      helper = new WindowsComputerUseHelper({ ...helperOptions, managed: true, interaction });
      expect(await helper.call("probe")).toMatchObject({
        ok: true,
        result: { owner: expect.not.arrayContaining(["--foreground"]) },
      });
      for (const name of [
        "set_foreground",
        "cancel_foreground",
        "foreground_click",
        "foreground_type",
        "foreground_scroll",
        "foreground_press",
        "foreground_drag",
        "foreground_app",
        "_verify",
        "installed_apps",
        "launch_info",
        "launch_app",
        "_prepare_launch",
        "_bind_launch",
      ]) {
        expect(await helper.call(name)).toMatchObject({
          ok: false,
          error: { code: "UNSUPPORTED_ACTION" },
        });
      }
      await helper.stop();
    }
  });
  it("waits for release before terminating a foreground broker", async () => {
    helper = new ForegroundFixture(helperOptions);
    expect((await helper.call("probe")).ok).toBe(true);
    const start = Date.now();
    const stop = helper.stop();
    const again = helper.stop();
    expect(await helper.call("probe")).toMatchObject({ ok: false, error: { code: "ABORTED" } });
    await again;
    expect(helper.isRunning()).toBe(false);
    await stop;
    expect(Date.now() - start).toBeGreaterThanOrEqual(230);
    expect(helper.isRunning()).toBe(false);
  });

  it("removes the release listener before forced shutdown on timeout", async () => {
    class StalledBroker extends ForegroundFixture {
      protected override launchArgs() {
        return [...super.launchArgs(), "--stall-release"];
      }
    }
    let duringReset: number | undefined;
    helper = new StalledBroker({
      ...helperOptions,
      onWorkerReset: () => {
        duringReset = stalledChild.listenerCount("exit");
      },
    });
    expect((await helper.call("probe")).ok).toBe(true);
    const before = stalledChild.listenerCount("exit");
    await helper.stop();
    expect(duringReset).toBe(before);
    expect(helper.isRunning()).toBe(false);
  }, 10_000);

  it("cancels a timed out foreground write without discarding live refs", async () => {
    const onWorkerReset = vi.fn();
    const fg = new ForegroundFixture({ ...helperOptions, onWorkerReset });
    helper = fg;
    expect((await fg.call("probe")).ok).toBe(true);
    expect(await fg.rpc("foreground_type", {}, 50)).toMatchObject({
      ok: false,
      error: { code: "OUTCOME_UNKNOWN", retryable: false, inspectBeforeRetry: true },
    });
    expect(onWorkerReset).not.toHaveBeenCalled();
    expect((await fg.call("probe")).ok).toBe(true);
  });
  it("keeps foreground closed until enabled and cancels independently of a pending read", async () => {
    helper = new WindowsComputerUseHelper({
      ...helperOptions,
      managed: true,
      foregroundCapable: true,
      interaction: true,
    });
    expect(await helper.call("probe")).toMatchObject({
      result: { owner: expect.arrayContaining(["--foreground", "--interaction"]) },
    });
    expect((await helper.call("foreground_press")).ok).toBe(false);
    await helper.setForeground(true);
    expect((await helper.call("foreground_press")).ok).toBe(true);
    const pid = helper.getPid();
    const read = helper.call("snapshot");
    await helper.cancelForeground();
    await helper.setForeground(false);
    expect((await helper.call("foreground_click")).ok).toBe(false);
    expect(helper.getPid()).toBe(pid);
    await helper.abortInFlight();
    expect((await read).ok).toBe(false);
  });
  it("passes --interaction only by opt-in and downgrades a live helper", async () => {
    helper = new WindowsComputerUseHelper({ ...helperOptions, interaction: true, managed: true });
    for (const method of ["window_info", "click", "type", "scroll", "menu"])
      expect(await helper.call(method)).toMatchObject({
        ok: true,
        result: { owner: expect.arrayContaining(["--interaction"]) },
      });
    for (const method of ["app", "drag", "press", "submit", "set_interaction"])
      expect(await helper.call(method)).toMatchObject({ ok: false });
    await helper.setInteraction(false);
    expect(await helper.call("menu")).toMatchObject({ ok: false });
    expect(await helper.call("type")).toMatchObject({ ok: false });
    expect(await helper.call("window_info")).toMatchObject({ ok: true });
    await helper.stop();
    expect(await helper.call("probe")).toMatchObject({
      ok: true,
      result: { owner: expect.not.arrayContaining(["--interaction"]) },
    });
  });
  it("invalidates window IDs when cancellation kills a writing worker", async () => {
    const onWorkerReset = vi.fn();
    helper = new WindowsComputerUseHelper({ ...helperOptions, interaction: true, onWorkerReset });
    expect(await helper.call("click", { interrupt: true })).toMatchObject({
      ok: false,
      error: { code: "OUTCOME_UNKNOWN", inspectBeforeRetry: true },
    });
    expect(onWorkerReset).toHaveBeenCalledOnce();
  });
  it("prefers a packaged binary over a development build", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "inspection-"));
    try {
      const options = { resourcesPath: root, desktopRootDir: root };
      for (const dir of ["dist-native", "bin"]) {
        const exe = path.join(root, dir, "threadlines-computer-use.exe");
        fs.mkdirSync(path.dirname(exe));
        fs.writeFileSync(exe, "");
        expect(resolveWindowsHelperBinaryPath(options)).toBe(exe);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects unsupported hosts, writes and unknown methods before spawning", async () => {
    for (const options of [{ platform: "darwin" }, { arch: "arm64" }] as const) {
      helper = new WindowsComputerUseHelper({ ...helperOptions, ...options });
      expect(await helper.call("probe")).toMatchObject({
        ok: false,
        error: { code: "UNSUPPORTED_PLATFORM" },
      });
      expect(helper.isRunning()).toBe(false);
    }
    helper = new WindowsComputerUseHelper(helperOptions);
    for (const method of [
      "click",
      "type",
      "press",
      "drag",
      "scroll",
      "menu",
      "submit",
      "app",
      "overlay_update",
      "unknown",
      "constructor",
    ]) {
      expect(await helper.call(method)).toMatchObject({
        ok: false,
        error: { code: "UNSUPPORTED_ACTION" },
      });
      expect(helper.isRunning()).toBe(false);
    }
  });

  it("multiplexes reads and exits only when idle without native grants", async () => {
    expect(DEFAULT_HELPER_IDLE_TIMEOUT_MS).toBe(30_000);
    let active = true;
    helper = new WindowsComputerUseHelper({
      ...helperOptions,
      idleTimeoutMs: 40,
      hasActiveNativeGrants: () => active,
    });
    const calls = ["probe", "apps", "app_windows", "screenshot"];
    const results = await Promise.all(calls.map((method) => helper.call(method)));
    expect(results).toEqual(
      calls.map((method) => ({
        ok: true,
        result: { method, owner: ["--owner-pid", String(process.pid)] },
      })),
    );
    const pid = helper.getPid();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(helper.getPid()).toBe(pid);
    active = false;
    const pending = helper.call("snapshot");
    helper.scheduleIdleCheck();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(helper.getPid()).toBe(pid);
    await helper.abortInFlight();
    expect(await pending).toMatchObject({
      ok: false,
      error: { code: "ABORTED", inspectBeforeRetry: true },
    });
    await vi.waitFor(() => expect(helper.isRunning()).toBe(false));
  });

  it("times out a stalled read, can probe again, and settles pending calls on stop", async () => {
    helper = new WindowsComputerUseHelper(helperOptions);
    expect((await helper.call("probe")).ok).toBe(true);
    expect(await helper.call("snapshot", {}, 50)).toMatchObject({
      ok: false,
      error: { code: "TIMEOUT" },
    });
    expect((await helper.call("probe")).ok).toBe(true);
    const pending = helper.call("snapshot");
    await helper.stop();
    expect(await pending).toMatchObject({ ok: false, error: { code: "OUTCOME_UNKNOWN" } });
    expect(helper.getPid()).toBeNull();
  });

  // The broker can also own a console host. Only compare the inspection worker.
  // Reuse the shared warm PowerShell snapshot worker instead of cold-starting
  // powershell.exe and WMI on every check, which can exceed 10s under Windows CI load.
  const workerPid = async () => {
    const parentPid = helper.getPid();
    expect(parentPid).not.toBeNull();
    const rows = await readWindowsProcessSnapshot(25_000);
    expect(rows).not.toBeNull();
    const matches = (rows ?? []).filter(
      (row) => row.ppid === parentPid && row.exe.toLowerCase() === "threadlines-computer-use.exe",
    );
    expect(matches).toHaveLength(1);
    return String(matches[0]!.pid);
  };
  const liveBinary = resolveWindowsHelperBinaryPath({});
  const windowsX64 = process.platform === "win32" && process.arch === "x64";
  if (windowsX64 && process.env.GITHUB_ACTIONS === "true" && !liveBinary) {
    throw new Error("Windows CI must build the inspection helper before running its live tests.");
  }
  const live = windowsX64 && liveBinary !== null;
  it.skipIf(!live)(
    "keeps launch opt-in and rejects private calls, paths and unknown IDs",
    async () => {
      const ordinary = new ForegroundFixture({ binaryPath: liveBinary! });
      helper = ordinary;
      expect(await ordinary.call("probe")).toMatchObject({
        result: { canLaunch: expect.any(Boolean), launchEnabled: false },
      });
      expect(await ordinary.rpc("installed_apps")).toMatchObject({
        ok: false,
        error: { code: "UNSUPPORTED_ACTION" },
      });
      await ordinary.stop();
      const launch = new LaunchFixture({ binaryPath: liveBinary! });
      helper = launch;
      const probe = await launch.call<{ canLaunch: boolean; canInspect: boolean }>("probe");
      expect(probe).toMatchObject({
        ok: true,
        result: { protocolVersion: 4, canLaunch: expect.any(Boolean) },
      });
      if (!probe.ok) throw new Error("Failed launch probe");
      expect(probe.result.canLaunch).toBe(probe.result.canInspect);
      expect(probe.result).toMatchObject({ launchEnabled: false, canInteract: false });
      expect(await launch.rpc("installed_apps")).toMatchObject({ ok: false });
      expect(await launch.rpc("set_launch", { enabled: true })).toMatchObject({ ok: true });
      expect(await launch.call("probe")).toMatchObject({
        result: { launchEnabled: true, canInteract: false },
      });
      for (const method of ["_prepare_launch", "_bind_launch"]) {
        expect(await launch.rpc(method)).toMatchObject({
          ok: false,
          error: { code: "UNSUPPORTED_ACTION" },
        });
      }
      const launchId = "00000000-0000-0000-0000-000000000000";
      for (const params of [
        { path: "app.exe" },
        { launchId, args: ["file"] },
        { launchId, timeoutMs: 8001 },
      ]) {
        expect(await launch.rpc("launch_app", params)).toMatchObject({
          ok: false,
          error: { code: "INVALID_REQUEST" },
        });
      }
      for (const method of ["launch_info", "launch_app"]) {
        expect(await launch.rpc(method, { launchId })).toMatchObject({
          ok: false,
          error: { code: probe.result.canLaunch ? "TARGET_NOT_FOUND" : "TARGET_ELEVATED" },
        });
      }
      if (probe.result.canLaunch) {
        expect(await launch.rpc("installed_apps", { query: launchId })).toMatchObject({
          ok: true,
          result: { apps: [] },
        });
      }
    },
    30_000,
  );
  it.skipIf(!live)(
    "cancels and disables foreground without replacing the native worker",
    async () => {
      const onWorkerReset = vi.fn();
      const fg = new ForegroundFixture({
        binaryPath: liveBinary!,
        onWorkerReset,
        hasActiveNativeGrants: () => true,
      });
      helper = fg;
      expect(await fg.call("probe")).toMatchObject({
        ok: true,
        result: { protocolVersion: 4, foregroundEnabled: true },
      });
      const before = await workerPid();
      expect(before).toMatch(/^\d+$/u);
      expect(await fg.rpc("foreground_press", { key: "Alt+Tab" })).toMatchObject({
        ok: false,
        error: { code: "UNSUPPORTED_ACTION" },
      });
      expect(await fg.rpc("cancel_foreground")).toMatchObject({
        ok: true,
        result: { released: true },
      });
      expect(await fg.rpc("set_foreground", { enabled: false })).toMatchObject({
        ok: true,
        result: { released: true },
      });
      expect(await fg.rpc("foreground_press", { key: "Enter" })).toMatchObject({
        ok: false,
        error: { code: "UNSUPPORTED_ACTION" },
      });
      expect(await fg.call("probe")).toMatchObject({
        ok: true,
        result: { foregroundEnabled: false, readOnly: false },
      });
      expect(await workerPid()).toBe(before);
      expect(onWorkerReset).not.toHaveBeenCalled();
    },
    60_000,
  );
  it.skipIf(!live)(
    "changes managed foreground permissions without losing the native worker",
    async () => {
      helper = new WindowsComputerUseHelper({
        binaryPath: liveBinary!,
        managed: true,
        foregroundCapable: true,
        hasActiveNativeGrants: () => true,
      });
      expect(await helper.call("probe")).toMatchObject({
        result: { readOnly: true, foregroundEnabled: false },
      });
      const before = await workerPid();
      expect(before).toMatch(/^\d+$/u);
      await helper.setInteraction(true);
      expect(await helper.call("probe")).toMatchObject({
        result: { readOnly: false, foregroundEnabled: false },
      });
      await helper.setForeground(true);
      expect(await helper.call("probe")).toMatchObject({ result: { foregroundEnabled: true } });
      await helper.setForeground(false);
      expect(await helper.call("probe")).toMatchObject({
        result: { readOnly: false, foregroundEnabled: false },
      });
      await helper.setInteraction(false);
      expect(await helper.call("probe")).toMatchObject({
        result: { readOnly: true, foregroundEnabled: false },
      });
      expect(await workerPid()).toBe(before);
    },
    60_000,
  );
  it.skipIf(!live)(
    "keeps the same native worker and its window mappings across idle aborts",
    async () => {
      helper = new WindowsComputerUseHelper({
        binaryPath: liveBinary!,
        managed: true,
        hasActiveNativeGrants: () => true,
      });
      expect((await helper.call("probe")).ok).toBe(true);
      const before = await workerPid();
      expect(before).toMatch(/^\d+$/u);
      expect(await helper.call("abort")).toMatchObject({ ok: true });
      expect((await helper.call("probe")).ok).toBe(true);
      expect(await workerPid()).toBe(before);
      await helper.setInteraction(true);
      expect(await helper.call("probe")).toMatchObject({
        ok: true,
        result: {
          readOnly: false,
          protocolVersion: 4,
          canForeground: expect.any(Boolean),
          foregroundEnabled: false,
        },
      });
      expect(await helper.call("click", {})).toMatchObject({
        ok: false,
        error: { code: "TARGET_NOT_FOUND" },
      });
      await helper.setInteraction(false);
      expect(await helper.call("probe")).toMatchObject({
        ok: true,
        result: { readOnly: true, canInteract: false },
      });
      expect(await workerPid()).toBe(before);
    },
    60_000,
  );
  it.skipIf(!live)(
    "exits on owner death while stdin is still open",
    async () => {
      const { spawn } =
        await vi.importActual<typeof import("node:child_process")>("node:child_process");
      const owner = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
        stdio: ["pipe", "ignore", "ignore"],
      });
      try {
        expect(owner.pid).toBeDefined();
        helper = new WindowsComputerUseHelper({ binaryPath: liveBinary!, ownerPid: owner.pid });
        expect((await helper.call("probe")).ok).toBe(true);
        owner.stdin.end();
        await vi.waitFor(() => expect(helper.isRunning()).toBe(false), { timeout: 5000 });
      } finally {
        if (owner.exitCode === null) owner.kill();
      }
    },
    30000,
  );
  it.skipIf(!live)(
    "probes the real helper and rejects OCR without reading a window",
    async () => {
      helper = new WindowsComputerUseHelper({ binaryPath: liveBinary! });
      const start = performance.now();
      const probe = await helper.call("probe");
      console.log(`Cold probe: ${Math.round(performance.now() - start)} ms`, probe);
      expect(probe).toMatchObject({
        ok: true,
        result: { readOnly: true, accessibility: "ready", ocrReady: expect.any(Boolean) },
      });
      expect(await helper.call("snapshot", false)).toMatchObject({
        ok: false,
        error: { code: "INVALID_REQUEST" },
      });
      expect(await helper.call("snapshot", { ocr: true })).toMatchObject({
        ok: false,
        error: { code: "TARGET_NOT_FOUND" },
      });
      expect(await helper.call("screenshot", { ocr: true })).toMatchObject({
        ok: false,
        error: { code: "UNSUPPORTED_ACTION" },
      });
      await helper.abortInFlight();
      expect((await helper.call("probe")).ok).toBe(true);
      expect((await helper.call("shutdown")).ok).toBe(true);
      await vi.waitFor(() => expect(helper.isRunning()).toBe(false));
    },
    30000,
  );
});
