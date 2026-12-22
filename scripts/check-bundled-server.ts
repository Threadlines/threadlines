// @effect-diagnostics globalConsole:off globalDate:off globalTimers:off globalFetch:off nodeBuiltinImport:off
/**
 * Starts the bundled server the way the Windows app ships it: in a folder
 * whose node_modules holds only the packages installed beside it. Fails when
 * the server does not answer, for example because a library misbehaves once it
 * is bundled. (The build itself fails on an import that nothing would provide.)
 *
 * Run after `vp run --filter @threadlines/server build:bundle`:
 *
 *   node scripts/check-bundled-server.ts
 */
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { DEFAULT_SERVER_SETTINGS } from "@threadlines/contracts/settings";

import serverPackageJson from "../apps/server/package.json" with { type: "json" };
import { BUNDLED_SERVER_DIST_DIR, desktopServerDependencies } from "./lib/server-bundles.ts";

const START_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 2_000;
const STOP_TIMEOUT_MS = 10_000;

const serverDir = join(import.meta.dirname, "..", "apps", "server");

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() =>
        address !== null && typeof address === "object"
          ? resolve(address.port)
          : reject(new Error("no free port")),
      );
    });
  });
}

/** Lays out the server and its installed packages as the Windows app does. */
function stageApp(appDir: string): ReadonlyArray<string> {
  cpSync(join(serverDir, BUNDLED_SERVER_DIST_DIR), join(appDir, "dist"), { recursive: true });
  const installed = Object.keys(
    desktopServerDependencies(serverPackageJson.dependencies, { bundledServer: true }),
  );
  for (const name of installed) {
    const target = join(appDir, "node_modules", name);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(realpathSync(join(serverDir, "node_modules", name)), target, { recursive: true });
  }
  return installed;
}

/**
 * Turns every agent off, so a run on a developer's computer never starts one
 * that is signed in there and then stops it halfway.
 */
function writeSettings(home: string): void {
  const agents = Object.keys(DEFAULT_SERVER_SETTINGS.providers);
  mkdirSync(join(home, "userdata"), { recursive: true });
  writeFileSync(
    join(home, "userdata", "settings.json"),
    JSON.stringify({
      providers: Object.fromEntries(agents.map((agent) => [agent, { enabled: false }])),
    }),
  );
}

/** The caller's environment without what would point the server at another home or a dev build. */
function serverEnvironment(home: string): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => !/^(THREADLINES|BADCODE|T3CODE|VITE)_/i.test(name),
      ),
    ),
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: join(home, "claude"),
    THREADLINES_TELEMETRY_ENABLED: "false",
  };
}

async function startAndWait(root: string): Promise<{
  readonly answered: boolean;
  readonly elapsedMs: number;
  readonly output: string;
}> {
  const home = join(root, "home");
  writeSettings(home);
  const port = await findFreePort();
  const startedAt = performance.now();
  const child = spawn(
    process.execPath,
    [
      join(root, "app", "dist", "bin.mjs"),
      "--no-browser",
      "--host=127.0.0.1",
      `--port=${port}`,
      `--base-dir=${home}`,
    ],
    { cwd: root, env: serverEnvironment(home), stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const exit = new Promise((resolve) => child.once("exit", resolve));
  const isRunning = () => child.exitCode === null && child.signalCode === null;

  let answered = false;
  while (!answered && isRunning() && performance.now() - startedAt < START_TIMEOUT_MS) {
    answered = await fetch(`http://127.0.0.1:${port}/.well-known/threadlines/environment`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }).then(
      (response) => response.ok,
      () => false,
    );
    if (!answered) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const elapsedMs = Math.round(performance.now() - startedAt);

  if (isRunning()) {
    child.kill();
    const forceStop = setTimeout(() => child.kill("SIGKILL"), STOP_TIMEOUT_MS);
    await exit;
    clearTimeout(forceStop);
  }
  return { answered, elapsedMs, output };
}

const root = realpathSync(mkdtempSync(join(tmpdir(), "threadlines-bundled-server-")));
try {
  const installed = stageApp(join(root, "app"));
  const { answered, elapsedMs, output } = await startAndWait(root);
  if (answered) {
    console.log(
      `check-bundled-server: OK. Answered after ${elapsedMs} ms with only ${installed.join(", ")} installed.`,
    );
  } else {
    console.error(
      `check-bundled-server: FAIL. No answer after ${elapsedMs} ms. Server output:\n${output}`,
    );
    process.exitCode = 1;
  }
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
