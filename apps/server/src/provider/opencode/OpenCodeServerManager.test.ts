import * as NodeFS from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { makeOpenCodeServerManager } from "./OpenCodeServerManager.ts";

const FAKE_OPENCODE_SCRIPT = `
import * as fs from "node:fs";
import * as http from "node:http";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("opencode v2.5.1\\n");
  process.exit(0);
}

fs.writeFileSync(fileURLToPath(new URL("started-in", import.meta.url)), process.cwd());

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
    const keepalive = setInterval(() => {
      if (!res.writableEnded) res.write(": keepalive\\n\\n");
    }, 5_000);
    req.on("close", () => clearInterval(keepalive));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ data: [] }));
});

server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + port }) + "\\n");
});

process.stdin.resume();
process.stdin.on("end", () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
});
`;

async function writeFakeOpenCodeBinary(dir: string): Promise<string> {
  const scriptPath = NodePath.join(dir, "fake-opencode.mjs");
  await NodeFS.writeFile(scriptPath, FAKE_OPENCODE_SCRIPT, "utf8");
  if (process.platform === "win32") {
    const cmdPath = NodePath.join(dir, "fake-opencode.cmd");
    await NodeFS.writeFile(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
    return cmdPath;
  }
  const binPath = NodePath.join(dir, "fake-opencode");
  await NodeFS.writeFile(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, {
    encoding: "utf8",
    mode: 0o755,
  });
  return binPath;
}

describe("OpenCodeServerManager idle shutdown and probe lifecycle", () => {
  it.live(
    "stops a probe-only server immediately when keepWarm is false and respawns cleanly for real work",
    () =>
      Effect.gen(function* () {
        const tmpDir = yield* Effect.acquireRelease(
          Effect.promise(() => NodeFS.mkdtemp(NodePath.join(NodeOS.tmpdir(), "oc-mgr-probe-"))),
          (dir) =>
            Effect.promise(() => NodeFS.rm(dir, { recursive: true, force: true })).pipe(
              Effect.ignore,
            ),
        );
        const binaryPath = yield* Effect.promise(() => writeFakeOpenCodeBinary(tmpDir));
        const manager = yield* makeOpenCodeServerManager({
          binaryPath,
          environment: process.env,
          cwd: tmpDir,
          idleTtl: Duration.seconds(30),
        });

        const probeServer = yield* manager.withServer(({ server }) => Effect.succeed(server), {
          keepWarm: false,
        });
        const startedIn = yield* Effect.promise(() =>
          NodeFS.readFile(NodePath.join(tmpDir, "started-in"), "utf8"),
        );
        expect(startedIn).toBe(yield* Effect.promise(() => NodeFS.realpath(tmpDir)));
        expect(probeServer.version).toBe("2.5.1");
        expect(probeServer.pid).not.toBeNull();

        // Stopped right after the probe finished instead of sitting idle for 30s.
        expect(yield* manager.running).toBeUndefined();
        yield* probeServer.exited.pipe(Effect.timeout(Duration.seconds(5)));

        // A real warm-up call starts generation 2 and keeps it running.
        const warmServer = yield* manager.withServer(({ server }) => Effect.succeed(server));
        expect(warmServer.pid).not.toBe(probeServer.pid);
        expect((yield* manager.running)?.pid).toBe(warmServer.pid);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "keeps a warmed or leased server alive for idleTtl and does not extend its deadline on keepWarm: false probes",
    () =>
      Effect.gen(function* () {
        const tmpDir = yield* Effect.acquireRelease(
          Effect.promise(() => NodeFS.mkdtemp(NodePath.join(NodeOS.tmpdir(), "oc-mgr-idle-"))),
          (dir) =>
            Effect.promise(() => NodeFS.rm(dir, { recursive: true, force: true })).pipe(
              Effect.ignore,
            ),
        );
        const binaryPath = yield* Effect.promise(() => writeFakeOpenCodeBinary(tmpDir));
        const manager = yield* makeOpenCodeServerManager({
          binaryPath,
          environment: process.env,
          idleTtl: Duration.millis(250),
        });

        // 1. Active session lease prevents idle stop past idleTtl.
        const sessionScope = yield* Scope.make();
        yield* manager.lease.pipe(Effect.provideService(Scope.Scope, sessionScope));
        const firstActive = yield* manager.server;
        yield* Effect.sleep(Duration.millis(350));
        expect((yield* manager.running)?.pid).toBe(firstActive.server.pid);

        // 2. Releasing the lease starts the 250ms idle countdown.
        const goneFiber = yield* manager.signals.pipe(
          Stream.filter((signal) => signal._tag === "ServerGone"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* Scope.close(sessionScope, Exit.void);
        expect((yield* manager.running)?.pid).toBe(firstActive.server.pid);

        // 3. A background status check halfway through must NOT reset the 250ms timer.
        yield* Effect.sleep(Duration.millis(120));
        const probedPid = yield* manager.withServer(({ server }) => Effect.succeed(server.pid), {
          keepWarm: false,
        });
        expect(probedPid).toBe(firstActive.server.pid);

        // Should still expire on the original ~250ms schedule (~130ms remaining), well before +250ms.
        yield* Effect.sleep(Duration.millis(200));
        expect(yield* manager.running).toBeUndefined();
        const [gone] = yield* Fiber.join(goneFiber);
        expect(gone).toMatchObject({ _tag: "ServerGone", unexpected: false });
        yield* firstActive.server.exited.pipe(Effect.timeout(Duration.seconds(5)));

        // 4. Subsequent session cleanly starts generation 2.
        const secondActive = yield* manager.withServer((active) => Effect.succeed(active));
        expect(secondActive.generation).toBe(firstActive.generation + 1);
        expect(secondActive.server.pid).not.toBe(firstActive.server.pid);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("promotes a probe-started server to warm when a keepWarm call runs concurrently", () =>
    Effect.gen(function* () {
      const tmpDir = yield* Effect.acquireRelease(
        Effect.promise(() => NodeFS.mkdtemp(NodePath.join(NodeOS.tmpdir(), "oc-mgr-promote-"))),
        (dir) =>
          Effect.promise(() => NodeFS.rm(dir, { recursive: true, force: true })).pipe(
            Effect.ignore,
          ),
      );
      const binaryPath = yield* Effect.promise(() => writeFakeOpenCodeBinary(tmpDir));
      const manager = yield* makeOpenCodeServerManager({
        binaryPath,
        environment: process.env,
        idleTtl: Duration.millis(250),
      });

      const serverPid = yield* manager.withServer(
        ({ server }) =>
          Effect.gen(function* () {
            // Warm-up arrives while boot probe is still in flight.
            yield* manager.withServer(() => Effect.void);
            return server.pid;
          }),
        { keepWarm: false },
      );

      // Promoted to warm: stays running right after probe finishes, then stops after idleTtl.
      expect((yield* manager.running)?.pid).toBe(serverPid);
      yield* Effect.sleep(Duration.millis(350));
      expect(yield* manager.running).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "anchors idle cooldown when the last work lease releases even if a keepWarm: false probe overlaps",
    () =>
      Effect.gen(function* () {
        const tmpDir = yield* Effect.acquireRelease(
          Effect.promise(() => NodeFS.mkdtemp(NodePath.join(NodeOS.tmpdir(), "oc-mgr-overlap-"))),
          (dir) =>
            Effect.promise(() => NodeFS.rm(dir, { recursive: true, force: true })).pipe(
              Effect.ignore,
            ),
        );
        const binaryPath = yield* Effect.promise(() => writeFakeOpenCodeBinary(tmpDir));
        const manager = yield* makeOpenCodeServerManager({
          binaryPath,
          environment: process.env,
          idleTtl: Duration.millis(180),
        });

        const sessionScope = yield* Scope.make();
        yield* manager.lease.pipe(Effect.provideService(Scope.Scope, sessionScope));
        yield* manager.server;

        yield* manager.withServer(
          () =>
            Effect.gen(function* () {
              yield* Scope.close(sessionScope, Exit.void);
              yield* Effect.sleep(Duration.millis(220));
              expect(yield* manager.running).toBeDefined();
            }),
          { keepWarm: false },
        );

        // Deadline expired while the overlapping probe ran, so it stops right on probe exit.
        expect(yield* manager.running).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
