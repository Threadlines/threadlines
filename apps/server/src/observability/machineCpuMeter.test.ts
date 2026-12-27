import { describe, expect, it } from "vite-plus/test";

import { makeMachineCpuMeter } from "./machineCpuMeter.ts";

/** A computer with two cores, a clock to move, and reads that take a while. */
function computer() {
  const state = { nowMs: 0, busyMs: 500_000, readCostMs: 0, reads: 0, failing: false };
  const meter = makeMachineCpuMeter(
    () => {
      state.reads += 1;
      state.nowMs += state.readCostMs;
      const core = { user: state.busyMs - 100, sys: 100, nice: 0, idle: 0, irq: 0 };
      return state.failing ? [] : [{ times: core }, { times: core }];
    },
    () => state.nowMs,
  );
  const pass = (ms: number, busyShare: number) => {
    state.nowMs += ms;
    state.busyMs += ms * busyShare;
  };
  return { state, meter, pass };
}

describe("makeMachineCpuMeter", () => {
  it("says how busy the cores were since the last read", () => {
    const { state, meter, pass } = computer();
    meter.refresh();
    pass(8_000, 0.95);
    expect(meter.readBusyPercent()).toBe(95);
    // Coarse times can add up to more than the clock.
    pass(3_000, 1.1);
    expect(meter.readBusyPercent()).toBe(100);
    // Asleep for a minute, then busy waking up.
    pass(60_000, 0);
    pass(3_000, 1);
    expect(meter.readBusyPercent()).toBe(5);

    // A failed read says nothing, and doesn't pass for full load afterwards.
    state.failing = true;
    pass(3_000, 0.1);
    expect(meter.readBusyPercent()).toBeUndefined();
    state.failing = false;
    pass(3_000, 0.1);
    expect(meter.readBusyPercent()).toBeUndefined();
    pass(3_000, 0.1);
    expect(meter.readBusyPercent()).toBe(10);
  });

  it("reads rarely, and more rarely where a read is slow", () => {
    const { state, meter, pass } = computer();
    const refreshFor = (ms: number) => {
      const before = state.reads;
      for (let passed = 0; passed < ms; passed += 500) {
        pass(500, 1);
        meter.refresh();
      }
      return state.reads - before;
    };
    meter.refresh();
    expect(refreshFor(60_000)).toBe(6);
    state.readCostMs = 500;
    refreshFor(10_000);
    expect(refreshFor(150_000)).toBe(3);
  });
});
