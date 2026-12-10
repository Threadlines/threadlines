import { describe, expect, it } from "@effect/vitest";
import {
  type DeviceActionInput,
  type DeviceId,
  type DeviceSession,
  type DeviceSummary,
  ThreadId,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { DeviceService } from "../device/DeviceService.ts";
import {
  deviceAction,
  deviceElements,
  deviceInfo,
  deviceList,
  deviceLogs,
  deviceOpen,
  pickDevice,
  resolveDeviceToolAction,
} from "./deviceToolHandlers.ts";
import type { McpInvocationScope } from "./McpSessionRegistry.ts";

const device = (id: string, overrides: Partial<DeviceSummary>): DeviceSummary => ({
  id: id as DeviceId,
  platform: "android",
  name: id,
  version: "Android 16",
  booted: false,
  physical: false,
  ...overrides,
});

const scopeFor = (
  threadId: ThreadId,
  overrides: Partial<McpInvocationScope> = {},
): McpInvocationScope => ({
  threadId,
  sessionKey: threadId,
  participantId: null,
  generation: 1,
  agentId: "agent",
  browser: true,
  pages: true,
  commands: true,
  device: true,
  computer: false,
  roomTools: new Set(),
  ...overrides,
});

describe("pickDevice", () => {
  it.effect("never picks a plugged-in phone by default, only when named", () =>
    Effect.gen(function* () {
      const phone = device("R5CT1234", { booted: true, physical: true });
      const emulator = device("emulator-5554", {});
      const state = { devices: [phone, emulator], hostStatus: "ready" as const };

      expect((yield* pickDevice(state, { platform: "android" })).id).toBe("emulator-5554");
      expect((yield* pickDevice(state, { deviceId: phone.id })).id).toBe("R5CT1234");
    }),
  );
});

describe("device tools under outside work", () => {
  it.effect(
    "refuse while an outside connection's work limits the session, even with devices on",
    () =>
      Effect.gen(function* () {
        const thread = ThreadId.make("thread-outside");
        const caller = scopeFor(thread, {
          outsideLimit: { names: ["Helper laptop"], projectIds: null },
        });
        const refused = yield* deviceList(caller, {}).pipe(Effect.flip);
        expect(refused.message).toContain("Devices are off for this agent while Helper laptop");
      }).pipe(
        Effect.provide(
          Layer.mock(DeviceService)({
            state: Effect.succeed({ enabled: true, agentAccessEnabled: true } as never),
          }),
        ),
      ),
  );
});

describe("thread-scoped authorization for inspection and control tools", () => {
  const threadA = ThreadId.make("thread-a");
  const threadB = ThreadId.make("thread-b");
  const devA = "emulator-5554" as DeviceId;
  const devB = "emulator-5556" as DeviceId;

  const sessions: ReadonlyArray<DeviceSession> = [
    {
      threadId: threadA,
      deviceId: devA,
      platform: "android",
      openedAt: "2026-12-09T00:00:00.000Z",
      bootedByThreadlines: true,
      openedBy: "agent",
    },
    {
      threadId: threadB,
      deviceId: devB,
      platform: "android",
      openedAt: "2026-12-09T00:00:00.000Z",
      bootedByThreadlines: true,
      openedBy: "agent",
    },
  ];

  it.effect(
    "blocks thread A from inspecting, reading logs from, or acting on thread B's device",
    () =>
      Effect.gen(function* () {
        const callerA = scopeFor(threadA);
        const touched: string[] = [];
        const layer = Layer.mock(DeviceService)({
          state: Effect.succeed({ enabled: true, agentAccessEnabled: true } as never),
          sessionsForThread: (tid) =>
            Effect.succeed(sessions.filter((session) => session.threadId === tid)),
          agentInfo: (_tid, id) => {
            touched.push(`info:${id}`);
            return Effect.die("must not be called");
          },
          agentElements: (_tid, input) => {
            touched.push(`elements:${input.deviceId}`);
            return Effect.die("must not be called");
          },
          agentLogs: (_tid, input) => {
            touched.push(`logs:${input.deviceId}`);
            return Effect.die("must not be called");
          },
          agentAction: (_tid, input) => {
            touched.push(`action:${input.deviceId}`);
            return Effect.die("must not be called");
          },
        });

        const infoErr = yield* deviceInfo(callerA, { deviceId: devB }).pipe(
          Effect.provide(layer),
          Effect.flip,
        );
        const elementsErr = yield* deviceElements(callerA, { deviceId: devB }).pipe(
          Effect.provide(layer),
          Effect.flip,
        );
        const logsErr = yield* deviceLogs(callerA, { deviceId: devB }).pipe(
          Effect.provide(layer),
          Effect.flip,
        );
        const actionErr = yield* deviceAction(callerA, {
          deviceId: devB,
          type: "terminateApp",
          appId: "com.example.app",
        }).pipe(Effect.provide(layer), Effect.flip);

        expect(infoErr.message).toContain("is not open in this thread");
        expect(elementsErr.message).toContain("is not open in this thread");
        expect(logsErr.message).toContain("is not open in this thread");
        expect(actionErr.message).toContain("is not open in this thread");
        expect(touched).toEqual([]);
      }),
  );

  it.effect("refuses all four tools when agentAccessEnabled turns off after session start", () =>
    Effect.gen(function* () {
      const callerA = scopeFor(threadA);
      const layer = Layer.mock(DeviceService)({
        state: Effect.succeed({ enabled: true, agentAccessEnabled: false } as never),
        sessionsForThread: () => Effect.succeed(sessions.filter((s) => s.threadId === threadA)),
      });

      const infoErr = yield* deviceInfo(callerA, {}).pipe(Effect.provide(layer), Effect.flip);
      const elementsErr = yield* deviceElements(callerA, {}).pipe(
        Effect.provide(layer),
        Effect.flip,
      );
      const logsErr = yield* deviceLogs(callerA, {}).pipe(Effect.provide(layer), Effect.flip);
      const actionErr = yield* deviceAction(callerA, {
        type: "setAppearance",
        value: "dark",
      }).pipe(Effect.provide(layer), Effect.flip);

      for (const err of [infoErr, elementsErr, logsErr, actionErr]) {
        expect(err.message).toContain("Agents can't use devices");
      }
    }),
  );

  it.effect("binds resolved session deviceId onto decoded device_action input", () =>
    Effect.gen(function* () {
      const callerA = scopeFor(threadA);
      let seenAction: DeviceActionInput | null = null;
      const layer = Layer.mock(DeviceService)({
        state: Effect.succeed({ enabled: true, agentAccessEnabled: true } as never),
        sessionsForThread: () => Effect.succeed(sessions.filter((s) => s.threadId === threadA)),
        agentAction: (_tid, input) => {
          seenAction = input;
          return Effect.succeed({
            device: device(devA, { booted: true }),
            settings: { networkEnabled: false },
            foregroundApp: null,
            readAt: "2026-12-09T00:00:00.000Z",
          });
        },
      });

      const result = yield* deviceAction(callerA, {
        type: "setToggle",
        setting: "networkEnabled",
        enabled: false,
      }).pipe(Effect.provide(layer));

      expect(seenAction).toEqual({
        deviceId: devA,
        type: "setToggle",
        setting: "networkEnabled",
        value: false,
      });
      expect(result.settings.networkEnabled).toBe(false);
    }),
  );
});

describe("resolveDeviceToolAction", () => {
  const id = "SIM-1" as DeviceId;

  it.effect("parses JSON APNs payload objects and plain text alerts for sendPush", () =>
    Effect.gen(function* () {
      const plain = yield* resolveDeviceToolAction(id, {
        type: "sendPush",
        appId: "com.example.app",
        payload: "Hello",
      });
      expect(plain).toEqual({
        deviceId: id,
        type: "sendPush",
        appId: "com.example.app",
        payload: "Hello",
      });

      const json = yield* resolveDeviceToolAction(id, {
        type: "sendPush",
        appId: "com.example.app",
        payload: '{"aps":{"alert":"Hi","badge":2}}',
      });
      expect(json).toEqual({
        deviceId: id,
        type: "sendPush",
        appId: "com.example.app",
        payload: { aps: { alert: "Hi", badge: 2 } },
      });
    }),
  );

  it.effect("fails with clear message when required fields for an action are missing", () =>
    Effect.gen(function* () {
      const err = yield* resolveDeviceToolAction(id, {
        type: "setLocation",
        latitude: 37.77,
      }).pipe(Effect.flip);
      expect(err.message).toContain("Invalid arguments for setLocation");
    }),
  );
});

describe("deviceOpen", () => {
  const caller = (threadId: ThreadId): McpInvocationScope => ({
    threadId,
    sessionKey: threadId,
    participantId: null,
    generation: 1,
    agentId: "agent",
    browser: true,
    pages: true,
    commands: true,
    device: true,
    computer: false,
    roomTools: new Set(),
  });

  it.effect(
    "includes wait guidance in quickStart and warns when attached to a windowed emulator",
    () =>
      Effect.gen(function* () {
        const emu = device("emulator-5554", { name: "fat-play-pixel10", booted: true });
        const opened = yield* deviceOpen(caller(ThreadId.make("thread-windowed")), {
          deviceId: emu.id,
        });
        expect(opened.quickStart).toContain('wait text "Done" 15000');
        expect(opened.warning).toContain("separate Android Emulator desktop window");
        expect(opened.warning).toContain("ends any other Threadlines sessions using it");
        expect(opened.warning).toContain('deviceId "emulator-5554"');
        expect(opened.warning).toContain('deviceId "fat-play-pixel10"');
      }).pipe(
        Effect.provide(
          Layer.mock(DeviceService)({
            state: Effect.succeed({ enabled: true, agentAccessEnabled: true } as never),
            list: () =>
              Effect.succeed({
                hostStatus: "ready",
                devices: [device("emulator-5554", { name: "fat-play-pixel10", booted: true })],
              } as never),
            agentOpen: () =>
              Effect.succeed({
                device: device("emulator-5554", { name: "fat-play-pixel10", booted: true }),
                session: {} as never,
                command: "/state/device/bin/agent-device",
                agentSession: "tl-session",
                windowedEmulator: true,
              }),
          }),
        ),
      ),
  );

  it.effect("omits warning when the opened emulator is headless", () =>
    Effect.gen(function* () {
      const emu = device("emulator-5554", { name: "fat-play-pixel10", booted: true });
      const opened = yield* deviceOpen(caller(ThreadId.make("thread-headless")), {
        deviceId: emu.id,
      });
      expect(opened.warning).toBeUndefined();
    }).pipe(
      Effect.provide(
        Layer.mock(DeviceService)({
          state: Effect.succeed({ enabled: true, agentAccessEnabled: true } as never),
          list: () =>
            Effect.succeed({
              hostStatus: "ready",
              devices: [device("emulator-5554", { name: "fat-play-pixel10", booted: true })],
            } as never),
          agentOpen: () =>
            Effect.succeed({
              device: device("emulator-5554", { name: "fat-play-pixel10", booted: true }),
              session: {} as never,
              command: "/state/device/bin/agent-device",
              agentSession: "tl-session",
            }),
        }),
      ),
    ),
  );
});
