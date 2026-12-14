import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WindowsComputerUseHelper,
  resolveWindowsHelperBinaryPath,
} from "./WindowsComputerUseHelper.ts";
import { DEFAULT_HELPER_IDLE_TIMEOUT_MS } from "./NativeHelperSupervisor.ts";

// Exercise real pipes on every host. Only replace the fixture executable.
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return {
    ...original,
    spawn(file: string, args: string[], options: import("node:child_process").SpawnOptions) {
      if (file !== process.execPath) return original.spawn(file, args, options);
      const script = `
        const lines = require("node:readline").createInterface({input: process.stdin});
        let pending;
        const send = msg => process.stdout.write(JSON.stringify(msg) + "\\n");
        lines.on("line", line => {
          const req = JSON.parse(line);
          if (req.method === "snapshot") { pending = req.id; return; }
          if (req.method === "abort" && pending) {
            send({id:pending, ok:false, error:{code:"ABORTED",message:"Stopped",retryable:false,inspectBeforeRetry:true}});
            pending = null;
          }
          send({id:req.id,ok:true,result:{method:req.method,owner:process.argv.slice(1)}});
          if (req.method === "shutdown") lines.close();
        });
      `;
      return original.spawn(file, ["-e", script, "--", ...args], options);
    },
  };
});

const helperOptions = { platform: "win32", arch: "x64", binaryPath: process.execPath } as const;
let helper: WindowsComputerUseHelper;
afterEach(async () => {
  await helper?.stop();
});

describe("Windows inspection helper", () => {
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

  const liveBinary = resolveWindowsHelperBinaryPath({});
  const live = process.platform === "win32" && process.arch === "x64" && liveBinary !== null;
  it.skipIf(!live)(
    "keeps the same native worker and its window mappings across idle aborts",
    async () => {
      helper = new WindowsComputerUseHelper({
        binaryPath: liveBinary!,
        hasActiveNativeGrants: () => true,
      });
      expect((await helper.call("probe")).ok).toBe(true);
      // The broker can also own a console host. Only compare the inspection worker.
      const workerPid = () =>
        execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `(Get-CimInstance Win32_Process -Filter "ParentProcessId = ${helper.getPid()} AND Name = 'threadlines-computer-use.exe'").ProcessId`,
          ],
          { encoding: "utf8", windowsHide: true, timeout: 10_000 },
        ).trim();
      const before = workerPid();
      expect(before).toMatch(/^\d+$/u);
      expect(await helper.call("abort")).toMatchObject({ ok: true });
      expect((await helper.call("probe")).ok).toBe(true);
      expect(workerPid()).toBe(before);
    },
    30_000,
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
      expect(probe).toMatchObject({ ok: true, result: { readOnly: true, accessibility: "ready" } });
      expect(await helper.call("snapshot", false)).toMatchObject({
        ok: false,
        error: { code: "INVALID_REQUEST" },
      });
      expect(await helper.call("snapshot", { ocr: true })).toMatchObject({
        ok: false,
        error: { code: "OCR_UNAVAILABLE" },
      });
      await helper.abortInFlight();
      expect((await helper.call("probe")).ok).toBe(true);
      expect((await helper.call("shutdown")).ok).toBe(true);
      await vi.waitFor(() => expect(helper.isRunning()).toBe(false));
    },
    30000,
  );
});
