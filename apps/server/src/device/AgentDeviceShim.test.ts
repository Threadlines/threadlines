// @effect-diagnostics nodeBuiltinImport:off - runs the generated launcher as a real subprocess.
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeUtil from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  agentDeviceLauncherKey,
  agentDeviceLaunchersDir,
  bindAgentDeviceLauncher,
  pruneAgentDeviceLaunchers,
  refreshAgentDeviceLauncherActivity,
} from "./AgentDeviceShim.ts";
import { agentDeviceConfigPath, writeAgentDeviceConfig } from "./AgentDeviceTarget.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);

/** A loopback port that accepts connections until the scope closes, like the agent-device daemon. */
const listeningPort = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<NodeNet.Server>((resolve) => {
        const server = NodeNet.createServer((socket) => socket.destroy());
        server.listen(0, "127.0.0.1", () => resolve(server));
      }),
  ),
  (server) => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
).pipe(Effect.map((server) => (server.address() as NodeNet.AddressInfo).port));

describe.skipIf(process.platform === "win32")("agent-device launcher", () => {
  it.live(
    "binds one device's flags, refuses override flags, strips Android --serial on cdp, and leaves help alone",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "tl-device-launcher-" });
        const port = yield* listeningPort;
        const entryPath = path.join(dir, "cli.mjs");
        yield* fs.writeFileString(entryPath, "console.log(JSON.stringify(process.argv.slice(2)));");
        const config = agentDeviceConfigPath(path, dir);
        yield* writeAgentDeviceConfig(config, { baseUrl: `http://127.0.0.1:${port}`, token: "t" });
        const target = [
          "--platform",
          "ios",
          "--udid",
          "UDID-1",
          "--config",
          config,
          "--session",
          "tl-a",
        ];
        const command = yield* bindAgentDeviceLauncher({
          stateDir: dir,
          threadId: "thread-1",
          deviceId: "UDID-1",
          node: process.execPath,
          entryPath,
          targetArgs: target,
        });
        expect(command).toBe(
          path.join(agentDeviceLaunchersDir(path, dir), "thread-1", "UDID-1", "agent-device"),
        );
        const launch = (args: ReadonlyArray<string>) =>
          exec(command, [...args]).then((result) => JSON.parse(result.stdout));

        expect(yield* Effect.promise(() => launch(["snapshot", "-i"]))).toEqual([
          "snapshot",
          "-i",
          ...target,
        ]);
        // Override flags are refused so every session stays one Threadlines ends.
        for (const args of [
          ["open", "--session", "mine"],
          ["open", "-s", "mine"],
          ["snapshot", "--udid=OTHER"],
          ["snapshot", "--daemon-base-url", "http://127.0.0.1:9999"],
        ]) {
          yield* Effect.promise(() =>
            expect(launch(args)).rejects.toThrow("bound to one device and its session"),
          );
        }
        // Positional `-h` on text commands is text, not help.
        expect(yield* Effect.promise(() => launch(["fill", "@e5", "-h"]))).toEqual([
          "fill",
          "@e5",
          "-h",
          ...target,
        ]);
        // Android `cdp` strips `--serial` as well as `--platform`/`--config`/`--session`.
        const androidCommand = yield* bindAgentDeviceLauncher({
          stateDir: dir,
          threadId: "thread-1",
          deviceId: "emulator-5554",
          node: process.execPath,
          entryPath,
          targetArgs: [
            "--platform",
            "android",
            "--serial",
            "emulator-5554",
            "--config",
            config,
            "--session",
            "tl-b",
          ],
        });
        const launchAndroid = (args: ReadonlyArray<string>) =>
          exec(androidCommand, [...args]).then((result) => JSON.parse(result.stdout));
        expect(yield* Effect.promise(() => launchAndroid(["cdp", "list"]))).toEqual([
          "cdp",
          "list",
        ]);
        // After `--` everything is text, and bound flags go before it.
        expect(yield* Effect.promise(() => launch(["fill", "@e5", "--", "--help"]))).toEqual([
          "fill",
          "@e5",
          ...target,
          "--",
          "--help",
        ]);
        for (const args of [["help", "gesture"], ["open", "--help"], []]) {
          expect(yield* Effect.promise(() => launch(args))).toEqual(args);
        }
        // Commands that would replace Threadlines' connection are refused.
        yield* Effect.promise(() =>
          expect(launch(["daemon", "stop"])).rejects.toThrow("Threadlines manages this command"),
        );
        // A runtime that moved since device_open names the fix.
        yield* fs.remove(entryPath);
        yield* Effect.promise(() =>
          expect(launch(["snapshot"])).rejects.toThrow("Call device_open again"),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("says the device connection is down before running agent-device", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "tl-device-launcher-" });
      const entryPath = path.join(dir, "cli.mjs");
      yield* fs.writeFileString(entryPath, "process.exit(3);");
      const port = yield* Effect.scoped(listeningPort);
      const config = agentDeviceConfigPath(path, dir);
      yield* writeAgentDeviceConfig(config, { baseUrl: `http://127.0.0.1:${port}`, token: "t" });
      const command = yield* bindAgentDeviceLauncher({
        stateDir: dir,
        threadId: "thread-1",
        deviceId: "UDID-1",
        node: process.execPath,
        entryPath,
        targetArgs: ["--config", config, "--session", "tl-a"],
      });
      yield* Effect.promise(() =>
        expect(exec(command, ["snapshot"])).rejects.toThrow("is not reachable from this shell"),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("removes the launchers of sessions that ended", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "tl-device-launcher-" });
      for (const [threadId, deviceId] of [
        ["thread-1", "UDID-1"],
        ["thread-1", "Pixel 9"],
        ["thread-2", "UDID-1"],
      ] as const) {
        yield* bindAgentDeviceLauncher({
          stateDir: dir,
          threadId,
          deviceId,
          node: process.execPath,
          entryPath: "/missing.mjs",
          targetArgs: [],
        });
      }
      yield* pruneAgentDeviceLaunchers({
        stateDir: dir,
        live: new Set([agentDeviceLauncherKey("thread-1", "Pixel 9")]),
      });
      const root = agentDeviceLaunchersDir(path, dir);
      expect(yield* fs.readDirectory(root)).toEqual(["thread-1"]);
      expect(yield* fs.readDirectory(path.join(root, "thread-1"))).toEqual([
        agentDeviceLauncherKey("thread-1", "Pixel 9").split("/")[1],
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "posts start and end activity to the loopback callback, omits arguments, skips help, and upgrades legacy launchers",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "tl-device-activity-" });
        const daemonPort = yield* listeningPort;
        const entryPath = path.join(dir, "cli.mjs");
        yield* fs.writeFileString(
          entryPath,
          "setTimeout(() => console.log(JSON.stringify(process.argv.slice(2))), 25);",
        );
        const config = agentDeviceConfigPath(path, dir);
        yield* writeAgentDeviceConfig(config, {
          baseUrl: `http://127.0.0.1:${daemonPort}`,
          token: "t",
        });
        const events: Array<{
          readonly auth: string | undefined;
          readonly body: {
            readonly phase: string;
            readonly command: string;
            readonly runId: string;
          };
        }> = [];
        const activityServer = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<NodeHttp.Server>((resolve) => {
                const server = NodeHttp.createServer((req, res) => {
                  const chunks: Array<Buffer> = [];
                  req.on("data", (chunk: Buffer) => chunks.push(chunk));
                  req.on("end", () => {
                    events.push({
                      auth: req.headers.authorization,
                      body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
                    });
                    res.statusCode = 202;
                    res.end();
                  });
                });
                server.listen(0, "127.0.0.1", () => resolve(server));
              }),
          ),
          (server) =>
            Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
        );
        const activityPort = (activityServer.address() as NodeNet.AddressInfo).port;
        const activityUrl = `http://127.0.0.1:${activityPort}/mcp/device/activity`;

        const command = yield* bindAgentDeviceLauncher({
          stateDir: dir,
          threadId: "thread-1",
          deviceId: "UDID-1",
          node: process.execPath,
          entryPath,
          targetArgs: ["--config", config, "--session", "tl-a"],
          activity: { url: activityUrl, token: "secret-token-1" },
        });
        const out = yield* Effect.promise(() =>
          exec(command, ["fill", "@e5", "my-password"]).then((r) => JSON.parse(r.stdout)),
        );
        expect(out.slice(0, 3)).toEqual(["fill", "@e5", "my-password"]);
        expect(events.map((e) => [e.auth, e.body.phase, e.body.command])).toEqual([
          ["Bearer secret-token-1", "start", "fill"],
          ["Bearer secret-token-1", "end", "fill"],
        ]);
        expect(events[0]?.body.runId).toBe(events[1]?.body.runId);
        // Never leaks typed arguments.
        expect(JSON.stringify(events)).not.toContain("my-password");

        // Help skips activity reporting.
        events.length = 0;
        yield* Effect.promise(() => exec(command, ["--help"]));
        expect(events).toEqual([]);

        // Refreshing credentials rotates token and upgrades a pre-activity launcher in place.
        const launcherDir = path.dirname(command);
        const launcherPath = path.join(launcherDir, "agent-device-launcher.mjs");
        const legacySource = [
          `import { spawn } from "node:child_process";`,
          `const entry = ${JSON.stringify(entryPath)};`,
          `const bound = ${JSON.stringify(["--config", config, "--session", "tl-a"])};`,
          `const child = spawn(${JSON.stringify(process.execPath)}, [entry, ...command], { stdio: "inherit" });`,
        ].join("\n");
        yield* fs.writeFileString(launcherPath, legacySource);
        const upgraded = yield* refreshAgentDeviceLauncherActivity({
          stateDir: dir,
          threadId: "thread-1",
          deviceId: "UDID-1",
          activity: { url: activityUrl, token: "secret-token-2" },
        });
        expect(upgraded).toBe(true);
        yield* Effect.promise(() => exec(command, ["press", "@e3"]));
        expect(events.map((e) => [e.auth, e.body.phase, e.body.command])).toEqual([
          ["Bearer secret-token-2", "start", "press"],
          ["Bearer secret-token-2", "end", "press"],
        ]);

        // Rotating activity.json mid-command delivers the end report with the new token and same runId.
        events.length = 0;
        yield* fs.writeFileString(entryPath, "setTimeout(() => process.exit(0), 220);");
        const running = exec(command, ["open", "Settings"]);
        yield* Effect.promise(() => expect.poll(() => events.length).toBeGreaterThanOrEqual(1));
        yield* refreshAgentDeviceLauncherActivity({
          stateDir: dir,
          threadId: "thread-1",
          deviceId: "UDID-1",
          activity: { url: activityUrl, token: "secret-token-3" },
        });
        yield* Effect.promise(() => running);
        expect(events.map((e) => [e.auth, e.body.phase, e.body.command])).toEqual([
          ["Bearer secret-token-2", "start", "open"],
          ["Bearer secret-token-3", "end", "open"],
        ]);
        expect(events[0]?.body.runId).toBe(events[1]?.body.runId);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
