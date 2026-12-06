import { describe, expect, it } from "vite-plus/test";

import {
  classifyAssets,
  hasAnyInstaller,
  installerSlotFor,
  isReleaseAtLeast,
  pickInstaller,
  stableInstallers,
  type ReleaseAsset,
} from "./releases";

function asset(name: string): ReleaseAsset {
  return { name, browser_download_url: `https://example.test/${name}`, size: 1 };
}

describe("classifyAssets", () => {
  it("picks one installer per platform from the published release assets", () => {
    const installers = classifyAssets([
      asset("Threadlines-0.4.0-win-x64.exe"),
      asset("Threadlines-0.4.0-win-x64.exe.blockmap"),
      asset("Threadlines-0.4.0-win-x64.zip"),
      asset("Threadlines-0.4.0-win-arm64.exe"),
      asset("Threadlines-0.4.0-mac-arm64.dmg"),
      asset("Threadlines-0.4.0-mac-arm64.zip"),
      asset("Threadlines-0.4.0-mac-x64.dmg"),
      asset("Threadlines-0.4.0-mac-x64.zip"),
      asset("Threadlines-0.4.0-linux-x86_64.AppImage"),
      asset("latest.yml"),
      asset("latest-mac.yml"),
    ]);

    expect(installers.winX64?.name).toBe("Threadlines-0.4.0-win-x64.exe");
    expect(installers.winArm?.name).toBe("Threadlines-0.4.0-win-arm64.exe");
    expect(installers.macArm?.name).toBe("Threadlines-0.4.0-mac-arm64.dmg");
    expect(installers.macX64?.name).toBe("Threadlines-0.4.0-mac-x64.dmg");
    expect(installers.linuxX64?.name).toBe("Threadlines-0.4.0-linux-x86_64.AppImage");
  });

  it("ignores updater and portable archives that share an installer's arch", () => {
    const installers = classifyAssets([
      asset("Threadlines-0.4.0-mac-arm64.zip"),
      asset("Threadlines-0.4.0-win-x64.zip"),
    ]);

    expect(installers).toEqual({});
  });
});

describe("pickInstaller", () => {
  const installers = classifyAssets([
    asset("Threadlines-0.5.0-win-x64.exe"),
    asset("Threadlines-0.5.0-mac-arm64.dmg"),
    asset("Threadlines-0.5.0-mac-x64.dmg"),
    asset("Threadlines-0.5.0-linux-x86_64.AppImage"),
  ]);

  it("hands a Mac the installer for its chip, and nothing when the chip is unknown", () => {
    expect(pickInstaller(installers, "mac", "arm64")?.name).toBe("Threadlines-0.5.0-mac-arm64.dmg");
    expect(pickInstaller(installers, "mac", "x64")?.name).toBe("Threadlines-0.5.0-mac-x64.dmg");
    expect(pickInstaller(installers, "mac", undefined)).toBeUndefined();
  });

  it("only hands Linux the x64 AppImage when x64 is confirmed, and never hands one to mobile", () => {
    expect(pickInstaller(installers, "mobile", undefined)).toBeUndefined();
    expect(pickInstaller(installers, "windows", undefined)?.name).toBe(
      "Threadlines-0.5.0-win-x64.exe",
    );
    expect(pickInstaller(installers, "linux", "x64")?.name).toBe(
      "Threadlines-0.5.0-linux-x86_64.AppImage",
    );
    expect(pickInstaller(installers, "linux", undefined)).toBeUndefined();
    expect(pickInstaller(installers, "linux", "arm64")).toBeUndefined();
  });
});

describe("stableInstallers", () => {
  it("builds direct GitHub release asset links for a stable version", () => {
    const set = stableInstallers("0.13.0");
    expect(set.macArm?.browser_download_url).toBe(
      "https://github.com/Threadlines/threadlines/releases/download/v0.13.0/Threadlines-0.13.0-mac-arm64.dmg",
    );
    expect(set.macX64?.browser_download_url).toBe(
      "https://github.com/Threadlines/threadlines/releases/download/v0.13.0/Threadlines-0.13.0-mac-x64.dmg",
    );
    expect(set.winX64?.browser_download_url).toBe(
      "https://github.com/Threadlines/threadlines/releases/download/v0.13.0/Threadlines-0.13.0-win-x64.exe",
    );
    expect(set.linuxX64?.browser_download_url).toBe(
      "https://github.com/Threadlines/threadlines/releases/download/v0.13.0/Threadlines-0.13.0-linux-x86_64.AppImage",
    );
    expect(set.winArm).toBeUndefined();
    expect(installerSlotFor(set, set.linuxX64)).toBe("linuxX64");
    expect(hasAnyInstaller(set)).toBe(true);
    expect(hasAnyInstaller({})).toBe(false);
  });
});

describe("isReleaseAtLeast", () => {
  it("prevents stale cached releases from downgrading a newer build-time version", () => {
    expect(isReleaseAtLeast("v0.13.0", "0.13.0")).toBe(true);
    expect(isReleaseAtLeast("v0.14.0", "0.13.0")).toBe(true);
    expect(isReleaseAtLeast("v0.12.0", "0.13.0")).toBe(false);
    expect(isReleaseAtLeast("v0.9.0", "0.10.0")).toBe(false);
    expect(isReleaseAtLeast("v0.10.0", "0.9.0")).toBe(true);
    expect(isReleaseAtLeast("v0.12.0", undefined)).toBe(true);
  });
});
