import { EventEmitter } from "node:events";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { afterEach, vi } from "vite-plus/test";

const { getAppMetricsMock, getAllWebContentsMock, isOnBatteryPowerMock, powerMonitorEmitter } =
  vi.hoisted(() => {
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const emitter = {
      on(event: string, listener: (...args: unknown[]) => void) {
        const set = listeners.get(event) ?? new Set();
        set.add(listener);
        listeners.set(event, set);
        return emitter;
      },
      removeListener(event: string, listener: (...args: unknown[]) => void) {
        listeners.get(event)?.delete(listener);
        return emitter;
      },
      emit(event: string, ...args: unknown[]) {
        for (const listener of Array.from(listeners.get(event) ?? [])) {
          listener(...args);
        }
        return true;
      },
      listenerCount(event: string) {
        return listeners.get(event)?.size ?? 0;
      },
      removeAllListeners() {
        listeners.clear();
        return emitter;
      },
    };
    return {
      getAppMetricsMock: vi.fn(() => [{ pid: 4242, cpu: { percentCPUUsage: 0 } }]),
      getAllWebContentsMock: vi.fn(() => [] as unknown[]),
      isOnBatteryPowerMock: vi.fn(() => false),
      powerMonitorEmitter: emitter,
    };
  });

vi.mock("electron", () => ({
  app: {
    getAppMetrics: getAppMetricsMock,
  },
  powerMonitor: Object.assign(powerMonitorEmitter, {
    isOnBatteryPower: isOnBatteryPowerMock,
  }),
  webContents: {
    getAllWebContents: getAllWebContentsMock,
  },
}));

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import {
  BACKDROP_FRAME_NAME,
  DesktopBackdropMonitor,
  layer as DesktopBackdropMonitorLayer,
  stepWatchdog,
  WATCHDOG_SAMPLE_MS,
  type WatchdogSample,
  type WatchdogState,
} from "./DesktopBackdropMonitor.ts";

/** Runs samples through the watchdog; the times it would have told the app. */
function run(samples: ReadonlyArray<WatchdogSample>): number[] {
  let state: WatchdogState = { overSince: null };
  const fired: number[] = [];
  for (const sample of samples) {
    const step = stepWatchdog(state, sample);
    state = step.state;
    if (step.tooHeavy) fired.push(sample.at);
  }
  return fired;
}

const every2s = (cpu: ReadonlyArray<number | null>): WatchdogSample[] =>
  cpu.map((cpuPercent, index) => ({ at: (index + 1) * WATCHDOG_SAMPLE_MS, cpuPercent }));

describe("backdrop CPU watchdog", () => {
  afterEach(() => {
    vi.useRealTimers();
    getAppMetricsMock.mockReset();
    getAppMetricsMock.mockReturnValue([{ pid: 4242, cpu: { percentCPUUsage: 0 } }]);
    getAllWebContentsMock.mockReset();
    getAllWebContentsMock.mockReturnValue([]);
    isOnBatteryPowerMock.mockReset();
    isOnBatteryPowerMock.mockReturnValue(false);
    powerMonitorEmitter.removeAllListeners();
  });

  it("speaks up after 10 seconds over 15% of a core, not before", () => {
    assert.deepEqual(run(every2s([40, 40, 40, 40])), []);
    assert.deepEqual(run(every2s([40, 40, 40, 40, 40])), [10_000]);
  });

  it("starts over after a calm sample or one it can't attribute (a shared process)", () => {
    assert.deepEqual(run(every2s([40, 40, 40, 40, 10, 40, 40, 40, 40])), []);
    assert.deepEqual(run(every2s([40, 40, 40, 40, null, 40, 40, 40, 40])), []);
  });

  it.effect(
    "pauses watchdog polling on lock-screen/suspend, resumes on unlock/resume, and cleans up powerMonitor listeners",
    () =>
      Effect.gen(function* () {
        vi.useFakeTimers();
        const winEmitter = new EventEmitter();
        const fakeWebContents = {
          isDestroyed: () => false,
          mainFrame: {
            framesInSubtree: [
              { name: BACKDROP_FRAME_NAME, osProcessId: 4242, frameToken: "backdrop-token" },
            ],
          },
        };
        getAllWebContentsMock.mockReturnValue([fakeWebContents]);
        const fakeWindow = Object.assign(winEmitter, {
          isDestroyed: () => false,
          isMinimized: () => false,
          isVisible: () => true,
          webContents: fakeWebContents,
        }) as unknown as Electron.BrowserWindow;

        const sent: Array<{ readonly channel: string; readonly args: readonly unknown[] }> = [];
        const windowLayer = Layer.succeed(ElectronWindow.ElectronWindow, {
          workAreaSize: Effect.succeed({ width: 1920, height: 1080 }),
          create: () => Effect.die("unexpected create"),
          main: Effect.succeed(Option.some(fakeWindow)),
          currentMainOrFirst: Effect.succeed(Option.some(fakeWindow)),
          focusedMainOrFirst: Effect.succeed(Option.some(fakeWindow)),
          setMain: () => Effect.void,
          clearMain: () => Effect.void,
          reveal: () => Effect.void,
          guestsOf: () => Effect.succeed([]),
          sendAll: (channel, ...args) =>
            Effect.sync(() => {
              sent.push({ channel, args });
            }),
          destroyAll: Effect.void,
          syncAllAppearance: () => Effect.void,
        } satisfies ElectronWindow.ElectronWindowShape);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const monitor = yield* DesktopBackdropMonitor;
            yield* monitor.setBackdropActive(true);

            vi.advanceTimersByTime(WATCHDOG_SAMPLE_MS);
            assert.equal(getAppMetricsMock.mock.calls.length, 1);

            // Locking the Windows screen stops the 2s watchdog polling timer.
            powerMonitorEmitter.emit("lock-screen");
            vi.advanceTimersByTime(WATCHDOG_SAMPLE_MS * 4);
            assert.equal(getAppMetricsMock.mock.calls.length, 1);

            // Unlocking resumes polling.
            powerMonitorEmitter.emit("unlock-screen");
            vi.advanceTimersByTime(WATCHDOG_SAMPLE_MS);
            assert.equal(getAppMetricsMock.mock.calls.length, 2);

            // Suspending pauses polling; resuming restarts it and refreshes power state.
            powerMonitorEmitter.emit("suspend");
            vi.advanceTimersByTime(WATCHDOG_SAMPLE_MS * 4);
            assert.equal(getAppMetricsMock.mock.calls.length, 2);

            isOnBatteryPowerMock.mockReturnValue(true);
            powerMonitorEmitter.emit("resume");
            vi.advanceTimersByTime(WATCHDOG_SAMPLE_MS);
            assert.equal(getAppMetricsMock.mock.calls.length, 3);
            assert.isTrue(
              sent.some(
                (entry) =>
                  entry.channel === IpcChannels.POWER_STATE_CHANNEL &&
                  (entry.args[0] as { readonly power?: string } | undefined)?.power === "battery",
              ),
            );
          }).pipe(Effect.provide(DesktopBackdropMonitorLayer.pipe(Layer.provide(windowLayer)))),
        );

        // Finalizer removes all powerMonitor listeners so nothing leaks.
        for (const eventName of [
          "on-battery",
          "on-ac",
          "thermal-state-change",
          "speed-limit-change",
          "suspend",
          "resume",
          "lock-screen",
          "unlock-screen",
        ]) {
          assert.equal(powerMonitorEmitter.listenerCount(eventName), 0, eventName);
        }
      }),
  );
});
