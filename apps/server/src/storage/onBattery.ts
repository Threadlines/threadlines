// @effect-diagnostics nodeBuiltinImport:off
/** Whether this computer runs on its battery now. False when it can't be told. */
import * as NodeFs from "node:fs/promises";

import * as Effect from "effect/Effect";

import type { AskPowerShell } from "./catalog/recycleBin.ts";
import type { RunTool } from "./catalog/tools.ts";

const LINUX_SUPPLIES = "/sys/class/power_supply";

export const onBattery = (deps: {
  readonly platform: NodeJS.Platform;
  readonly run: RunTool;
  readonly ask: AskPowerShell;
}): Effect.Effect<boolean> => {
  if (deps.platform === "darwin") {
    return deps
      .run("/usr/bin/pmset", ["-g", "batt"])
      .pipe(Effect.map((output) => output?.stdout.includes("'Battery Power'") ?? false));
  }
  if (deps.platform === "win32") {
    // 1 is "discharging". A desktop has no battery and answers nothing.
    return deps
      .ask("(Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue).BatteryStatus", 10_000)
      .pipe(Effect.map((output) => /^\s*1\s*$/u.test(output ?? "")));
  }
  return Effect.promise(async () => {
    const names = await NodeFs.readdir(LINUX_SUPPLIES).catch(() => []);
    const read = (name: string, field: string) =>
      NodeFs.readFile(`${LINUX_SUPPLIES}/${name}/${field}`, "utf8").then(
        (text) => text.trim(),
        () => "",
      );
    for (const name of names) {
      if ((await read(name, "type")) !== "Battery" || (await read(name, "scope")) === "Device") {
        continue;
      }
      if ((await read(name, "status")) === "Discharging") return true;
    }
    return false;
  });
};
