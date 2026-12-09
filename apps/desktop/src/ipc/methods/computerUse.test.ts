import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { DesktopComputerPrivacyPaneSchema } from "@threadlines/contracts";

import * as DesktopConfig from "../../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "../../app/DesktopLifecycle.ts";
import * as ElectronShell from "../../electron/ElectronShell.ts";
import * as IpcChannels from "../channels.ts";
import {
  MACOS_COMPUTER_PRIVACY_SETTINGS_URLS,
  openComputerPrivacySettings,
  relaunchApp,
} from "./computerUse.ts";

const environmentInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  processArch: "arm64",
  appVersion: "1.2.3",
  appPath: "/repo",
  isPackaged: false,
  resourcesPath: "/repo/resources",
  runningUnderArm64Translation: false,
} satisfies Omit<DesktopEnvironment.MakeDesktopEnvironmentInput, "platform">;

function makeLayer(input: {
  readonly platform: NodeJS.Platform;
  readonly openedUrls: string[];
  readonly relaunchReasons?: string[];
}) {
  return Layer.mergeAll(
    Layer.succeed(ElectronShell.ElectronShell, {
      openExternal: () => Effect.die("unexpected openExternal"),
      openPath: () => Effect.die("unexpected openPath"),
      openScreenClip: () => Effect.die("unexpected openScreenClip"),
      openMacosPrivacySettings: (url) =>
        Effect.sync(() => {
          input.openedUrls.push(url);
          return true;
        }),
      copyText: () => Effect.die("unexpected copyText"),
    } satisfies ElectronShell.ElectronShellShape),
    Layer.succeed(DesktopLifecycle.DesktopLifecycle, {
      relaunch: (reason) =>
        Effect.sync(() => {
          input.relaunchReasons?.push(reason);
        }),
      register: Effect.void,
    } satisfies DesktopLifecycle.DesktopLifecycleShape),
    DesktopEnvironment.layer({ ...environmentInput, platform: input.platform }).pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({}))),
    ),
  );
}

describe("computer use IPC methods", () => {
  it("maps each privacy pane to its fixed System Settings URL", () => {
    assert.deepEqual(MACOS_COMPUTER_PRIVACY_SETTINGS_URLS, {
      accessibility:
        "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
      screen_recording:
        "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
      files_and_folders:
        "x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders",
    });
    // Every URL passes the shell's own privacy-pane check.
    for (const url of Object.values(MACOS_COMPUTER_PRIVACY_SETTINGS_URLS)) {
      assert.isTrue(ElectronShell.parseMacosPrivacySettingsUrl(url)._tag === "Some");
    }
  });

  it("rejects panes outside the schema", () => {
    const isPane = Schema.is(DesktopComputerPrivacyPaneSchema);
    assert.isTrue(isPane("accessibility"));
    assert.isFalse(isPane("camera"));
    assert.isFalse(
      isPane("x-apple.systempreferences:com.apple.preference.security?Privacy_Camera"),
    );
  });

  it.effect("opens the requested pane on macOS", () =>
    Effect.gen(function* () {
      const openedUrls: string[] = [];
      yield* Effect.gen(function* () {
        yield* openComputerPrivacySettings.handler("screen_recording");
        yield* openComputerPrivacySettings.handler("files_and_folders");
      }).pipe(Effect.provide(makeLayer({ platform: "darwin", openedUrls })));

      assert.equal(
        openComputerPrivacySettings.channel,
        IpcChannels.OPEN_COMPUTER_PRIVACY_SETTINGS_CHANNEL,
      );
      assert.deepEqual(openedUrls, [
        MACOS_COMPUTER_PRIVACY_SETTINGS_URLS.screen_recording,
        MACOS_COMPUTER_PRIVACY_SETTINGS_URLS.files_and_folders,
      ]);
    }),
  );

  it.effect("refuses an unknown pane or a URL from the page", () =>
    Effect.gen(function* () {
      const openedUrls: string[] = [];
      const exits = yield* Effect.gen(function* () {
        return [
          yield* Effect.exit(openComputerPrivacySettings.handler("camera")),
          yield* Effect.exit(
            openComputerPrivacySettings.handler(
              "x-apple.systempreferences:com.apple.preference.security?Privacy_Camera",
            ),
          ),
        ];
      }).pipe(Effect.provide(makeLayer({ platform: "darwin", openedUrls })));

      for (const exit of exits) assert.isTrue(Exit.isFailure(exit));
      assert.deepEqual(openedUrls, []);
    }),
  );

  it.effect("does nothing outside macOS", () =>
    Effect.gen(function* () {
      const openedUrls: string[] = [];
      yield* openComputerPrivacySettings
        .handler("accessibility")
        .pipe(Effect.provide(makeLayer({ platform: "win32", openedUrls })));
      assert.deepEqual(openedUrls, []);
    }),
  );

  it.effect("relaunches the app for computer use permissions", () =>
    Effect.gen(function* () {
      const relaunchReasons: string[] = [];
      yield* relaunchApp
        .handler(undefined)
        .pipe(Effect.provide(makeLayer({ platform: "darwin", openedUrls: [], relaunchReasons })));
      assert.equal(relaunchApp.channel, IpcChannels.RELAUNCH_APP_CHANNEL);
      assert.deepEqual(relaunchReasons, ["computer-use-permissions"]);
    }),
  );
});
