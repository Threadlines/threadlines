// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it, onTestFinished } from "vite-plus/test";

import { databaseUntouchedSinceReboot, makeStartupSteps } from "./startupSteps.ts";

describe("makeStartupSteps", () => {
  it("splits the time to the first answer into steps that add up to it", () => {
    let clock = 0;
    const steps = makeStartupSteps(() => clock);
    clock = 800;
    steps.markLoaded();
    steps.recordStep("databaseMs", 40);
    steps.recordStep("chatsMs", 5_300);
    steps.setFirstRunOfBuild(false);
    steps.setFirstRunSinceReboot(true);
    clock = 7_400;

    const finished = steps.finish();
    expect(finished).toEqual({
      loadMs: 800,
      databaseMs: 40,
      chatsMs: 5_300,
      servicesMs: 1_260,
      firstRunOfBuild: false,
      firstRunSinceReboot: true,
    });

    // Later answers repeat the first one.
    clock = 90_000;
    expect(steps.finish()).toBe(finished);
  });

  it("leaves out what the server could not tell", () => {
    const steps = makeStartupSteps(() => 100);
    steps.markLoaded();
    steps.setFirstRunSinceReboot(undefined);
    expect(steps.finish()).toEqual({ loadMs: 100, databaseMs: 0, chatsMs: 0, servicesMs: 0 });
  });
});

describe("databaseUntouchedSinceReboot", () => {
  it("compares the newest write, WAL included, with when the computer started", () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "startup-steps-"));
    onTestFinished(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
    const dbPath = NodePath.join(directory, "state.sqlite");
    const nowMs = Date.UTC(2026, 11, 21, 12);
    const bootedAnHourAgo = { nowMs, uptimeMs: 3_600_000 };
    const writeAt = (file: string, minutesAgo: number) => {
      NodeFS.writeFileSync(file, "");
      const time = (nowMs - minutesAgo * 60_000) / 1000;
      NodeFS.utimesSync(file, time, time);
    };

    expect(databaseUntouchedSinceReboot(dbPath, bootedAnHourAgo)).toBeUndefined();
    writeAt(dbPath, 90);
    expect(databaseUntouchedSinceReboot(dbPath, bootedAnHourAgo)).toBe(true);
    writeAt(`${dbPath}-wal`, 10);
    expect(databaseUntouchedSinceReboot(dbPath, bootedAnHourAgo)).toBe(false);
  });
});
