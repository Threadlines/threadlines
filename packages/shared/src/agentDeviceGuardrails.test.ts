import { describe, expect, it } from "vitest";

import { checkAgentDeviceShellCommand } from "./agentDeviceGuardrails.ts";

describe("checkAgentDeviceShellCommand", () => {
  it("blocks windowed Android emulator launches across paths, flags, and wrappers", () => {
    const blocked = [
      "export JAVA_HOME=/opt/homebrew/opt/openjdk@21; ~/Library/Android/sdk/emulator/emulator -avd fat-play-pixel10 -no-snapshot-save -no-boot-anim > /tmp/fat-emu.log 2>&1",
      "$ANDROID_HOME/emulator/emulator -avd Pixel_9",
      "emulator @Pixel_9",
      "emulator -no-boot-anim -avd=Pixel_9",
      "emulator --avd Pixel_9 -gpu auto",
      "nohup ~/Library/Android/sdk/emulator/emulator -avd Pixel_9 &",
      "env JAVA_HOME=/jdk emulator @Pixel_9",
      'sh -c "emulator -avd Pixel_9"',
      'bash -lc "$ANDROID_HOME/emulator/emulator @Pixel_9"',
      'eval "emulator -avd Pixel_9"',
      "/Users/will/Library/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64 -avd fat-play-pixel10 -no-boot-anim",
    ];

    for (const command of blocked) {
      const verdict = checkAgentDeviceShellCommand({
        command,
        dialect: "posix",
        deviceOpenToolName: "mcp__threadlines_device__device_open",
      });
      expect(verdict.allowed, command).toBe(false);
      if (!verdict.allowed) {
        expect(verdict.kind, command).toBe("android-emulator-windowed");
        expect(verdict.reason, command).toContain("mcp__threadlines_device__device_open");
        expect(verdict.reason, command).toContain("-no-window");
      }
    }
  });

  it("allows headless Android emulator launches and query/info commands", () => {
    const allowed = [
      "~/Library/Android/sdk/emulator/emulator -avd fat-play-pixel10 -no-window -no-snapshot-save",
      "emulator -no-window @fat-play-pixel10",
      "emulator -avd fat-play-pixel10 --no-window",
      "emulator -avd fat-play-pixel10 -qt-hide-window",
      "/Users/will/Library/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64-headless -avd fat-play-pixel10",
      "emulator -list-avds",
      "~/Library/Android/sdk/emulator/emulator -list-avds",
      "emulator -version",
      "emulator -accel-check",
      "emulator -help",
      "emulator -help-all",
      "emulator -avd-arch fat-play-pixel10",
      "adb devices -l",
      "adb -s emulator-5554 emu kill",
      "npx expo run:android",
      'echo "emulator -avd fat-play-pixel10"',
      'rg "emulator -avd" apps/',
      // Non-Android QEMU VM without -avd is untouched, including disk names starting with @
      "qemu-system-aarch64 -machine virt -m 2048 -kernel Image",
      "qemu-system-x86_64 -hda @disk.img",
      // Flag value starting with @ is not treated as an AVD target
      "emulator -http-proxy @proxy -list-avds",
    ];

    for (const command of allowed) {
      const verdict = checkAgentDeviceShellCommand({ command, dialect: "posix" });
      expect(verdict, command).toEqual({ allowed: true });
    }
  });

  it("blocks Simulator.app launches via open or direct binary execution", () => {
    const blocked = [
      "open -a Simulator",
      'open -a "Simulator"',
      "open -a Simulator.app",
      "open -g -a Simulator",
      "open -ga Simulator",
      "open -aSimulator",
      "open -a /Applications/Xcode.app/Contents/Developer/Applications/Simulator.app",
      "open -a /Applications/Xcode.app/Contents/Developer/Applications/Simulator.app/",
      "open -b com.apple.iphonesimulator",
      "open -bcom.apple.iphonesimulator",
      "open -gb com.apple.iphonesimulator",
      "open /Applications/Xcode.app/Contents/Developer/Applications/Simulator.app",
      "open Simulator.app",
      "/Applications/Xcode.app/Contents/Developer/Applications/Simulator.app/Contents/MacOS/Simulator",
      'sh -c "open -a Simulator"',
    ];

    for (const command of blocked) {
      const verdict = checkAgentDeviceShellCommand({
        command,
        dialect: "posix",
        deviceOpenToolName: "device_open",
      });
      expect(verdict.allowed, command).toBe(false);
      if (!verdict.allowed) {
        expect(verdict.kind, command).toBe("ios-simulator-app");
        expect(verdict.reason, command).toContain("`device_open`");
      }
    }
  });

  it("allows non-Simulator open commands, simctl, and unrelated binaries", () => {
    const allowed = [
      "xcrun simctl list devices -j",
      "xcrun simctl boot 1234",
      "open -a Xcode",
      'open -a "Android Studio"',
      'open -a "Flight Simulator"',
      "open ./Simulator",
      "open https://example.com",
      "open -R /Applications/Xcode.app/Contents/Developer/Applications/Simulator.app",
      "open -gR /Applications/Xcode.app/Contents/Developer/Applications/Simulator.app",
      "open -a Safari --args Simulator.app",
      "./build/Simulator --benchmark",
      'echo "open -a Simulator"',
      "npx expo run:ios",
    ];

    for (const command of allowed) {
      const verdict = checkAgentDeviceShellCommand({ command, dialect: "posix" });
      expect(verdict, command).toEqual({ allowed: true });
    }
  });

  it("handles Windows PowerShell emulator launches and Start-Process", () => {
    expect(
      checkAgentDeviceShellCommand({
        command: '& "C:\\Android\\Sdk\\emulator\\emulator.exe" -avd Pixel_9',
        dialect: "powershell",
      }).allowed,
    ).toBe(false);

    expect(
      checkAgentDeviceShellCommand({
        command:
          'Start-Process -FilePath "C:\\Android\\Sdk\\emulator\\emulator.exe" -ArgumentList "-avd", "Pixel_9"',
        dialect: "powershell",
      }).allowed,
    ).toBe(false);

    expect(
      checkAgentDeviceShellCommand({
        command: 'Start-Process emulator -ArgumentList "-avd Pixel_9 -no-window"',
        dialect: "powershell",
      }),
    ).toEqual({ allowed: true });

    expect(
      checkAgentDeviceShellCommand({
        command: '& "C:\\Android\\Sdk\\emulator\\emulator.exe" -list-avds',
        dialect: "powershell",
      }),
    ).toEqual({ allowed: true });
  });
});
