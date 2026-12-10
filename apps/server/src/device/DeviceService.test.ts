import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { type DeviceSummary, ThreadId } from "@threadlines/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ServerConfig } from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { agentDeviceSession } from "./AgentDeviceTarget.ts";
import * as DeviceHost from "./DeviceHost.ts";
import * as DeviceService from "./DeviceService.ts";

const threadId = ThreadId.make("thread-devices");
const unused = Effect.die("not used in this test");

/**
 * A host whose one simulator boots when asked, recording the agent sessions it
 * ends and the owned devices it shuts down. With `bootGate`, booting signals
 * `started` and waits for the gate.
 */
const fakeHost = (
  released: Array<string>,
  bootGate?: { readonly started: Deferred.Deferred<void>; readonly gate: Deferred.Deferred<void> },
  readyGate?: { readonly started: Deferred.Deferred<void>; readonly gate: Deferred.Deferred<void> },
  options?: {
    readonly initialBooted?: boolean;
    readonly shutdowns?: Array<{ id: string; bootInstance?: string }>;
    readonly shutdownOutcome?: DeviceHost.OwnedDeviceShutdownOutcome;
    readonly shutdownGate?: {
      readonly started: Deferred.Deferred<void>;
      readonly gate: Deferred.Deferred<void>;
    };
    readonly attachError?: boolean;
    readonly attachGate?: {
      readonly started: Deferred.Deferred<void>;
      readonly gate: Deferred.Deferred<void>;
    };
    readonly bootCalls?: Array<string>;
    readonly liveInstanceOverride?: () => DeviceHost.BootInstanceInspection | undefined;
    readonly screenshotPng?: Uint8Array;
  },
) => {
  let bootCounter = options?.initialBooted ? 1 : 0;
  let liveInstance: string | null = options?.initialBooted ? "ios:100:boot-1" : null;
  const device: { current: DeviceSummary } = {
    current: {
      id: "SIM-1",
      platform: "ios",
      name: "iPhone",
      version: "iOS 27.2",
      booted: options?.initialBooted ?? false,
      physical: false,
    },
  };
  const shutdowns = options?.shutdowns ?? [];
  const ready: DeviceHost.DeviceHostReady = {
    nodePath: process.execPath,
    hub: { origin: "http://127.0.0.1:1", token: "token" },
    devices: {
      list: Effect.sync(() => ({
        devices: [device.current],
        detail: undefined,
        incompletePlatforms: [],
      })),
      boot: (target) =>
        Effect.gen(function* () {
          options?.bootCalls?.push(target.id);
          if (bootGate) {
            yield* Deferred.succeed(bootGate.started, undefined);
            yield* Deferred.await(bootGate.gate);
          }
          bootCounter += 1;
          liveInstance = `ios:${100 + bootCounter}:boot-${bootCounter}`;
          device.current = { ...device.current, booted: true };
          return { id: target.id, initiatedByThreadlines: true };
        }),
      attach: () =>
        options?.attachError
          ? Effect.fail(
              new (class extends Error {
                readonly _tag = "DeviceOperationError" as const;
                readonly operation = "attach";
                readonly reason = "request_failed" as const;
              })("attach failed") as never,
            )
          : options?.attachGate
            ? Deferred.succeed(options.attachGate.started, undefined).pipe(
                Effect.andThen(Deferred.await(options.attachGate.gate)),
              )
            : Effect.void,
      shutdown: (target) =>
        Effect.gen(function* () {
          if (options?.shutdownGate) {
            yield* Deferred.succeed(options.shutdownGate.started, undefined);
            yield* Deferred.await(options.shutdownGate.gate);
          }
          shutdowns.push({ id: target.id });
          liveInstance = null;
          device.current = { ...device.current, booted: false };
        }),
      screenshot: () => (options?.screenshotPng ? Effect.succeed(options.screenshotPng) : unused),
    },
    run: () => Effect.succeed({ stdout: "", stderr: "", code: 0 }),
    helpers: { serveSimAxSettings: null, serveSimCli: null },
  };
  return Layer.mock(DeviceHost.DeviceHost)({
    summary: Effect.succeed({
      platforms: [{ platform: "ios", available: true }],
      hubInstalled: true,
      agentDeviceInstalled: false,
      tools: undefined,
      toolInspectionError: undefined,
    }),
    platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
    ensureReady: (onPhase) =>
      readyGate
        ? Effect.gen(function* () {
            yield* onPhase("installing", "Installing the device hub…");
            yield* Deferred.succeed(readyGate.started, undefined);
            yield* Deferred.await(readyGate.gate);
            return ready;
          })
        : Effect.succeed(ready),
    current: Effect.succeed(ready),
    releaseAgentSession: (session) => Effect.sync(() => released.push(session) > 0),
    inspectBootInstance: () =>
      Effect.sync(() => {
        const overridden = options?.liveInstanceOverride?.();
        if (overridden !== undefined) return overridden;
        return liveInstance !== null
          ? ({ status: "booted", instance: liveInstance } as const)
          : ({ status: "off" } as const);
      }),
    shutdownOwnedDevice: (target) =>
      Effect.gen(function* () {
        if (options?.shutdownGate) {
          yield* Deferred.succeed(options.shutdownGate.started, undefined);
          yield* Deferred.await(options.shutdownGate.gate);
        }
        if (options?.shutdownOutcome) {
          if (options.shutdownOutcome === "shut_down") {
            shutdowns.push({ id: target.id, bootInstance: target.bootInstance });
            liveInstance = null;
            device.current = { ...device.current, booted: false };
          }
          return options.shutdownOutcome;
        }
        const inspected =
          options?.liveInstanceOverride?.() ??
          (liveInstance !== null
            ? ({ status: "booted", instance: liveInstance } as const)
            : ({ status: "off" } as const));
        if (inspected.status === "off") return "already_off" as const;
        if (inspected.status === "unknown") return "failed" as const;
        if (inspected.instance !== target.bootInstance) return "ownership_mismatch" as const;
        shutdowns.push({ id: target.id, bootInstance: target.bootInstance });
        liveInstance = null;
        device.current = { ...device.current, booted: false };
        return "shut_down" as const;
      }),
    stop: () => Effect.void,
    stopAgent: () => Effect.succeed(true),
    ensureAgentReady: () =>
      Effect.succeed({
        ...ready,
        agentDevice: {
          baseUrl: "http://127.0.0.1:1",
          token: "daemon-token",
          entryPath: "/tmp/agent-device.mjs",
        },
      }),
  });
};

const settingsLayer = Layer.mock(ServerSettingsService)({
  getSettings: Effect.succeed({ enableDevices: true, agentDeviceAccess: false } as never),
  streamChanges: Stream.never,
});

const agentSettingsLayer = Layer.mock(ServerSettingsService)({
  getSettings: Effect.succeed({ enableDevices: true, agentDeviceAccess: true } as never),
  streamChanges: Stream.never,
});

describe("DeviceService claims", () => {
  it.live(
    "reloads user-booted claims across restart, and shuts down Threadlines-booted devices on clean exit",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const base = yield* fs.makeTempDirectoryScoped({ prefix: "tl-device-claims-" });
        const released: Array<string> = [];
        const shutdowns: Array<{ id: string; bootInstance?: string }> = [];
        const userBootedLayer = Layer.mergeAll(
          fakeHost(released, undefined, undefined, { initialBooted: true, shutdowns }),
          settingsLayer,
          ServerConfig.layerTest(process.cwd(), base),
        );
        const claimsPath = path.join(base, "userdata", "device", "claims.json");

        // User-booted simulator: clean exit leaves it running and preserves its claim.
        const session = yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* DeviceService.make;
            return yield* service.open({ threadId, deviceId: "SIM-1", platform: "ios" }, "user");
          }),
        ).pipe(Effect.provide(userBootedLayer));
        expect(session).toMatchObject({
          deviceId: "SIM-1",
          bootedByThreadlines: false,
          openedBy: "user",
        });
        expect(shutdowns).toEqual([]);
        expect(yield* fs.readFileString(claimsPath)).toContain("SIM-1");

        // Next server: the claim is a session again, and releasing the thread ends it.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* DeviceService.make;
            expect((yield* service.state).sessions).toEqual([session]);
            yield* service.releaseThread(threadId);
            expect((yield* service.state).sessions).toEqual([]);
          }),
        ).pipe(Effect.provide(userBootedLayer));
        expect(released).toEqual([agentDeviceSession(threadId, "SIM-1")]);
        expect(yield* fs.readFileString(claimsPath)).not.toContain("SIM-1");

        // Threadlines-booted simulator: clean exit shuts it down and clears its claim and ledger.
        const ownedBase = yield* fs.makeTempDirectoryScoped({ prefix: "tl-device-owned-exit-" });
        const ownedShutdowns: Array<{ id: string; bootInstance?: string }> = [];
        const ownedLayer = Layer.mergeAll(
          fakeHost([], undefined, undefined, { initialBooted: false, shutdowns: ownedShutdowns }),
          settingsLayer,
          ServerConfig.layerTest(process.cwd(), ownedBase),
        );
        const ownedSession = yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* DeviceService.make;
            const opened = yield* service.open(
              { threadId, deviceId: "SIM-1", platform: "ios" },
              "user",
            );
            expect((yield* service.state).bootedByThreadlinesIds).toEqual(["SIM-1"]);
            return opened;
          }),
        ).pipe(Effect.provide(ownedLayer));
        expect(ownedSession.bootedByThreadlines).toBe(true);
        expect(ownedShutdowns).toEqual([{ id: "SIM-1", bootInstance: "ios:101:boot-1" }]);
        expect(
          yield* fs.readFileString(path.join(ownedBase, "userdata", "device", "claims.json")),
        ).not.toContain("SIM-1");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("keeps unconfirmed daemon releases on pendingReleases and retries on next startup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "tl-device-pending-" });
      const claimsPath = path.join(base, "userdata", "device", "claims.json");
      let confirmRelease = false;
      const attempts: Array<string> = [];
      const host = Layer.mock(DeviceHost.DeviceHost)({
        summary: Effect.succeed({
          platforms: [{ platform: "ios", available: true }],
          hubInstalled: true,
          agentDeviceInstalled: false,
          tools: undefined,
          toolInspectionError: undefined,
        }),
        platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
        ensureReady: () =>
          Effect.succeed({
            nodePath: process.execPath,
            hub: { origin: "http://127.0.0.1:1", token: "token" },
            devices: {
              list: Effect.succeed({
                devices: [
                  {
                    id: "SIM-1",
                    platform: "ios",
                    name: "iPhone",
                    version: "iOS 27.2",
                    booted: true,
                    physical: false,
                  },
                ],
                detail: undefined,
                incompletePlatforms: [],
              }),
              boot: () => unused,
              attach: () => Effect.void,
              shutdown: () => unused,
              screenshot: () => unused,
            },
            run: () => Effect.succeed({ stdout: "", stderr: "", code: 0 }),
            helpers: { serveSimAxSettings: null, serveSimCli: null },
          }),
        current: Effect.succeed(null),
        releaseAgentSession: (session) =>
          Effect.sync(() => {
            attempts.push(session);
            return confirmRelease;
          }),
        inspectBootInstance: () => Effect.succeed({ status: "booted", instance: "ios:1:boot" }),
        shutdownOwnedDevice: () => Effect.succeed("already_off"),
        stop: () => Effect.void,
        stopAgent: () => Effect.succeed(true),
      });
      const layer = Layer.mergeAll(
        host,
        agentSettingsLayer,
        ServerConfig.layerTest(process.cwd(), base),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* DeviceService.make;
          yield* service.open({ threadId, deviceId: "SIM-1", platform: "ios" }, "user");
          yield* service.close({ threadId, deviceId: "SIM-1" });
          expect((yield* service.state).sessions).toEqual([]);
        }),
      ).pipe(Effect.provide(layer));

      const expectedSession = agentDeviceSession(threadId, "SIM-1");
      expect(attempts).toEqual([expectedSession]);
      expect(JSON.parse(yield* fs.readFileString(claimsPath))).toEqual({
        version: 1,
        claims: [],
        pendingReleases: [expectedSession],
        pendingReleaseDevices: { [expectedSession]: "SIM-1" },
      });

      confirmRelease = true;
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* DeviceService.make;
          yield* Effect.promise(() =>
            expect
              .poll(() =>
                Effect.runPromise(
                  fs.readFileString(claimsPath).pipe(Effect.map((s) => JSON.parse(s))),
                ),
              )
              .toEqual({ version: 1, claims: [], pendingReleases: [] }),
          );
        }),
      ).pipe(Effect.provide(layer));
      expect(attempts).toEqual([expectedSession, expectedSession]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "turning agent access off removes launchers and config and warns if daemon stays up",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const base = yield* fs.makeTempDirectoryScoped({ prefix: "tl-device-withdraw-" });
        const stateDir = path.join(base, "userdata");
        const configPath = path.join(stateDir, "device", "agent-device.json");
        const launcherDir = path.join(stateDir, "device", "bin", "thread-devices", "SIM-1");
        yield* fs.makeDirectory(launcherDir, { recursive: true });
        yield* fs.writeFileString(path.join(launcherDir, "agent-device"), "#!/bin/sh\n");
        yield* fs.writeFileString(
          configPath,
          '{"daemonBaseUrl":"http://127.0.0.1:1","daemonAuthToken":"t"}',
        );

        let currentSettings = { enableDevices: true, agentDeviceAccess: true };
        const settingsQueue = yield* Queue.unbounded<typeof currentSettings>();
        const pushSettings = (next: typeof currentSettings) =>
          Effect.sync(() => {
            currentSettings = next;
          }).pipe(Effect.andThen(Queue.offer(settingsQueue, next)));
        const dynamicSettings = Layer.mock(ServerSettingsService)({
          getSettings: Effect.sync(() => currentSettings as never),
          streamChanges: Stream.fromQueue(settingsQueue) as never,
        });
        const host = Layer.mock(DeviceHost.DeviceHost)({
          summary: Effect.succeed({
            platforms: [{ platform: "ios", available: true }],
            hubInstalled: true,
            agentDeviceInstalled: true,
            tools: undefined,
            toolInspectionError: undefined,
          }),
          platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
          ensureReady: () => unused,
          current: Effect.succeed(null),
          releaseAgentSession: () => Effect.succeed(true),
          inspectBootInstance: () => Effect.succeed({ status: "off" }),
          shutdownOwnedDevice: () => Effect.succeed("already_off"),
          stop: () => Effect.void,
          stopAgent: () => Effect.succeed(false),
        });
        const layer = Layer.mergeAll(
          host,
          dynamicSettings,
          ServerConfig.layerTest(process.cwd(), base),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* DeviceService.make;
            yield* Effect.sleep("20 millis");
            yield* pushSettings({ enableDevices: true, agentDeviceAccess: false });
            yield* Effect.promise(() =>
              expect
                .poll(() =>
                  Effect.runPromise(service.state.pipe(Effect.map((s) => s.hostStatusDetail))),
                )
                .toContain("Agent tools did not stop"),
            );
            expect(yield* fs.exists(configPath)).toBe(false);
            expect(yield* fs.exists(launcherDir)).toBe(false);
          }),
        ).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("DeviceService release during an open", () => {
  it.live(
    "a thread put away while its device boots keeps no claim, while boot ownership is still tracked",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const base = yield* fs.makeTempDirectoryScoped({ prefix: "tl-device-release-" });
        const bootGate = {
          started: yield* Deferred.make<void>(),
          gate: yield* Deferred.make<void>(),
        };
        const shutdowns: Array<{ id: string; bootInstance?: string }> = [];
        const layer = Layer.mergeAll(
          fakeHost([], bootGate, undefined, { shutdowns }),
          settingsLayer,
          ServerConfig.layerTest(process.cwd(), base),
        );
        const claimsPath = path.join(base, "userdata", "device", "claims.json");

        yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* DeviceService.make;
            const opening = yield* service
              .open({ threadId, deviceId: "SIM-1", platform: "ios" }, "agent")
              .pipe(Effect.forkScoped);
            yield* Deferred.await(bootGate.started);
            yield* service.releaseThread(threadId);
            yield* Deferred.succeed(bootGate.gate, undefined);
            const result = yield* Fiber.join(opening).pipe(Effect.flip);
            expect(result._tag).toBe("DeviceHostUnavailableError");
            expect((yield* service.state).sessions).toEqual([]);
            // The boot itself is still accounted for so the reaper/exit shuts it down.
            expect((yield* service.state).bootedByThreadlinesIds).toEqual(["SIM-1"]);
          }),
        ).pipe(Effect.provide(layer));
        expect(shutdowns).toEqual([{ id: "SIM-1", bootInstance: "ios:101:boot-1" }]);
        const claims = yield* fs.readFileString(claimsPath).pipe(Effect.orElseSucceed(() => ""));
        expect(claims).not.toContain("SIM-1");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("DeviceService auto-shutdown", () => {
  it.live("records boot ownership even if stream attach fails after boot", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "tl-device-attach-fail-" });
      const shutdowns: Array<{ id: string; bootInstance?: string }> = [];
      const layer = Layer.mergeAll(
        fakeHost([], undefined, undefined, { attachError: true, shutdowns }),
        settingsLayer,
        ServerConfig.layerTest(process.cwd(), base),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* DeviceService.make;
          const failure = yield* service
            .open({ threadId, deviceId: "SIM-1", platform: "ios" }, "user")
            .pipe(Effect.flip);
          expect(failure._tag).toBe("DeviceOperationError");
          expect((yield* service.state).sessions).toEqual([]);
          expect((yield* service.state).bootedByThreadlinesIds).toEqual(["SIM-1"]);
        }),
      ).pipe(Effect.provide(layer));
      expect(shutdowns).toEqual([{ id: "SIM-1", bootInstance: "ios:101:boot-1" }]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("protects open viewers and active turns, then reaps once both are gone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "tl-device-reap-" });
      const shutdowns: Array<{ id: string; bootInstance?: string }> = [];
      const layer = Layer.mergeAll(
        fakeHost([], undefined, undefined, { shutdowns }),
        agentSettingsLayer,
        ServerConfig.layerTest(process.cwd(), base),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* DeviceService.makeWithOptions({ idleShutdownMs: 1_000 });
          yield* service.open({ threadId, deviceId: "SIM-1", platform: "ios" }, "agent");

          // Two viewers open: stays alive past idle threshold even when no turn is running.
          const viewer1 = yield* Effect.scoped(
            Effect.gen(function* () {
              yield* service.acquireChannel("SIM-1");
              const viewer2 = yield* Effect.scoped(
                Effect.gen(function* () {
                  yield* service.acquireChannel("SIM-1");
                  yield* TestClock.adjust("2 seconds");
                  yield* service.reapIdleBootedDevices(() => Effect.succeed(false));
                  expect(shutdowns).toEqual([]);
                }),
              );
              void viewer2;
              // First viewer still watching after second disconnected.
              yield* TestClock.adjust("2 seconds");
              yield* service.reapIdleBootedDevices(() => Effect.succeed(false));
              expect(shutdowns).toEqual([]);
            }),
          );
          void viewer1;

          // All viewers gone, but claiming thread has an active turn: stays alive.
          yield* TestClock.adjust("2 seconds");
          yield* service.reapIdleBootedDevices(() => Effect.succeed(true));
          expect(shutdowns).toEqual([]);

          // Active turn finishes: full idle window runs, then reaper shuts it down.
          yield* service.touchThreadDevices(threadId);
          yield* service.reapIdleBootedDevices(() => Effect.succeed(false));
          expect(shutdowns).toEqual([]);
          yield* TestClock.adjust("2 seconds");
          yield* service.reapIdleBootedDevices(() => Effect.succeed(false));
          expect(shutdowns).toEqual([{ id: "SIM-1", bootInstance: "ios:101:boot-1" }]);
          expect((yield* service.state).sessions).toEqual([]);
          expect((yield* service.state).bootedByThreadlinesIds).toEqual([]);
        }),
      ).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("never shuts down an externally rebooted simulator on boot-instance mismatch", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "tl-device-mismatch-" });
      const shutdowns: Array<{ id: string; bootInstance?: string }> = [];
      let bootedExternally = false;
      const layer = Layer.mergeAll(
        fakeHost([], undefined, undefined, {
          shutdowns,
          liveInstanceOverride: () =>
            bootedExternally ? { status: "booted", instance: "ios:999:xcode-reboot" } : undefined,
        }),
        settingsLayer,
        ServerConfig.layerTest(process.cwd(), base),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* DeviceService.makeWithOptions({ idleShutdownMs: 1_000 });
          yield* service.open({ threadId, deviceId: "SIM-1", platform: "ios" }, "user");
          expect((yield* service.state).bootedByThreadlinesIds).toEqual(["SIM-1"]);
          // Developer shuts down and reboots SIM-1 in Xcode: different bootInstance.
          bootedExternally = true;
          yield* TestClock.adjust("2 seconds");
          yield* service.reapIdleBootedDevices(() => Effect.succeed(false));
          expect(shutdowns).toEqual([]);
          expect((yield* service.state).bootedByThreadlinesIds).toEqual([]);
          // Ownership was dropped without closing the developer's active session.
          expect((yield* service.state).sessions).toHaveLength(1);
        }),
      ).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "does not reap when a turn starts while the projection check is in flight, and clears stale pendingReleases on reopen",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const base = yield* fs.makeTempDirectoryScoped({ prefix: "tl-device-turn-race-" });
        const shutdowns: Array<{ id: string; bootInstance?: string }> = [];
        let confirmRelease = false;
        const releaseCalls: Array<string> = [];
        let liveInstance: string | null = null;
        const device: { current: DeviceSummary } = {
          current: {
            id: "SIM-1",
            platform: "ios",
            name: "iPhone",
            version: "iOS 27.2",
            booted: false,
            physical: false,
          },
        };
        const ready: DeviceHost.DeviceHostReady = {
          nodePath: process.execPath,
          hub: { origin: "http://127.0.0.1:1", token: "token" },
          devices: {
            list: Effect.sync(() => ({
              devices: [device.current],
              detail: undefined,
              incompletePlatforms: [],
            })),
            boot: (target) =>
              Effect.sync(() => {
                liveInstance = "ios:301:boot-1";
                device.current = { ...device.current, booted: true };
                return { id: target.id, initiatedByThreadlines: true };
              }),
            attach: () => Effect.void,
            shutdown: () => Effect.void,
            screenshot: () => unused,
          },
          run: () => Effect.succeed({ stdout: "", stderr: "", code: 0 }),
          helpers: { serveSimAxSettings: null, serveSimCli: null },
        };
        const host = Layer.mock(DeviceHost.DeviceHost)({
          summary: Effect.succeed({
            platforms: [{ platform: "ios", available: true }],
            hubInstalled: true,
            agentDeviceInstalled: true,
            tools: undefined,
            toolInspectionError: undefined,
          }),
          platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
          ensureReady: () => Effect.succeed(ready),
          current: Effect.succeed(ready),
          releaseAgentSession: (session) =>
            Effect.sync(() => {
              releaseCalls.push(session);
              return confirmRelease;
            }),
          inspectBootInstance: () =>
            Effect.sync(() =>
              liveInstance !== null
                ? ({ status: "booted", instance: liveInstance } as const)
                : ({ status: "off" } as const),
            ),
          shutdownOwnedDevice: (target) =>
            Effect.sync(() => {
              shutdowns.push({ id: target.id, bootInstance: target.bootInstance });
              liveInstance = null;
              device.current = { ...device.current, booted: false };
              return "shut_down" as const;
            }),
          stop: () => Effect.void,
          stopAgent: () => Effect.succeed(true),
        });
        const layer = Layer.mergeAll(
          host,
          agentSettingsLayer,
          ServerConfig.layerTest(process.cwd(), base),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* DeviceService.makeWithOptions({ idleShutdownMs: 1_000 });
            yield* service.open({ threadId, deviceId: "SIM-1", platform: "ios" }, "agent");
            // Close fails on daemon, leaving a pending release, then reopen reclaims the session.
            yield* service.close({ threadId, deviceId: "SIM-1" });
            expect(releaseCalls).toHaveLength(1);
            yield* service.open({ threadId, deviceId: "SIM-1", platform: "ios" }, "agent");
            confirmRelease = true;

            // Gate the projection check: a turn starts during it and refreshes activity.
            yield* TestClock.adjust("2 seconds");
            const checkStarted = yield* Deferred.make<void>();
            const checkGate = yield* Deferred.make<void>();
            const sweeping = yield* service
              .reapIdleBootedDevices(() =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(checkStarted, undefined);
                  yield* Deferred.await(checkGate);
                  return false;
                }),
              )
              .pipe(Effect.forkScoped);
            yield* Deferred.await(checkStarted);
            yield* service.touchThreadDevices(threadId);
            yield* Deferred.succeed(checkGate, undefined);
            yield* Fiber.join(sweeping);

            // The stale pending release was canceled on reopen (no second close call),
            // and the turn-start touch invalidated the idle shutdown.
            expect(releaseCalls).toHaveLength(1);
            expect(shutdowns).toEqual([]);
            expect((yield* service.state).sessions).toHaveLength(1);
          }),
        ).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("waits for unconfirmed pending agent releases before auto-shutting down", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "tl-device-pending-reap-" });
      const shutdowns: Array<{ id: string; bootInstance?: string }> = [];
      let confirmRelease = false;
      let liveInstance: string | null = null;
      const device: { current: DeviceSummary } = {
        current: {
          id: "SIM-1",
          platform: "ios",
          name: "iPhone",
          version: "iOS 27.2",
          booted: false,
          physical: false,
        },
      };
      const ready: DeviceHost.DeviceHostReady = {
        nodePath: process.execPath,
        hub: { origin: "http://127.0.0.1:1", token: "token" },
        devices: {
          list: Effect.sync(() => ({
            devices: [device.current],
            detail: undefined,
            incompletePlatforms: [],
          })),
          boot: (target) =>
            Effect.sync(() => {
              liveInstance = "ios:201:boot-1";
              device.current = { ...device.current, booted: true };
              return { id: target.id, initiatedByThreadlines: true };
            }),
          attach: () => Effect.void,
          shutdown: () => Effect.void,
          screenshot: () => unused,
        },
        run: () => Effect.succeed({ stdout: "", stderr: "", code: 0 }),
        helpers: { serveSimAxSettings: null, serveSimCli: null },
      };
      const host = Layer.mock(DeviceHost.DeviceHost)({
        summary: Effect.succeed({
          platforms: [{ platform: "ios", available: true }],
          hubInstalled: true,
          agentDeviceInstalled: true,
          tools: undefined,
          toolInspectionError: undefined,
        }),
        platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
        ensureReady: () => Effect.succeed(ready),
        current: Effect.succeed(ready),
        releaseAgentSession: () => Effect.sync(() => confirmRelease),
        inspectBootInstance: () =>
          Effect.sync(() =>
            liveInstance !== null
              ? ({ status: "booted", instance: liveInstance } as const)
              : ({ status: "off" } as const),
          ),
        shutdownOwnedDevice: (target) =>
          Effect.sync(() => {
            shutdowns.push({ id: target.id, bootInstance: target.bootInstance });
            liveInstance = null;
            device.current = { ...device.current, booted: false };
            return "shut_down" as const;
          }),
        stop: () => Effect.void,
        stopAgent: () => Effect.sync(() => confirmRelease),
      });
      const layer = Layer.mergeAll(
        host,
        agentSettingsLayer,
        ServerConfig.layerTest(process.cwd(), base),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* DeviceService.makeWithOptions({ idleShutdownMs: 1_000 });
          yield* service.open({ threadId, deviceId: "SIM-1", platform: "ios" }, "agent");
          yield* TestClock.adjust("2 seconds");
          // Daemon refuses session close: reaper must not power off SIM-1 yet.
          yield* service.reapIdleBootedDevices(() => Effect.succeed(false));
          expect(shutdowns).toEqual([]);
          expect((yield* service.state).bootedByThreadlinesIds).toEqual(["SIM-1"]);

          // Once daemon confirms the release, next sweep powers it off.
          confirmRelease = true;
          yield* service.reapIdleBootedDevices(() => Effect.succeed(false));
          expect(shutdowns).toEqual([{ id: "SIM-1", bootInstance: "ios:201:boot-1" }]);
        }),
      ).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "waits for an in-flight shutdown before reopening and refuses channels while shutting down",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const base = yield* fs.makeTempDirectoryScoped({ prefix: "tl-device-race-" });
        const shutdownGate = {
          started: yield* Deferred.make<void>(),
          gate: yield* Deferred.make<void>(),
        };
        const shutdowns: Array<{ id: string; bootInstance?: string }> = [];
        const layer = Layer.mergeAll(
          fakeHost([], undefined, undefined, { shutdowns, shutdownGate }),
          settingsLayer,
          ServerConfig.layerTest(process.cwd(), base),
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* DeviceService.makeWithOptions({ idleShutdownMs: 1_000 });
            yield* service.open({ threadId, deviceId: "SIM-1", platform: "ios" }, "user");
            yield* TestClock.adjust("2 seconds");

            const reaping = yield* service
              .reapIdleBootedDevices(() => Effect.succeed(false))
              .pipe(Effect.forkScoped);
            yield* Deferred.await(shutdownGate.started);

            // Channel acquisition is refused while reserved for shutdown.
            const channelError = yield* Effect.scoped(service.acquireChannel("SIM-1")).pipe(
              Effect.flip,
            );
            expect(channelError.reason).toBe("unavailable");

            // Reopening waits for shutdown to finish instead of racing onto the dying simulator.
            const reopening = yield* service
              .open({ threadId, deviceId: "SIM-1", platform: "ios" }, "user")
              .pipe(Effect.forkScoped);
            yield* Effect.yieldNow;
            expect((yield* service.state).sessions).toEqual([]);

            yield* Deferred.succeed(shutdownGate.gate, undefined);
            yield* Fiber.join(reaping);
            const reopened = yield* Fiber.join(reopening);
            expect(reopened.deviceId).toBe("SIM-1");
            expect(reopened.bootedByThreadlines).toBe(true);
            expect((yield* service.state).sessions).toHaveLength(1);
          }),
        ).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("DeviceService start", () => {
  it.live("keeps installing when the client that asked goes away, and ends ready", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "tl-device-start-" });
      const readyGate = {
        started: yield* Deferred.make<void>(),
        gate: yield* Deferred.make<void>(),
      };
      const layer = Layer.mergeAll(
        fakeHost([], undefined, readyGate),
        settingsLayer,
        ServerConfig.layerTest(process.cwd(), base),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* DeviceService.make;
          // The Device tab asks, then closes while the hub is still installing.
          const asking = yield* service.list({ refresh: true }).pipe(Effect.forkScoped);
          yield* Deferred.await(readyGate.started);
          yield* Fiber.interrupt(asking);
          expect((yield* service.state).hostStatus).toBe("installing");
          yield* Deferred.succeed(readyGate.gate, undefined);
          yield* Effect.promise(() =>
            expect
              .poll(() => Effect.runPromise(service.state.pipe(Effect.map((s) => s.hostStatus))))
              .toBe("ready"),
          );
        }),
      ).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("DeviceService first listing", () => {
  it.live("never shows a ready hub with no devices while the first listing is on its way", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "tl-device-first-" });
      const layer = Layer.mergeAll(
        fakeHost([]),
        settingsLayer,
        ServerConfig.layerTest(process.cwd(), base),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* DeviceService.make;
          const seen: Array<{ status: string; devices: number }> = [];
          yield* service.stream.pipe(
            Stream.runForEach((state) =>
              Effect.sync(() =>
                seen.push({ status: state.hostStatus, devices: state.devices.length }),
              ),
            ),
            Effect.forkScoped,
          );
          yield* service.list({ refresh: true });
          yield* Effect.sleep("50 millis");
          const firstReady = seen.find((state) => state.status === "ready");
          expect(firstReady).toEqual({ status: "ready", devices: 1 });
        }),
      ).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("DeviceService boot and agent activity", () => {
  const samplePng = () => {
    const ihdr = Buffer.alloc(25);
    ihdr.writeUInt32BE(13, 0);
    ihdr.write("IHDR", 4, "latin1");
    ihdr.writeUInt32BE(390, 8);
    ihdr.writeUInt32BE(844, 12);
    return new Uint8Array(
      Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        ihdr,
        Buffer.from([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]),
      ]),
    );
  };

  it.live(
    "coalesces concurrent cold boots onto one boot call, isolates per-thread bootingEntries, and clears boot atomically with session",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const base = yield* fs.makeTempDirectoryScoped({ prefix: "tl-device-boot-concurrent-" });
        const threadA = ThreadId.make("thread-boot-a");
        const threadB = ThreadId.make("thread-boot-b");
        const threadC = ThreadId.make("thread-boot-c");
        const bootCalls: Array<string> = [];
        const bootGate = {
          started: yield* Deferred.make<void>(),
          gate: yield* Deferred.make<void>(),
        };
        const attachGate = {
          started: yield* Deferred.make<void>(),
          gate: yield* Deferred.make<void>(),
        };
        const layer = Layer.mergeAll(
          fakeHost([], bootGate, undefined, { attachGate, bootCalls }),
          agentSettingsLayer,
          ServerConfig.layerTest(process.cwd(), base),
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* DeviceService.make;
            const openA = yield* service
              .open({ threadId: threadA, deviceId: "SIM-1", platform: "ios" }, "agent")
              .pipe(Effect.forkScoped);
            yield* Deferred.await(bootGate.started);
            const openB = yield* service
              .open({ threadId: threadB, deviceId: "SIM-1", platform: "ios" }, "user")
              .pipe(Effect.forkScoped);
            const openC = yield* service
              .open({ threadId: threadC, deviceId: "SIM-1", platform: "ios" }, "agent")
              .pipe(Effect.forkScoped);
            yield* Effect.promise(() =>
              expect
                .poll(() =>
                  Effect.runPromise(service.state.pipe(Effect.map((s) => s.bootingDevices.length))),
                )
                .toBe(3),
            );
            const duringBoot = (yield* service.state).bootingDevices;
            expect(duringBoot.map((d) => [d.threadId, d.openedBy])).toEqual([
              [threadA, "agent"],
              [threadB, "user"],
              [threadC, "agent"],
            ]);
            // All three concurrent opens share one underlying boot call.
            expect(bootCalls).toEqual(["SIM-1"]);

            // Cancelling thread C drops only thread C's boot entry.
            yield* Fiber.interrupt(openC);
            expect((yield* service.state).bootingDevices.map((d) => d.threadId)).toEqual([
              threadA,
              threadB,
            ]);

            // Releasing boot still keeps both entries while attach is running (no picker flash).
            yield* Deferred.succeed(bootGate.gate, undefined);
            yield* Deferred.await(attachGate.started);
            expect((yield* service.state).bootingDevices.map((d) => d.threadId)).toEqual([
              threadA,
              threadB,
            ]);
            expect((yield* service.state).sessions).toEqual([]);

            // Releasing attach completes both threads from the single boot atomically.
            yield* Deferred.succeed(attachGate.gate, undefined);
            const [sessionA, sessionB] = yield* Effect.all([Fiber.join(openA), Fiber.join(openB)]);
            expect(sessionA.deviceId).toBe("SIM-1");
            expect(sessionB.deviceId).toBe("SIM-1");
            expect(bootCalls).toEqual(["SIM-1"]);
            const finalState = yield* service.state;
            expect(finalState.bootingDevices).toEqual([]);
            expect(
              finalState.sessions
                .map((s) => [s.threadId, s.openedBy])
                .toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))),
            ).toEqual([
              [threadA, "agent"],
              [threadB, "user"],
            ]);
          }),
        ).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "tracks launcher activity, renews leases on heartbeat, marks screenshots, and refreshes tokens across restart",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const base = yield* fs.makeTempDirectoryScoped({ prefix: "tl-device-activity-svc-" });
        const layer = Layer.mergeAll(
          fakeHost([], undefined, undefined, { initialBooted: true, screenshotPng: samplePng() }),
          agentSettingsLayer,
          ServerConfig.layerTest(process.cwd(), base),
        );
        let launcherActivityPath = "";
        yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* DeviceService.makeWithOptions({
              agentActivityLeaseMs: 800,
              agentActivityRecentMs: 500,
            });
            yield* service.bindActivityPort(41234);
            const opened = yield* service.agentOpen({
              threadId,
              deviceId: "SIM-1",
              platform: "ios",
            });
            launcherActivityPath = path.join(path.dirname(opened.command), "activity.json");
            const cfg = JSON.parse(yield* fs.readFileString(launcherActivityPath)) as {
              url: string;
              token: string;
            };
            expect(cfg.url).toBe("http://127.0.0.1:41234/mcp/device/activity");

            // Invalid token is rejected.
            expect(
              yield* service.reportAgentActivity("wrong-token", {
                phase: "start",
                command: "press",
                runId: "r1",
              }),
            ).toBe(false);

            // Valid start -> heartbeat keeps lease alive past initial TTL -> end -> recent -> clears.
            expect(
              yield* service.reportAgentActivity(cfg.token, {
                phase: "start",
                command: "open",
                runId: "r1",
              }),
            ).toBe(true);
            const seq1 = (yield* service.state).agentActivity?.[0]?.sequence;
            expect((yield* service.state).agentActivity?.[0]).toMatchObject({
              threadId,
              deviceId: "SIM-1",
              label: "opening app",
              phase: "running",
            });
            yield* TestClock.adjust("500 millis");
            expect(
              yield* service.reportAgentActivity(cfg.token, {
                phase: "heartbeat",
                command: "open",
                runId: "r1",
              }),
            ).toBe(true);
            yield* TestClock.adjust("500 millis");
            // Still running after 1000ms (> 800ms lease) because heartbeat renewed it, without bumping sequence.
            expect((yield* service.state).agentActivity?.[0]).toMatchObject({
              phase: "running",
              sequence: seq1,
            });

            expect(
              yield* service.reportAgentActivity(cfg.token, {
                phase: "end",
                command: "open",
                runId: "r1",
              }),
            ).toBe(true);
            expect((yield* service.state).agentActivity?.[0]).toMatchObject({
              label: "opening app",
              phase: "recent",
            });
            yield* TestClock.adjust("600 millis");
            expect((yield* service.state).agentActivity).toEqual([]);

            // agentScreenshot reports "taking screenshot" and settles to recent.
            const shot = yield* service.agentScreenshot(threadId, "SIM-1");
            expect(shot.width).toBe(390);
            expect((yield* service.state).agentActivity?.[0]).toMatchObject({
              label: "taking screenshot",
              phase: "recent",
            });
          }),
        ).pipe(Effect.provide(layer));

        // Restarting the server refreshes surviving launcher activity.json with a fresh port & token.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const restarted = yield* DeviceService.make;
            yield* restarted.bindActivityPort(45678);
            const refreshed = JSON.parse(yield* fs.readFileString(launcherActivityPath)) as {
              url: string;
              token: string;
            };
            expect(refreshed.url).toBe("http://127.0.0.1:45678/mcp/device/activity");
            expect(
              yield* restarted.reportAgentActivity(refreshed.token, {
                phase: "start",
                command: "press",
                runId: "after-restart",
              }),
            ).toBe(true);
            expect((yield* restarted.state).agentActivity?.[0]).toMatchObject({
              label: "tapping",
              phase: "running",
            });
          }),
        ).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "flags windowedEmulator on agentOpen only when attaching to an externally booted Android emulator",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const base = yield* fs.makeTempDirectoryScoped({ prefix: "tl-device-windowed-" });
        let androidBooted = true;
        let windowedCheckCount = 0;
        const androidDevice: DeviceSummary = {
          id: "emulator-5554",
          platform: "android",
          name: "fat-play-pixel10",
          version: "Android 17.0",
          booted: true,
          physical: false,
        };
        const ready: DeviceHost.DeviceHostReady = {
          nodePath: process.execPath,
          hub: { origin: "http://127.0.0.1:1", token: "token" },
          devices: {
            list: Effect.sync(() => ({
              devices: [{ ...androidDevice, booted: androidBooted }],
              detail: undefined,
              incompletePlatforms: [],
            })),
            boot: () =>
              Effect.sync(() => {
                androidBooted = true;
                return { id: "emulator-5554", initiatedByThreadlines: true };
              }),
            attach: () => Effect.void,
            shutdown: () =>
              Effect.sync(() => {
                androidBooted = false;
              }),
            screenshot: () => Effect.succeed(samplePng()),
          },
          run: () => Effect.succeed({ stdout: " V..... libx264\n", stderr: "", code: 0 }),
          helpers: { serveSimAxSettings: null, serveSimCli: null },
        };
        const hostLayer = Layer.mock(DeviceHost.DeviceHost)({
          summary: Effect.succeed({
            platforms: [{ platform: "android", available: true }],
            hubInstalled: true,
            agentDeviceInstalled: true,
            tools: undefined,
            toolInspectionError: undefined,
          }),
          platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
          ensureReady: () => Effect.succeed(ready),
          ensureAgentReady: () =>
            Effect.succeed({
              ...ready,
              agentDevice: {
                baseUrl: "http://127.0.0.1:41235",
                token: "agent-token",
                entryPath: "/tmp/agent-device.mjs",
              },
            }),
          current: Effect.succeed(ready),
          releaseAgentSession: () => Effect.succeed(true),
          inspectBootInstance: () =>
            Effect.sync(() =>
              androidBooted
                ? ({ status: "booted", instance: "android:boot-1" } as const)
                : ({ status: "off" } as const),
            ),
          isAndroidEmulatorWindowed: () =>
            Effect.sync(() => {
              windowedCheckCount += 1;
              return true;
            }),
          shutdownOwnedDevice: () => Effect.succeed("shut_down" as const),
          stopAgent: () => Effect.succeed(true),
          stop: () => Effect.void,
        });
        const layer = Layer.mergeAll(
          hostLayer,
          agentSettingsLayer,
          ServerConfig.layerTest(process.cwd(), base),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* DeviceService.make;
            // Externally booted Android emulator: reports windowedEmulator = true.
            const external = yield* service.agentOpen({
              threadId,
              deviceId: "emulator-5554",
              platform: "android",
            });
            expect(external.windowedEmulator).toBe(true);
            expect(windowedCheckCount).toBe(1);

            // Close and shut down, then boot through Threadlines: skips external window check.
            yield* service.close({ threadId, deviceId: "emulator-5554", shutdown: true });
            const threadlinesBooted = yield* service.agentOpen({
              threadId,
              deviceId: "emulator-5554",
              platform: "android",
            });
            expect(threadlinesBooted.windowedEmulator).toBeUndefined();
            expect(windowedCheckCount).toBe(1);
          }),
        ).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("extractPng", () => {
  it("finds one complete PNG and reads its size", () => {
    const ihdr = Buffer.alloc(25);
    ihdr.writeUInt32BE(13, 0);
    ihdr.write("IHDR", 4, "latin1");
    ihdr.writeUInt32BE(390, 8);
    ihdr.writeUInt32BE(844, 12);
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      ihdr,
      Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]),
    ]);
    const extracted = DeviceService.extractPng(Buffer.concat([Buffer.from("noise"), png]));
    expect(extracted?.width).toBe(390);
    expect(extracted?.height).toBe(844);
    expect(extracted?.png.length).toBe(png.length);
    expect(DeviceService.extractPng(png.subarray(0, 30))).toBeUndefined();
  });
});
