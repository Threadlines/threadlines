// @effect-diagnostics nodeBuiltinImport:off - runs the server as its own process, as the desktop does.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type AddressInfo } from "node:net";
import type { Writable } from "node:stream";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

const TEST_TIMEOUT = 60_000;
const PROVIDERS = [
  "antigravity",
  "claudeAgent",
  "codex",
  "cursor",
  "fx",
  "grok",
  "muse",
  "opencode",
];

let home: string;
let server: ChildProcess | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "threadlines-stdin-end-"));
  mkdirSync(join(home, "userdata"));
  // No agent of the computer running the tests may be started or signed in to.
  writeFileSync(
    join(home, "userdata", "settings.json"),
    JSON.stringify({
      providerInstances: Object.fromEntries(
        PROVIDERS.map((driver) => [driver, { driver, enabled: false }]),
      ),
    }),
  );
});

afterEach(async () => {
  if (server !== undefined && server.exitCode === null && server.signalCode === null) {
    const exited = once(server, "exit");
    server.kill("SIGKILL");
    await exited;
  }
  server = undefined;
  rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

/** A setting in the environment beats the bootstrap, and one could turn on this computer's own Tailscale Serve. */
const environmentWithoutSettings = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(THREADLINES|BADCODE|T3CODE)_/u.test(name)),
  );

/** The bootstrap has to name a port, as the desktop does after its own scan. */
const findFreePort = async () => {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  return port;
};

it(
  "stops cleanly when the desktop that started it is gone",
  async () => {
    const port = await findFreePort();
    const child = spawn(
      process.execPath,
      [join(import.meta.dirname, "bin.ts"), "--bootstrap-fd", "3", "--base-dir", home],
      {
        cwd: home,
        env: { ...environmentWithoutSettings(), THREADLINES_TELEMETRY_ENABLED: "false" },
        stdio: ["pipe", "pipe", "pipe", "pipe"],
      },
    );
    server = child;
    // Nobody reads its output either, so every line it logs from here on fails.
    child.stdout?.destroy();
    child.stderr?.destroy();
    const exited = once(child, "exit");
    (child.stdio[3] as Writable).end(
      `${JSON.stringify({
        mode: "desktop",
        noBrowser: true,
        port,
        threadlinesHome: home,
        host: "127.0.0.1",
        desktopBootstrapToken: "stdin-end-test-token",
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
        stopOnStdinEnd: true,
      })}\n`,
    );
    const runtimeState = join(home, "userdata", "server-runtime.json");
    await vi.waitFor(() => expect(existsSync(runtimeState)).toBe(true), {
      timeout: 40_000,
      interval: 50,
    });

    // What the system does to the pipe when the desktop dies, however it dies.
    child.stdin?.end();

    expect(await exited).toEqual([0, null]);
    expect(existsSync(runtimeState)).toBe(false);
  },
  TEST_TIMEOUT,
);
