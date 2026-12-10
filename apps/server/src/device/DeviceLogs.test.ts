import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { type DeviceId, type DeviceSummary } from "@threadlines/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ProcessRunner, layer as ProcessRunnerLayer } from "../processRunner.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import type { DeviceHostReady, DeviceRunResult } from "./DeviceHost.ts";
import { parseIosUnifiedLogNdjson, parseLogcatThreadtime, readDeviceLogs } from "./DeviceLogs.ts";

const ANDROID_DEVICE: DeviceSummary = {
  id: "emulator-5554" as DeviceId,
  platform: "android",
  name: "Pixel 9",
  version: "Android 16",
  booted: true,
  physical: false,
};

const IOS_DEVICE: DeviceSummary = {
  id: "SIM-1" as DeviceId,
  platform: "ios",
  name: "iPhone 17 Pro",
  version: "iOS 27.2",
  booted: true,
  physical: false,
};

function stubHost(
  handler: (
    command: string,
    args: ReadonlyArray<string>,
    options?: {
      readonly timeoutMs?: number;
      readonly stdin?: string;
      readonly maxOutputBytes?: number;
      readonly outputMode?: "error" | "truncate";
    },
  ) => DeviceRunResult,
  options?: { readonly iosForegroundApp?: string | null },
): DeviceHostReady {
  return {
    nodePath: process.execPath,
    hub: { origin: "http://127.0.0.1:1", token: "tok" },
    devices: {
      list: Effect.succeed({ devices: [], detail: undefined, incompletePlatforms: [] }),
      boot: () => Effect.die("unused"),
      attach: () => Effect.void,
      shutdown: () => Effect.void,
      screenshot: () => Effect.die("unused"),
      foregroundApp: () =>
        Effect.succeed(options?.iosForegroundApp ? { id: options.iosForegroundApp } : null),
    },
    run: (command, args, runOptions) => Effect.sync(() => handler(command, args, runOptions)),
    helpers: { serveSimAxSettings: null, serveSimCli: null },
  };
}

describe("DeviceLogs", () => {
  it("parses Android logcat threadtime and drops incomplete trailing lines when truncated", () => {
    const raw = [
      "--------- beginning of main",
      "04-12 14:02:07.123  1200  1200 I ActivityTaskManager: Displayed com.example/.Main",
      "04-12 14:02:07.456  1200  1205 E AndroidRuntime: FATAL EXCEPTION: main",
      "04-12 14:02:08.000  1200  1205 W PartialLineWithoutNewli",
    ].join("\n");

    const parsed = parseLogcatThreadtime(raw, { stdoutTruncated: true });
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toEqual({
      timestamp: "04-12 14:02:07.123",
      level: "info",
      tag: "ActivityTaskManager",
      pid: 1200,
      message: "Displayed com.example/.Main",
    });
    expect(parsed[1]).toEqual({
      timestamp: "04-12 14:02:07.456",
      level: "error",
      tag: "AndroidRuntime",
      pid: 1200,
      message: "FATAL EXCEPTION: main",
    });
  });

  it("parses iOS NDJSON logs and ignores truncated trailing JSON lines", () => {
    const raw = [
      JSON.stringify({
        timestamp: "2026-12-09 10:00:01.000-0500",
        messageType: "Error",
        processID: 441,
        processImagePath: "/Containers/MyApp.app/MyApp",
        subsystem: "com.example.myapp",
        category: "network",
        eventMessage: "Request failed with 500",
      }),
      '{"timestamp":"2026-12-09 10:00:02.000-0500","eventMessag',
    ].join("\n");

    const parsed = parseIosUnifiedLogNdjson(raw, { stdoutTruncated: true });
    expect(parsed).toEqual([
      {
        timestamp: "2026-12-09 10:00:01.000-0500",
        level: "error",
        tag: "com.example.myapp:network",
        pid: 441,
        process: "MyApp",
        message: "Request failed with 500",
      },
    ]);
  });

  it.effect("rejects invalid Android appId before calling adb shell", () =>
    Effect.gen(function* () {
      const seen: Array<ReadonlyArray<string>> = [];
      const host = stubHost((_cmd, args) => {
        seen.push(args);
        return { stdout: "", stderr: "", code: 0 };
      });
      const failed = yield* readDeviceLogs(host, ANDROID_DEVICE, {
        deviceId: ANDROID_DEVICE.id,
        appId: "com.example.app; id",
      }).pipe(Effect.flip);
      expect(failed.reason).toBe("invalid_payload");
      expect(seen).toEqual([]);
    }),
  );

  it.effect(
    "returns empty with filterNote instead of device-wide logs when foregroundOnly finds no foreground app",
    () =>
      Effect.gen(function* () {
        const seen: Array<ReadonlyArray<string>> = [];
        const host = stubHost((_cmd, args) => {
          seen.push(args);
          return { stdout: "WINDOW MANAGER WINDOWS\n", stderr: "", code: 0 };
        });
        const result = yield* readDeviceLogs(host, ANDROID_DEVICE, {
          deviceId: ANDROID_DEVICE.id,
          foregroundOnly: true,
        });
        expect(result.entries).toEqual([]);
        expect(result.foregroundApp).toBeNull();
        expect(result.filterNote).toContain("No foreground app");
        expect(seen.some((args) => args.includes("logcat"))).toBe(false);
      }),
  );

  it.effect(
    "returns empty with filterNote instead of substring fallback when target Android app is not running",
    () =>
      Effect.gen(function* () {
        const seen: Array<ReadonlyArray<string>> = [];
        const host = stubHost((_cmd, args) => {
          seen.push(args);
          if (args.includes("dumpsys")) {
            return {
              stdout: "mCurrentFocus=Window{123 u0 com.example.other/com.example.other.Main}",
              stderr: "",
              code: 0,
            };
          }
          if (args.includes("pidof")) {
            return { stdout: "", stderr: "", code: 1 };
          }
          return { stdout: "", stderr: "", code: 0 };
        });
        const result = yield* readDeviceLogs(host, ANDROID_DEVICE, {
          deviceId: ANDROID_DEVICE.id,
          appId: "com.example.missing",
        });
        expect(result.entries).toEqual([]);
        expect(result.filterNote).toContain("not currently running");
        expect(seen.some((args) => args.includes("logcat"))).toBe(false);
      }),
  );

  it.effect(
    "escapes Android appId, uses truncate mode, and filters strictly by resolved PIDs",
    () =>
      Effect.gen(function* () {
        const calls: Array<{ args: ReadonlyArray<string>; outputMode: string | undefined }> = [];
        const host = stubHost((_cmd, args, options) => {
          calls.push({ args, outputMode: options?.outputMode });
          if (args.includes("dumpsys")) {
            return {
              stdout: "mCurrentFocus=Window{123 u0 com.example.app/com.example.app.Main}",
              stderr: "",
              code: 0,
            };
          }
          if (args.includes("pidof")) {
            return { stdout: "4001 4002\n", stderr: "", code: 0 };
          }
          if (args.includes("logcat")) {
            return {
              stdout: [
                "04-12 14:02:07.100  9999  9999 E OtherApp: mentions com.example.app",
                "04-12 14:02:07.200  4001  4001 I MyApp: started",
                "04-12 14:02:07.300  4002  4002 E MyApp: worker failed",
                "04-12 14:02:07.400  4002  4002 E MyApp: partial-trun",
              ].join("\n"),
              stderr: "",
              code: 0,
              stdoutTruncated: true,
            };
          }
          return { stdout: "", stderr: "", code: 0 };
        });

        const result = yield* readDeviceLogs(host, ANDROID_DEVICE, {
          deviceId: ANDROID_DEVICE.id,
          foregroundOnly: true,
          level: "warn",
        });

        const logcatCall = calls.find((call) => call.args.includes("logcat"));
        expect(logcatCall?.outputMode).toBe("truncate");
        expect(result.truncated).toBe(true);
        expect(result.foregroundApp).toEqual({ id: "com.example.app" });
        expect(result.entries).toHaveLength(1);
        expect(result.entries[0]).toMatchObject({
          pid: 4002,
          level: "error",
          message: "worker failed",
        });
      }),
  );

  it.effect(
    "reads iOS simulator logs with bounded truncate mode and foreground app predicate",
    () =>
      Effect.gen(function* () {
        const seen: Array<{
          command: string;
          args: ReadonlyArray<string>;
          outputMode?: string | undefined;
        }> = [];
        const host = stubHost(
          (command, args, options) => {
            seen.push({ command, args, outputMode: options?.outputMode });
            if (args.includes("get_app_container")) {
              return {
                stdout: "/Users/me/Library/Developer/CoreSimulator/MyDemo.app\n",
                stderr: "",
                code: 0,
              };
            }
            if (args.includes("log")) {
              return {
                stdout:
                  JSON.stringify({
                    timestamp: "2026-12-09 10:00:01.000-0500",
                    messageType: "Fault",
                    processID: 88,
                    processImagePath: "/Containers/MyDemo.app/MyDemo",
                    subsystem: "com.example.demo",
                    eventMessage: "Crash detected",
                  }) + "\n",
                stderr: "",
                code: 0,
                stdoutTruncated: true,
              };
            }
            return { stdout: "", stderr: "", code: 0 };
          },
          { iosForegroundApp: "com.example.demo" },
        );

        const result = yield* readDeviceLogs(host, IOS_DEVICE, {
          deviceId: IOS_DEVICE.id,
          foregroundOnly: true,
          sinceSeconds: 60,
        });

        const logCall = seen.find((entry) => entry.args.includes("log"));
        expect(logCall?.outputMode).toBe("truncate");
        expect(logCall?.args).toContain("--predicate");
        const predicate = logCall?.args[logCall.args.indexOf("--predicate") + 1];
        expect(predicate).toContain('process ==[c] "MyDemo"');
        expect(predicate).toContain(
          '(subsystem ==[c] "com.example.demo" OR subsystem BEGINSWITH[c] "com.example.demo.")',
        );
        expect(result.source).toBe("simctl");
        expect(result.truncated).toBe(true);
        expect(result.entries).toHaveLength(1);
        expect(result.entries[0]?.message).toBe("Crash detected");
      }),
  );

  it.effect(
    "returns empty with filterNote on iOS when foregroundOnly is set and no foreground app is active",
    () =>
      Effect.gen(function* () {
        const seen: Array<ReadonlyArray<string>> = [];
        const host = stubHost(
          (_cmd, args) => {
            seen.push(args);
            return { stdout: "", stderr: "", code: 0 };
          },
          { iosForegroundApp: null },
        );
        const result = yield* readDeviceLogs(host, IOS_DEVICE, {
          deviceId: IOS_DEVICE.id,
          foregroundOnly: true,
        });
        expect(result.entries).toEqual([]);
        expect(result.filterNote).toContain("No foreground app");
        expect(seen).toEqual([]);
      }),
  );

  it.effect(
    "returns empty when foregroundOnly is true and appId does not match the foreground app on Android or iOS",
    () =>
      Effect.gen(function* () {
        const androidSeen: Array<ReadonlyArray<string>> = [];
        const androidHost = stubHost((_cmd, args) => {
          androidSeen.push(args);
          if (args.includes("dumpsys")) {
            return {
              stdout: "mCurrentFocus=Window{123 u0 com.example.front/com.example.front.Main}",
              stderr: "",
              code: 0,
            };
          }
          return { stdout: "", stderr: "", code: 0 };
        });
        const androidRes = yield* readDeviceLogs(androidHost, ANDROID_DEVICE, {
          deviceId: ANDROID_DEVICE.id,
          foregroundOnly: true,
          appId: "com.example.background",
        });
        expect(androidRes.entries).toEqual([]);
        expect(androidRes.filterNote).toContain("is not in the foreground");
        expect(androidSeen.some((args) => args.includes("logcat"))).toBe(false);

        const iosSeen: Array<ReadonlyArray<string>> = [];
        const iosHost = stubHost(
          (_cmd, args) => {
            iosSeen.push(args);
            return { stdout: "", stderr: "", code: 0 };
          },
          { iosForegroundApp: "com.example.front" },
        );
        const iosRes = yield* readDeviceLogs(iosHost, IOS_DEVICE, {
          deviceId: IOS_DEVICE.id,
          foregroundOnly: true,
          appId: "com.example.background",
        });
        expect(iosRes.entries).toEqual([]);
        expect(iosRes.filterNote).toContain("is not in the foreground");
        expect(iosSeen).toEqual([]);
      }),
  );

  it.live(
    "retains complete parsed records and reports truncated:true when real subprocess output exceeds maxOutputBytes",
    () =>
      Effect.gen(function* () {
        const runner = yield* ProcessRunner;
        // Spawns a real Node child emitting ~4 KB of NDJSON, capped to 1024 bytes in truncate mode.
        const res = yield* runner.run({
          command: process.execPath,
          args: [
            "-e",
            `for (let i = 0; i < 40; i++) console.log(JSON.stringify({ timestamp: "2026-12-09 10:00:00.000", messageType: "Error", processID: 12, processImagePath: "/App/Demo", subsystem: "com.demo", eventMessage: "line-" + i + "-" + "x".repeat(60) }));`,
          ],
          timeout: Duration.seconds(5),
          timeoutBehavior: "timedOutResult",
          maxOutputBytes: 1024,
          outputMode: "truncate",
        });
        expect(res.code).toBe(0);
        expect(res.stdoutTruncated).toBe(true);
        const parsed = parseIosUnifiedLogNdjson(res.stdout, {
          stdoutTruncated: res.stdoutTruncated,
        });
        expect(parsed.length).toBeGreaterThan(0);
        expect(parsed[0]?.message).toContain("line-0-");
        // Every retained entry is a complete valid record (partial trailing JSON was discarded).
        for (const entry of parsed) {
          expect(entry.message.endsWith("x".repeat(60))).toBe(true);
        }
      }).pipe(
        Effect.provide(
          ProcessRunnerLayer.pipe(
            Layer.provide(NodeServices.layer),
            Layer.provide(Layer.mock(ServerSettingsService)({})),
          ),
        ),
      ),
  );
});
