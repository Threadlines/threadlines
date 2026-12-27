import { describe, expect, it } from "vite-plus/test";

import { pickDirectInstaller, stableInstallers } from "./releases";

describe("pickDirectInstaller", () => {
  // Up to 0.15.2 the AppImage did nothing on Ubuntu 24.04 and later without libfuse2, and only
  // /download says so.
  it.each([
    ["Linux on 0.15.2", "0.15.2", "linux", undefined],
    ["Linux on 0.15.3", "v0.15.3", "linux", "Threadlines-0.15.3-linux-x86_64.AppImage"],
    ["Windows on 0.15.2", "0.15.2", "windows", "Threadlines-0.15.2-win-x64.exe"],
  ] as const)("%s", (_, version, device, name) => {
    const installers = stableInstallers(version);
    expect(pickDirectInstaller(installers, version, device, "x64")?.name).toBe(name);
  });
});
