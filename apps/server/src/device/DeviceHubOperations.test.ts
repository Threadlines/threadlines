import * as Http from "node:http";
import type { AddressInfo } from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { FetchHttpClient, HttpClient } from "effect/http";

import {
  makeDeviceHubOperations,
  makeDeviceModelCache,
  makeHostDeviceOperations,
} from "./DeviceHubOperations.ts";

/** A stand-in hub answering the two listings with fixed JSON. */
const startFakeHub = (routes: Record<string, unknown>) =>
  Effect.acquireRelease(
    Effect.callback<{ origin: string; close: () => void }>((resume) => {
      const server = Http.createServer((request, response) => {
        const body = routes[request.url ?? ""];
        if (body === undefined) {
          response.writeHead(404).end();
          return;
        }
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
      });
      server.listen(0, "127.0.0.1", () => {
        const { port } = server.address() as AddressInfo;
        resume(Effect.succeed({ origin: `http://127.0.0.1:${port}`, close: () => server.close() }));
      });
    }),
    (hub) => Effect.sync(hub.close),
  );

describe("DeviceHubOperations list", () => {
  it.effect("adds simulators that were never booted, once, from serve-sim's grid", () =>
    Effect.gen(function* () {
      const hub = yield* startFakeHub({
        "/api/devices": {
          simulators: [
            {
              id: "AAAA-1",
              name: "iPhone 17",
              version: "iOS 27.2",
              platform: "ios",
              booted: true,
              physical: false,
            },
          ],
          emulators: [],
        },
        "/vendor/serve-sim/grid/api": {
          devices: [
            { device: "aaaa-1", name: "iPhone 17", runtime: "iOS-27-2", state: "Booted" },
            { device: "BBBB-2", name: "iPhone 17e", runtime: "iOS-27-2", state: "Shutdown" },
            {
              device: "DDDD-4",
              name: "iPhone Duo",
              runtime: "iOS-27-2-iPhone19-4",
              state: "Shutdown",
            },
            { device: "CCCC-3", name: "Apple Watch", runtime: "watchOS-12-0", state: "Shutdown" },
          ],
        },
      });
      const operations = makeDeviceHubOperations({
        origin: hub.origin,
        token: "t",
        modelCache: makeDeviceModelCache(),
        http: yield* HttpClient.HttpClient,
        run: () => Effect.succeed({ code: 0, stdout: "", stderr: "" }),
        platformAvailable: (platform) => Effect.succeed(platform === "ios"),
        scratchDir: "/nonexistent",
      });

      const listed = yield* operations.list;

      expect(listed.devices.map((device) => [device.id, device.version, device.booted])).toEqual([
        ["AAAA-1", "iOS 27.2", true],
        ["BBBB-2", "iOS 27.2", false],
        // A runtime made for one model (the iPhone Duo's) is still iOS 27.2.
        ["DDDD-4", "iOS 27.2", false],
      ]);
    }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)),
  );

  it.effect(
    "names each device's hardware: simctl once per new simulator, AVD profile, phone model",
    () =>
      Effect.gen(function* () {
        const hub = yield* startFakeHub({
          "/api/devices": {
            simulators: [
              {
                id: "aaaa-1",
                name: "My renamed phone",
                version: "iOS 27.2",
                platform: "ios",
                booted: true,
                physical: false,
              },
            ],
            emulators: [
              {
                id: "emulator-5554",
                name: "fold_test",
                version: "Android 16.0",
                platform: "android",
                booted: true,
                physical: false,
              },
              {
                id: "R5CT1234",
                name: "Pixel 8",
                version: "Android 16.0",
                platform: "android",
                booted: true,
                physical: true,
              },
            ],
          },
          "/vendor/serve-sim/grid/api": { devices: [] },
        });
        const commands: Array<string> = [];
        const files: Record<string, string> = {
          "/avd/fold_test.ini": "avd.ini.encoding=UTF-8\npath=/elsewhere/fold_test.avd\n",
          "/elsewhere/fold_test.avd/config.ini":
            "hw.lcd.width = 2208\nhw.device.name = pixel_fold\n",
        };
        // As LocalDeviceHost does: one factory per host, fresh operations on every ready hub.
        const hostOperations = makeHostDeviceOperations({
          http: yield* HttpClient.HttpClient,
          run: (command, args) => {
            commands.push([command, ...args].join(" "));
            if (command === "xcrun") {
              return Effect.succeed({
                code: 0,
                stdout: JSON.stringify({
                  devices: {
                    "com.apple.CoreSimulator.SimRuntime.iOS-27-2": [
                      {
                        udid: "AAAA-1",
                        deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-Duo",
                      },
                    ],
                  },
                }),
                stderr: "",
              });
            }
            if (command === "adb")
              return Effect.succeed({ code: 0, stdout: "Pixel 8\n", stderr: "" });
            return Effect.succeed({ code: 0, stdout: "", stderr: "" });
          },
          platformAvailable: () => Effect.succeed(true),
          scratchDir: "/nonexistent",
          androidAvds: { home: "/avd", readTextFile: (path) => Effect.succeed(files[path]) },
        });

        const first = yield* hostOperations({ origin: hub.origin, token: "t" }).list;
        const second = yield* hostOperations({ origin: hub.origin, token: "t" }).list;

        for (const listed of [first, second]) {
          expect(listed.devices.map((device) => [device.id, device.model])).toEqual([
            ["aaaa-1", "com.apple.CoreSimulator.SimDeviceType.iPhone-Duo"],
            ["emulator-5554", "pixel_fold"],
            ["R5CT1234", "Pixel 8"],
          ]);
        }
        // Device types and phone models are asked for once, not on every listing.
        expect(commands.filter((command) => command.startsWith("xcrun"))).toHaveLength(1);
        expect(commands.filter((command) => command.includes("getprop"))).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)),
  );

  it.live("captures Xcode 26 fallback screenshots via scoped temp file and cleans it up", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const scratchDir = yield* fs.makeTempDirectoryScoped({ prefix: "tl-device-shot-" });
      const hub = yield* startFakeHub({});
      const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
      let capturedFile = "";
      const operations = makeDeviceHubOperations({
        origin: hub.origin,
        token: "t",
        modelCache: makeDeviceModelCache(),
        http: yield* HttpClient.HttpClient,
        fs,
        scratchDir,
        platformAvailable: () => Effect.succeed(true),
        run: (command, args) =>
          Effect.gen(function* () {
            expect(command).toBe("xcrun");
            expect(args.slice(0, 5)).toEqual([
              "simctl",
              "io",
              "SIM-26",
              "screenshot",
              "--type=png",
            ]);
            capturedFile = args[5]!;
            yield* fs.writeFile(capturedFile, payload);
            return { code: 0, stdout: "", stderr: "" };
          }).pipe(Effect.orDie),
      });
      const bytes = yield* operations.screenshot({
        id: "SIM-26",
        name: "iPhone 16",
        version: "iOS 26.1",
        platform: "ios",
        booted: true,
        physical: false,
      });
      expect(bytes).toEqual(payload);
      expect(yield* fs.exists(capturedFile)).toBe(false);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(FetchHttpClient.layer, NodeServices.layer)),
    ),
  );

  it.effect(
    "distinguishes iOS boots Threadlines started from simulators already booted externally",
    () =>
      Effect.gen(function* () {
        const hub = yield* startFakeHub({});
        let alreadyBooted = false;
        const operations = makeDeviceHubOperations({
          origin: hub.origin,
          token: "t",
          modelCache: makeDeviceModelCache(),
          http: yield* HttpClient.HttpClient,
          platformAvailable: () => Effect.succeed(true),
          scratchDir: "/nonexistent",
          run: (command, args) => {
            expect(command).toBe("xcrun");
            expect(args).toEqual(["simctl", "boot", "SIM-1"]);
            return Effect.succeed(
              alreadyBooted
                ? {
                    code: 149,
                    stdout: "",
                    stderr: "Unable to boot device in current state: Booted",
                  }
                : { code: 0, stdout: "", stderr: "" },
            );
          },
        });
        const device = {
          id: "SIM-1",
          name: "iPhone",
          version: "iOS 27.2",
          platform: "ios" as const,
          booted: false,
          physical: false,
        };
        expect(yield* operations.boot(device)).toEqual({
          id: "SIM-1",
          initiatedByThreadlines: true,
        });
        alreadyBooted = true;
        expect(yield* operations.boot(device)).toEqual({
          id: "SIM-1",
          initiatedByThreadlines: false,
        });
      }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)),
  );
});
