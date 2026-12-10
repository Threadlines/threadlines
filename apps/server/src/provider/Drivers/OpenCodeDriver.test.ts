import * as NodeFS from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId, type ServerProvider, ThreadId } from "@threadlines/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";

import { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { NoOpProviderEventLoggers, ProviderEventLoggers } from "../Layers/ProviderEventLoggers.ts";
import {
  earliestUsageResetMs,
  isOpenCodeUsageRefreshDue,
  OpenCodeDriver,
} from "./OpenCodeDriver.ts";

const FAKE_OPENCODE_DRIVER_SCRIPT = `
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";

const logFile = process.env.FAKE_OPENCODE_LOG;
const dataDir = path.join(process.env.XDG_DATA_HOME, "opencode");
const dbFile = path.join(dataDir, "opencode.db");
const walFile = path.join(dataDir, "opencode.db-wal");
const log = (entry) => {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n");
};

const args = process.argv.slice(2);
if (args.includes("--version")) {
  log({ cmd: "version" });
  process.stdout.write("opencode v2.5.1\\n");
  process.exit(0);
}

log({ cmd: "serve", pid: process.pid });
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(dbFile, "db-boot-" + Date.now());
fs.writeFileSync(walFile, "wal-boot-" + Date.now());

const sseClients = new Set();
const broadcast = (event) => {
  const frame = "data: " + JSON.stringify(event) + "\\n\\n";
  for (const res of sseClients) {
    if (!res.writableEnded) res.write(frame);
  }
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/api/info") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ version: "2.5.1", pid: process.pid }));
    return;
  }
  if (url.pathname === "/api/event") {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.write('data: {"type":"server.connected"}\\n\\n');
    sseClients.add(res);
    req.on("close", () => sseClients.delete(res));
    return;
  }
  if (url.pathname === "/api/model") {
    // Simulate OpenCode's initial directory boot emitting provider.updated + model.updated
    // and writing to the WAL during catalog loading.
    fs.writeFileSync(walFile, "wal-model-" + Date.now());
    broadcast({ type: "provider.updated", location: { directory: process.cwd() } });
    broadcast({ type: "model.updated", location: { directory: process.cwd() } });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      data: [
        {
          id: "sonnet-4",
          providerID: "anthropic",
          name: "Claude Sonnet 4",
          enabled: true,
          status: "active",
          cost: [{ input: 3, output: 15 }],
          limit: { context: 200000 },
          variants: [],
        },
      ],
    }));
    return;
  }
  if (url.pathname === "/api/provider") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "anthropic", name: "Anthropic" }] }));
    return;
  }
  if (url.pathname === "/api/agent") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "build", name: "build" }] }));
    return;
  }
  if (url.pathname === "/api/command" || url.pathname === "/api/skill") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [] }));
    return;
  }
  if (url.pathname === "/api/experimental/usage/limits") {
    // Return a past rolling reset timestamp to verify it doesn't spin checks.
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      data: {
        go: {
          rolling: { percent: 0, limited: false, resetsAt: Math.floor((Date.now() - 60_000) / 1000) },
        },
      },
    }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ data: null }));
});

server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + port }) + "\\n");
});

process.stdin.resume();
process.stdin.on("end", () => {
  // Simulate SQLite WAL checkpoint + removal on clean exit.
  fs.writeFileSync(dbFile, "db-checkpoint-" + Date.now());
  try { fs.unlinkSync(walFile); } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
});
`;

async function writeFakeOpenCodeCli(dir: string): Promise<string> {
  const scriptPath = NodePath.join(dir, "fake-opencode-driver.mjs");
  await NodeFS.writeFile(scriptPath, FAKE_OPENCODE_DRIVER_SCRIPT, "utf8");
  if (process.platform === "win32") {
    const cmdPath = NodePath.join(dir, "fake-opencode-driver.cmd");
    await NodeFS.writeFile(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
    return cmdPath;
  }
  const binPath = NodePath.join(dir, "fake-opencode-driver");
  await NodeFS.writeFile(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, {
    encoding: "utf8",
    mode: 0o755,
  });
  return binPath;
}

const TestHttpClientLive = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ version: "2.5.1" }))),
  ),
);

describe("OpenCodeDriver idle shutdown and warm-up", () => {
  it("earliestUsageResetMs ignores already-past reset timestamps and picks the earliest future reset", () => {
    const nowMs = 1_700_000_000_000;
    const pastSec = Math.floor((nowMs - 60_000) / 1000);
    const futureSoonSec = Math.floor((nowMs + 300_000) / 1000);
    const futureLaterSec = Math.floor((nowMs + 900_000) / 1000);

    const onlyPast: ServerProvider["accountUsage"] = {
      source: "grok-billing",
      checkedAt: new Date(nowMs).toISOString(),
      primaryLimitId: "opencode",
      limits: [
        {
          limitId: "opencode",
          limitName: "OpenCode Go",
          primary: {
            usedPercent: 0,
            remainingPercent: 100,
            resetsAt: pastSec,
            checkedAt: new Date(nowMs).toISOString(),
          },
        },
      ],
    };
    expect(earliestUsageResetMs(onlyPast, nowMs)).toBeUndefined();

    const mixed: ServerProvider["accountUsage"] = {
      source: "grok-billing",
      checkedAt: new Date(nowMs).toISOString(),
      primaryLimitId: "opencode",
      limits: [
        {
          limitId: "opencode",
          limitName: "OpenCode Go",
          primary: {
            usedPercent: 0,
            remainingPercent: 100,
            resetsAt: pastSec,
            checkedAt: new Date(nowMs).toISOString(),
          },
          secondary: {
            usedPercent: 50,
            remainingPercent: 50,
            resetsAt: futureLaterSec,
            checkedAt: new Date(nowMs).toISOString(),
          },
          individualLimit: {
            limit: "$10.00",
            used: "$2.00",
            remainingPercent: 80,
            resetsAt: futureSoonSec,
          },
        },
      ],
    };
    expect(earliestUsageResetMs(mixed, nowMs)).toBe(futureSoonSec * 1000);
  });

  it("isOpenCodeUsageRefreshDue retries once on failure then stops for non-metered accounts and backs off to 30m for metered accounts", () => {
    const t0 = 1_700_000_000_000;
    const fiveMin = 5 * 60 * 1000;
    const thirtyMin = 30 * 60 * 1000;

    // First transient failure retries on the next 5-minute tick.
    expect(
      isOpenCodeUsageRefreshDue(
        {
          checkedAtMs: t0,
          earliestResetMs: undefined,
          hasAccountUsage: false,
          usageLimitsFailed: true,
          consecutiveUsageLimitFailures: 1,
        },
        t0 + fiveMin,
      ),
    ).toBe(true);

    // Without observed usage meters, stop scheduled retries after 2 consecutive failures.
    expect(
      isOpenCodeUsageRefreshDue(
        {
          checkedAtMs: t0,
          earliestResetMs: undefined,
          hasAccountUsage: false,
          usageLimitsFailed: true,
          consecutiveUsageLimitFailures: 2,
        },
        t0 + thirtyMin,
      ),
    ).toBe(false);

    // Metered accounts still back off to 30 minutes on repeated failure.
    expect(
      isOpenCodeUsageRefreshDue(
        {
          checkedAtMs: t0,
          earliestResetMs: undefined,
          hasAccountUsage: true,
          usageLimitsFailed: true,
          consecutiveUsageLimitFailures: 2,
        },
        t0 + fiveMin,
      ),
    ).toBe(false);
    expect(
      isOpenCodeUsageRefreshDue(
        {
          checkedAtMs: t0,
          earliestResetMs: undefined,
          hasAccountUsage: true,
          usageLimitsFailed: true,
          consecutiveUsageLimitFailures: 2,
        },
        t0 + thirtyMin,
      ),
    ).toBe(true);

    // Active accountUsage refreshes when its future reset arrives or after 30 minutes.
    expect(
      isOpenCodeUsageRefreshDue(
        {
          checkedAtMs: t0,
          earliestResetMs: t0 + 2 * fiveMin,
          hasAccountUsage: true,
          usageLimitsFailed: false,
          consecutiveUsageLimitFailures: 0,
        },
        t0 + fiveMin,
      ),
    ).toBe(false);
    expect(
      isOpenCodeUsageRefreshDue(
        {
          checkedAtMs: t0,
          earliestResetMs: t0 + 2 * fiveMin,
          hasAccountUsage: true,
          usageLimitsFailed: false,
          consecutiveUsageLimitFailures: 0,
        },
        t0 + 2 * fiveMin,
      ),
    ).toBe(true);
  });

  it.live(
    "stops opencode serve right after boot probe, ignores boot SSE bursts, and warms on warmUpStandby",
    () =>
      Effect.gen(function* () {
        const tmpDir = yield* Effect.acquireRelease(
          Effect.promise(() => NodeFS.mkdtemp(NodePath.join(NodeOS.tmpdir(), "oc-driver-"))),
          (dir) =>
            Effect.promise(() => NodeFS.rm(dir, { recursive: true, force: true })).pipe(
              Effect.ignore,
            ),
        );
        const binaryPath = yield* Effect.promise(() => writeFakeOpenCodeCli(tmpDir));
        const logFile = NodePath.join(tmpDir, "invocations.ndjson");
        const xdgData = NodePath.join(tmpDir, "data");
        const xdgConfig = NodePath.join(tmpDir, "config");

        const envLayer = ServerConfig.layerTest(tmpDir, { prefix: "oc-driver-state-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
          Layer.provideMerge(TestHttpClientLive),
          Layer.provideMerge(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
          Layer.provideMerge(ServerSettingsService.layerTest()),
        );

        yield* Effect.gen(function* () {
          const instance = yield* OpenCodeDriver.create({
            instanceId: ProviderInstanceId.make("opencode"),
            displayName: "OpenCode",
            accentColor: undefined,
            environment: [
              { name: "FAKE_OPENCODE_LOG", value: logFile, sensitive: false },
              { name: "XDG_DATA_HOME", value: xdgData, sensitive: false },
              { name: "XDG_CONFIG_HOME", value: xdgConfig, sensitive: false },
              { name: "HOME", value: tmpDir, sensitive: false },
            ],
            enabled: true,
            config: {
              enabled: true,
              binaryPath,
              serverUrl: "",
              serverPassword: "",
              accountFolder: "",
              customModels: [],
            },
          });

          // Wait for boot probe to complete.
          const deadline = Date.now() + 10_000;
          let snap = yield* instance.snapshot.getSnapshot;
          while (snap.status !== "ready" && Date.now() < deadline) {
            yield* Effect.sleep(Duration.millis(50));
            snap = yield* instance.snapshot.getSnapshot;
          }
          expect(snap.status).toBe("ready");
          expect(snap.models.some((model) => model.slug === "anthropic/sonnet-4")).toBe(true);

          // Wait past CATALOG_REFRESH_DEBOUNCE (250ms) to verify boot SSE events do NOT
          // trigger a second check or respawn opencode serve.
          yield* Effect.sleep(Duration.millis(450));

          expect(yield* instance.adapter.listProcesses!()).toEqual([]);
          const logLines = (yield* Effect.promise(() => NodeFS.readFile(logFile, "utf8")))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as { cmd: string });
          expect(logLines.filter((entry) => entry.cmd === "serve")).toHaveLength(1);
          expect(logLines.filter((entry) => entry.cmd === "version")).toHaveLength(1);

          // warmUpStandby starts opencode serve and keeps it warm for fast first-turn response.
          yield* instance.adapter.warmUpStandby!({
            threadId: ThreadId.make("thread-warmup"),
            cwd: tmpDir,
            runtimeMode: "auto",
          });
          const warmedProcesses = yield* instance.adapter.listProcesses!();
          expect(warmedProcesses).toHaveLength(1);
          expect(warmedProcesses[0]?.kind).toBe("shared");
        }).pipe(Effect.scoped, Effect.provide(envLayer));
      }),
  );
});
