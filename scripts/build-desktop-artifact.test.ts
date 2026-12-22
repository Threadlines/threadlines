import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { APP_THREAD_LINK_SCHEMES } from "@threadlines/shared/appThreadLinks";
import {
  DESKTOP_PASSKEY_KEYCHAIN_GROUP_FIELD,
  DESKTOP_RELEASE_APP_ID,
} from "@threadlines/shared/desktopIdentity";

import {
  checkMacHelperArchitectures,
  checkMacMinimumSystemVersion,
  createStagePackageJson,
  createBuildConfig,
  MAC_COMPUTER_USE_HELPER_RESOURCE_PATH,
  MAC_HELPERS,
  resolveGitHubPublishConfig,
  resolveDesktopRuntimeDependencies,
  resolveBuildOptions,
  resolveDesktopBuildIconAssets,
  resolveDesktopProductName,
  resolveDesktopUpdateChannel,
  filterPatchedDependenciesForStage,
  resolveMockUpdateServerPort,
  resolveMockUpdateServerUrl,
  shipsBundledServer,
  stageServer,
  retryTransientElectronPackaging,
  createDesktopArtifactBuildEnv,
  withMacMinimumSystemVersion,
  WINDOWS_INSTALLER_INCLUDE_FILE_NAME,
  WINDOWS_HELPER,
  windowsHelperSignatureScript,
} from "./build-desktop-artifact.ts";
import { BRAND_ASSET_PATHS } from "./lib/brand-assets.ts";

/** A failure the code under test only passes along. */
class TestFailure extends Data.TaggedError("TestFailure")<{ readonly message: string }> {}

it.layer(NodeServices.layer)("build-desktop-artifact", (it) => {
  it("resolves the dedicated nightly updater channel from nightly versions", () => {
    assert.equal(resolveDesktopUpdateChannel("0.0.17-nightly.20260413.42"), "nightly");
    assert.equal(resolveDesktopUpdateChannel("0.0.17"), "latest");
  });

  it("uses one desktop packaging product name across release channels", () => {
    assert.equal(resolveDesktopProductName("0.0.17"), "Threadlines");
    assert.equal(resolveDesktopProductName("0.0.17-nightly.20260413.42"), "Threadlines");
  });

  it("uses one desktop packaging icon set across release channels", () => {
    assert.deepStrictEqual(resolveDesktopBuildIconAssets("0.0.17"), {
      macIconPng: BRAND_ASSET_PATHS.productionMacIconPng,
      macDarkIconPng: BRAND_ASSET_PATHS.productionMacDarkIconPng,
      macLightIconPng: BRAND_ASSET_PATHS.productionMacLightIconPng,
      linuxIconPng: BRAND_ASSET_PATHS.productionLinuxIconPng,
      windowsIconIco: BRAND_ASSET_PATHS.productionWindowsIconIco,
    });

    assert.deepStrictEqual(resolveDesktopBuildIconAssets("0.0.17-nightly.20260413.42"), {
      macIconPng: BRAND_ASSET_PATHS.productionMacIconPng,
      macDarkIconPng: BRAND_ASSET_PATHS.productionMacDarkIconPng,
      macLightIconPng: BRAND_ASSET_PATHS.productionMacLightIconPng,
      linuxIconPng: BRAND_ASSET_PATHS.productionLinuxIconPng,
      windowsIconIco: BRAND_ASSET_PATHS.productionWindowsIconIco,
    });
  });

  it("omits bundled workspace packages from staged desktop dependencies", () => {
    assert.deepStrictEqual(
      resolveDesktopRuntimeDependencies(
        {
          "@effect/platform-node": "catalog:",
          "@threadlines/contracts": "workspace:*",
          "@threadlines/shared": "workspace:*",
          "@threadlines/ssh": "workspace:*",
          "@threadlines/tailscale": "workspace:*",
          effect: "catalog:",
          electron: "41.5.0",
        },
        {
          "@effect/platform-node": "4.0.0-beta.59",
          effect: "4.0.0-beta.59",
        },
      ),
      {
        "@effect/platform-node": "4.0.0-beta.59",
        effect: "4.0.0-beta.59",
      },
    );
  });

  it("ships the bundled server only in the Windows app", () => {
    assert.isTrue(shipsBundledServer("win"));
    assert.isFalse(shipsBundledServer("mac"));
    assert.isFalse(shipsBundledServer("linux"));
  });

  it.effect("stages either server build in the same place, with the web client", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "threadlines-stage-server-" });
      const serverDist = path.join(root, "dist");
      const bundledDist = path.join(root, "dist-bundled");
      yield* fs.makeDirectory(path.join(serverDist, "client"), { recursive: true });
      yield* fs.makeDirectory(bundledDist);
      yield* fs.writeFileString(path.join(serverDist, "client/index.html"), "client");
      yield* fs.writeFileString(path.join(serverDist, "bin.mjs"), "imports libraries");
      yield* fs.writeFileString(path.join(serverDist, "bin-a.mjs"), "imports libraries");
      yield* fs.writeFileString(path.join(bundledDist, "bin.mjs"), "bundled");
      const stage = Effect.fn(function* (bundledServerDist: string | undefined) {
        const target = path.join(root, bundledServerDist === undefined ? "stage" : "stage-bundled");
        yield* stageServer({ serverDist, bundledServerDist, target });
        return {
          files: (yield* fs.readDirectory(target, { recursive: true })).toSorted(),
          entry: yield* fs.readFileString(path.join(target, "bin.mjs")),
        };
      });

      const clientIndex = path.join("client", "index.html");
      assert.deepStrictEqual(yield* stage(undefined), {
        files: ["bin-a.mjs", "bin.mjs", "client", clientIndex],
        entry: "imports libraries",
      });
      assert.deepStrictEqual(yield* stage(bundledDist), {
        files: ["bin.mjs", "client", clientIndex],
        entry: "bundled",
      });
    }),
  );

  it("keeps only staged dependency patches", () => {
    assert.deepStrictEqual(
      filterPatchedDependenciesForStage(
        {
          "@effect/vitest@4.0.0-beta.59": "patches/@effect__vitest@4.0.0-beta.59.patch",
          "effect@4.0.0-beta.59": "patches/effect@4.0.0-beta.59.patch",
        },
        ["effect", "electron"],
      ),
      {
        "effect@4.0.0-beta.59": "patches/effect@4.0.0-beta.59.patch",
      },
    );
  });

  it.effect("retries Electron packaging only after transient network failures", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const result = yield* retryTransientElectronPackaging(
        Effect.suspend(() => {
          attempts += 1;
          return attempts < 3
            ? Effect.fail(new TestFailure({ message: "socket hang up" }))
            : Effect.succeed("built");
        }),
      );

      assert.equal(result, "built");
      assert.equal(attempts, 3);
    }),
  );

  it.effect("retries Electron packaging when Apple's timestamp server drops a signature", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const result = yield* retryTransientElectronPackaging(
        Effect.suspend(() => {
          attempts += 1;
          return attempts < 2
            ? Effect.fail(
                new TestFailure({
                  message:
                    "Command failed: codesign --sign ... locale.pak\nlocale.pak: A timestamp was expected but was not found.",
                }),
              )
            : Effect.succeed("built");
        }),
      );

      assert.equal(result, "built");
      assert.equal(attempts, 2);
    }),
  );

  it.effect(
    "retries Electron packaging when Windows SignTool hits a wrapped timestamp-server error",
    () =>
      Effect.gen(function* () {
        let attempts = 0;
        const result = yield* retryTransientElectronPackaging(
          Effect.suspend(() => {
            attempts += 1;
            return attempts < 2
              ? Effect.fail(
                  new TestFailure({
                    message:
                      "SignTool Error: The specified timestamp server either could not be reached or\r\nreturned an invalid response.\r\nSignTool Error: An error occurred while attempting to sign: OpenConsole.exe",
                  }),
                )
              : Effect.succeed("built");
          }),
        );

        assert.equal(result, "built");
        assert.equal(attempts, 2);
      }),
  );

  it.effect("does not retry non-network packaging failures", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const exit = yield* retryTransientElectronPackaging(
        Effect.suspend(() => {
          attempts += 1;
          return Effect.fail(new TestFailure({ message: "production dependency not found" }));
        }),
      ).pipe(Effect.exit);

      assert.equal(exit._tag, "Failure");
      assert.equal(attempts, 1);
    }),
  );

  it("falls back to the default mock update port when the configured port is blank", () => {
    assert.equal(resolveMockUpdateServerUrl(undefined), "http://localhost:3000");
    assert.equal(resolveMockUpdateServerUrl(4123), "http://localhost:4123");
  });

  it.effect("normalizes mock update server ports from env-style strings", () =>
    Effect.gen(function* () {
      assert.equal(yield* resolveMockUpdateServerPort(undefined), undefined);
      assert.equal(yield* resolveMockUpdateServerPort(""), undefined);
      assert.equal(yield* resolveMockUpdateServerPort("   "), undefined);
      assert.equal(yield* resolveMockUpdateServerPort("4123"), 4123);
    }),
  );

  it.effect("rejects non-numeric or out-of-range mock update ports", () =>
    Effect.gen(function* () {
      const invalidPorts = ["abc", "12.5", "0", "65536"];
      for (const port of invalidPorts) {
        const exit = yield* Effect.exit(resolveMockUpdateServerPort(port));
        assert.equal(exit._tag, "Failure");
      }
    }),
  );

  it.effect("names artifacts with an operating system token on every platform", () =>
    Effect.gen(function* () {
      for (const [platform, target] of [
        ["mac", "dmg"],
        ["win", "nsis"],
        ["linux", "AppImage"],
      ] as const) {
        const buildConfig = yield* createBuildConfig(
          platform,
          target,
          "0.0.19",
          false,
          false,
          undefined,
        );

        assert.equal(buildConfig.artifactName, "Threadlines-${version}-${os}-${arch}.${ext}");
      }
    }),
  );

  it.effect("declares each channel's own thread link scheme", () =>
    Effect.gen(function* () {
      for (const [version, scheme] of [
        ["0.9.0", "threadlines"],
        ["0.9.0-nightly.20261102.4", "threadlines-nightly"],
      ] as const) {
        for (const [platform, target] of [
          ["mac", "dmg"],
          ["win", "nsis"],
          ["linux", "AppImage"],
        ] as const) {
          const buildConfig = yield* createBuildConfig(
            platform,
            target,
            version,
            false,
            false,
            undefined,
          );
          assert.deepStrictEqual(buildConfig.protocols, [
            { name: "Threadlines thread link", schemes: [scheme] },
          ]);
        }
      }
    }),
  );

  it.effect(
    "has the Windows uninstaller take back only the link schemes this install claimed",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stageResourcesDir = yield* fs.makeTempDirectoryScoped({
          prefix: "threadlines-nsis-include-stage-",
        });
        const buildConfig = yield* createBuildConfig(
          "win",
          "nsis",
          "0.9.0",
          false,
          false,
          undefined,
          stageResourcesDir,
        );
        const include = String((buildConfig.nsis as Record<string, unknown>).include);
        assert.equal(
          include.replaceAll("\\", "/"),
          `${stageResourcesDir.replaceAll("\\", "/")}/${WINDOWS_INSTALLER_INCLUDE_FILE_NAME}`,
        );
        const macConfig = yield* createBuildConfig("mac", "dmg", "0.9.0", false, false, undefined);
        assert.equal(macConfig.nsis, undefined);

        // The script the staged include is copied from: every channel's scheme,
        // removed only when it still starts this install's exe, never on update.
        const script = yield* fs.readFileString(
          fileURLToPath(
            new URL(
              `../apps/desktop/resources/${WINDOWS_INSTALLER_INCLUDE_FILE_NAME}`,
              import.meta.url,
            ),
          ),
        );
        assert.include(script, "!macro customUnInstall");
        assert.include(script, "${IfNot} ${isUpdated}");
        assert.include(
          script,
          `\${If} $0 == '"$INSTDIR\\\${APP_EXECUTABLE_FILENAME}" "%1"'\n    DeleteRegKey HKCU "Software\\Classes\\\${SCHEME}"`,
        );
        for (const scheme of Object.values(APP_THREAD_LINK_SCHEMES)) {
          assert.include(script, `!insertmacro threadlinesRemoveLinkScheme "${scheme}"`);
        }
      }),
  );

  it.effect("tells a Mac too old for this Electron that no update is waiting", () =>
    Effect.gen(function* () {
      // electron-updater compares the manifest's minimum with os.release(),
      // the Darwin version: 22 is macOS 13, where Electron 44+ starts.
      const manifest = withMacMinimumSystemVersion(
        [
          "version: 0.9.0",
          "files:",
          "  - url: Threadlines-0.9.0-mac-arm64.zip",
          "    sha512: abc",
          "    size: 1",
          "releaseDate: '2026-10-30T00:00:00.000Z'",
        ].join("\n"),
        "latest-mac.yml",
      );
      assert.include(manifest, "minimumSystemVersion: '22.0.0'");
      assert.include(manifest, "url: Threadlines-0.9.0-mac-arm64.zip");

      const plist = (version: string) =>
        `<dict><key>LSMinimumSystemVersion</key>\n<string>${version}</string></dict>`;
      assert.isNull(checkMacMinimumSystemVersion(plist("13.0")));
      assert.include(checkMacMinimumSystemVersion(plist("14.0")) ?? "", "macOS 14.0");

      // The Electron this repo installs, where its binary is downloaded.
      const fs = yield* FileSystem.FileSystem;
      const installedPlist = fileURLToPath(
        new URL(
          "../apps/desktop/node_modules/electron/dist/Electron.app/Contents/Info.plist",
          import.meta.url,
        ),
      );
      if (yield* fs.exists(installedPlist)) {
        assert.isNull(checkMacMinimumSystemVersion(yield* fs.readFileString(installedPlist)));
      }
    }),
  );

  it.effect("ships the inspection helper only for x64 and verifies it after packaging", () =>
    Effect.gen(function* () {
      for (const arch of ["x64", "arm64"] as const) {
        const build = yield* createBuildConfig(
          "win",
          "nsis",
          "0.0.2",
          false,
          false,
          undefined,
          undefined,
          undefined,
          arch,
        );
        const files = build.extraResources as { from: string; to: string }[];
        assert.deepStrictEqual(
          files.filter(
            (f) => f.to === WINDOWS_HELPER || f.to === "bin/threadlines-win32-focus.node",
          ),
          arch === "x64"
            ? [WINDOWS_HELPER, "bin/threadlines-win32-focus.node"].map((to) => ({
                from: "apps/desktop/resources/" + to,
                to,
              }))
            : [],
        );
      }
      assert.match(
        windowsHelperSignatureScript(true),
        /Invoke-TrustedSigning .*Get-AuthenticodeSignature/,
      );
      assert.notMatch(windowsHelperSignatureScript(false), /Invoke-TrustedSigning/);
      assert.match(windowsHelperSignatureScript(false), /Get-AuthenticodeSignature .*'Valid'/);
    }),
  );
  it.effect("pairs the default Windows installer with a portable zip", () =>
    Effect.gen(function* () {
      const nsisConfig = yield* createBuildConfig("win", "nsis", "0.0.2", false, false, undefined);
      assert.deepStrictEqual((nsisConfig.win as Record<string, unknown>).target, ["nsis", "zip"]);

      const portableConfig = yield* createBuildConfig(
        "win",
        "portable",
        "0.0.2",
        false,
        false,
        undefined,
      );
      assert.deepStrictEqual((portableConfig.win as Record<string, unknown>).target, ["portable"]);
    }),
  );

  it.effect("keeps Windows executable resource editing enabled for unsigned builds", () =>
    Effect.gen(function* () {
      const buildConfig = yield* createBuildConfig("win", "nsis", "0.0.2", false, false, undefined);
      const winConfig = buildConfig.win as Record<string, unknown>;

      assert.equal(buildConfig.appId, DESKTOP_RELEASE_APP_ID);
      assert.equal(winConfig.icon, "icon.ico");
      assert.equal(winConfig.signExecutable, undefined);
      assert.equal(winConfig.signAndEditExecutable, undefined);
      assert.equal(winConfig.azureSignOptions, undefined);
      assert.deepStrictEqual(buildConfig.extraResources, [
        {
          from: "apps/desktop/resources/icon.ico",
          to: "icon.ico",
        },
      ]);
    }),
  );

  it.effect("configures Azure Trusted Signing for signed Windows builds", () =>
    Effect.gen(function* () {
      const buildConfig = yield* createBuildConfig(
        "win",
        "nsis",
        "0.0.2",
        true,
        false,
        undefined,
      ).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                AZURE_TRUSTED_SIGNING_PUBLISHER_NAME: "Wilfredo Leon",
                AZURE_TRUSTED_SIGNING_ENDPOINT: "https://eus.codesigning.azure.net",
                AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME: "threadlinespublic",
                AZURE_TRUSTED_SIGNING_ACCOUNT_NAME: "threadlinessigning",
              },
            }),
          ),
        ),
      );
      const winConfig = buildConfig.win as Record<string, unknown>;

      assert.deepStrictEqual(winConfig.azureSignOptions, {
        publisherName: "Wilfredo Leon",
        endpoint: "https://eus.codesigning.azure.net",
        certificateProfileName: "threadlinespublic",
        codeSigningAccountName: "threadlinessigning",
        fileDigest: "SHA256",
        timestampDigest: "SHA256",
        timestampRfc3161: "http://timestamp.acs.microsoft.com",
      });
    }),
  );

  it.effect("ad-hoc signs unsigned macOS artifacts for Squirrel updater validation", () =>
    Effect.gen(function* () {
      const buildConfig = yield* createBuildConfig("mac", "dmg", "0.0.19", false, false, undefined);
      const macConfig = buildConfig.mac as Record<string, unknown>;

      assert.equal(buildConfig.appId, DESKTOP_RELEASE_APP_ID);
      assert.deepStrictEqual(macConfig.target, ["dmg", "zip"]);
      assert.equal(macConfig.identity, "-");
      assert.equal(macConfig.hardenedRuntime, false);
      assert.equal(macConfig.gatekeeperAssess, false);
      assert.equal(macConfig.notarize, undefined);
      assert.equal(macConfig.extraResources, undefined);
      // Dictation records from the microphone and computer use captures approved
      // app windows, so every Mac build declares both usage descriptions.
      assert.deepStrictEqual(macConfig.extendInfo, {
        NSMicrophoneUsageDescription: "Threadlines uses the microphone for dictation.",
        NSScreenCaptureUsageDescription:
          "Threadlines captures windows of apps you approve for agent computer use.",
      });
    }),
  );

  it.effect("ships the staged adaptive macOS icon when Assets.car was produced", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stageResourcesDir = yield* fs.makeTempDirectoryScoped({
        prefix: "threadlines-adaptive-icon-stage-",
      });
      yield* fs.writeFileString(`${stageResourcesDir}/Assets.car`, "car");

      const buildConfig = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.0.19",
        false,
        false,
        undefined,
        stageResourcesDir,
      );
      const macConfig = buildConfig.mac as Record<string, unknown>;
      const normalizePath = (value: unknown) => String(value).replaceAll("\\", "/");
      const extraResources = macConfig.extraResources as Array<Record<string, unknown>>;

      assert.equal(extraResources.length, 1);
      assert.equal(
        normalizePath(extraResources[0]?.from),
        `${stageResourcesDir.replaceAll("\\", "/")}/Assets.car`,
      );
      assert.equal(extraResources[0]?.to, "Assets.car");
      assert.deepStrictEqual(macConfig.extendInfo, {
        CFBundleIconName: "AppIcon",
        NSMicrophoneUsageDescription: "Threadlines uses the microphone for dictation.",
        NSScreenCaptureUsageDescription:
          "Threadlines captures windows of apps you approve for agent computer use.",
      });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "ships every staged macOS helper outside app.asar, and checks each before notarizing",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stageResourcesDir = yield* fs.makeTempDirectoryScoped({
          prefix: "threadlines-mac-helpers-stage-",
        });
        yield* fs.makeDirectory(`${stageResourcesDir}/bin`, { recursive: true });
        for (const helper of MAC_HELPERS) {
          yield* fs.writeFileString(`${stageResourcesDir}/${helper.resourcePath}`, "bin");
        }
        const config = yield* createBuildConfig(
          "mac",
          "dmg",
          "0.0.19",
          true,
          false,
          undefined,
          stageResourcesDir,
        );
        const resources = (config.mac as Record<string, unknown>).extraResources as Array<
          Record<string, unknown>
        >;
        assert.deepStrictEqual(
          resources.map((entry) => entry.to),
          ["bin/threadlines-computer-use", "bin/threadlines-storage-measure"],
        );
        const { BUNDLED_MAC_HELPERS } = createRequire(import.meta.url)(
          "../apps/desktop/resources/notarize-after-sign.cjs",
        ) as { readonly BUNDLED_MAC_HELPERS: ReadonlyArray<{ readonly fileName: string }> };
        assert.deepStrictEqual(
          BUNDLED_MAC_HELPERS.map((helper) => `bin/${helper.fileName}`),
          MAC_HELPERS.map((helper) => helper.resourcePath),
        );
      }).pipe(Effect.scoped),
  );

  it.effect("ships the staged macOS computer-use helper outside app.asar", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stageResourcesDir = yield* fs.makeTempDirectoryScoped({
        prefix: "threadlines-mac-helper-stage-",
      });
      yield* fs.makeDirectory(`${stageResourcesDir}/bin`, { recursive: true });
      yield* fs.writeFileString(
        `${stageResourcesDir}/${MAC_COMPUTER_USE_HELPER_RESOURCE_PATH}`,
        "bin",
      );

      const normalizePath = (value: unknown) => String(value).replaceAll("\\", "/");
      const helperOnlyConfig = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.0.19",
        false,
        false,
        undefined,
        stageResourcesDir,
      );
      const helperOnlyResources = (helperOnlyConfig.mac as Record<string, unknown>)
        .extraResources as Array<Record<string, unknown>>;
      assert.equal(helperOnlyResources.length, 1);
      assert.equal(
        normalizePath(helperOnlyResources[0]?.from),
        `${stageResourcesDir.replaceAll("\\", "/")}/${MAC_COMPUTER_USE_HELPER_RESOURCE_PATH}`,
      );
      assert.equal(helperOnlyResources[0]?.to, MAC_COMPUTER_USE_HELPER_RESOURCE_PATH);

      // Coexists cleanly with Assets.car when both are staged.
      yield* fs.writeFileString(`${stageResourcesDir}/Assets.car`, "car");
      const combinedConfig = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.0.19",
        true,
        false,
        undefined,
        stageResourcesDir,
      );
      const combinedResources = (combinedConfig.mac as Record<string, unknown>)
        .extraResources as Array<Record<string, unknown>>;
      assert.deepStrictEqual(
        combinedResources.map((entry) => entry.to),
        ["Assets.car", MAC_COMPUTER_USE_HELPER_RESOURCE_PATH],
      );

      // Non-macOS targets never include the macOS Swift helper.
      const linuxConfig = yield* createBuildConfig(
        "linux",
        "AppImage",
        "0.0.19",
        false,
        false,
        undefined,
        stageResourcesDir,
      );
      assert.equal(linuxConfig.extraResources, undefined);
      const winConfig = yield* createBuildConfig(
        "win",
        "nsis",
        "0.0.19",
        false,
        false,
        undefined,
        stageResourcesDir,
      );
      assert.deepStrictEqual(winConfig.extraResources, [
        {
          from: "apps/desktop/resources/icon.ico",
          to: "icon.ico",
        },
      ]);
    }).pipe(Effect.scoped),
  );

  it("checks bundled macOS helper architectures against the target arch", () => {
    assert.isNull(checkMacHelperArchitectures("x86_64 arm64\n", "arm64"));
    assert.isNull(checkMacHelperArchitectures("x86_64 arm64", "x64"));
    assert.isNull(checkMacHelperArchitectures("x86_64 arm64", "universal"));
    assert.isNull(checkMacHelperArchitectures("arm64", "arm64"));
    assert.isNull(checkMacHelperArchitectures("x86_64", "x64"));
    assert.include(checkMacHelperArchitectures("arm64", "x64") ?? "", "x86_64");
    assert.include(checkMacHelperArchitectures("arm64", "universal") ?? "", "x86_64");
    assert.include(checkMacHelperArchitectures("x86_64", "arm64") ?? "", "arm64");
    assert.include(checkMacHelperArchitectures("x86_64", "universal") ?? "", "arm64");
    assert.include(checkMacHelperArchitectures("", "universal") ?? "", "none");
  });

  it.effect("enables hardened runtime and notarization for signed macOS artifacts", () =>
    Effect.gen(function* () {
      const buildConfig = yield* createBuildConfig("mac", "dmg", "0.0.19", true, false, undefined);
      const macConfig = buildConfig.mac as Record<string, unknown>;

      assert.equal(buildConfig.appId, DESKTOP_RELEASE_APP_ID);
      assert.deepStrictEqual(macConfig.target, ["dmg", "zip"]);
      assert.equal(macConfig.identity, undefined);
      assert.equal(macConfig.hardenedRuntime, true);
      assert.equal(macConfig.gatekeeperAssess, true);
      assert.equal(macConfig.entitlements, "apps/desktop/resources/entitlements.mac.plist");
      assert.equal(
        macConfig.entitlementsInherit,
        "apps/desktop/resources/entitlements.mac.inherit.plist",
      );
      assert.equal(macConfig.notarize, false);
      assert.equal(buildConfig.afterSign, "apps/desktop/resources/notarize-after-sign.cjs");
    }),
  );

  it.effect("signs only the main app with passkey entitlements and embeds their profile", () =>
    Effect.gen(function* () {
      const stageResourcesDir = "/tmp/threadlines-stage/apps/desktop/resources";
      const buildConfig = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.0.19",
        true,
        false,
        undefined,
        stageResourcesDir,
        {
          provisioningProfile: "/tmp/threadlines.provisionprofile",
          entitlementsFileName: "entitlements.mac.passkeys.plist",
        },
      );
      const macConfig = buildConfig.mac as Record<string, unknown>;
      const normalizePath = (value: unknown) => String(value).replaceAll("\\", "/");

      assert.equal(macConfig.provisioningProfile, "/tmp/threadlines.provisionprofile");
      assert.equal(macConfig.forceCodeSigning, true);
      assert.equal(
        normalizePath(macConfig.entitlements),
        "/tmp/threadlines-stage/apps/desktop/resources/entitlements.mac.passkeys.plist",
      );
      assert.equal(
        normalizePath(macConfig.entitlementsInherit),
        "/tmp/threadlines-stage/apps/desktop/resources/entitlements.mac.inherit.plist",
      );
      // The app finds its keychain group where the build wrote it.
      const stagePackageJson = createStagePackageJson({
        appVersion: "0.0.19",
        commitHash: "abcdef123456",
        build: buildConfig,
        dependencies: {},
        electronVersion: "45.1.0",
        overrides: {},
        passkeyKeychainGroup: "ABCDE12345.dev.threadlines.app.webauthn",
      });
      assert.equal(
        stagePackageJson[DESKTOP_PASSKEY_KEYCHAIN_GROUP_FIELD],
        "ABCDE12345.dev.threadlines.app.webauthn",
      );
    }),
  );

  it.effect("uses staged absolute resource paths for signed macOS artifact builds", () =>
    Effect.gen(function* () {
      const stageResourcesDir = "/tmp/threadlines-stage/apps/desktop/resources";
      const buildConfig = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.0.19",
        true,
        false,
        undefined,
        stageResourcesDir,
      );
      const macConfig = buildConfig.mac as Record<string, unknown>;
      const normalizePath = (value: unknown) => String(value).replaceAll("\\", "/");

      assert.equal(
        normalizePath(macConfig.entitlements),
        "/tmp/threadlines-stage/apps/desktop/resources/entitlements.mac.plist",
      );
      assert.equal(
        normalizePath(macConfig.entitlementsInherit),
        "/tmp/threadlines-stage/apps/desktop/resources/entitlements.mac.inherit.plist",
      );
      assert.equal(
        normalizePath(buildConfig.afterSign),
        "/tmp/threadlines-stage/apps/desktop/resources/notarize-after-sign.cjs",
      );
    }),
  );

  it("uses Threadlines branding while preserving release app identity in staged package metadata", () => {
    const stagePackageJson = createStagePackageJson({
      appVersion: "0.0.7",
      commitHash: "abcdef123456",
      build: { appId: DESKTOP_RELEASE_APP_ID },
      dependencies: { effect: "4.0.0-beta.59" },
      electronVersion: "41.5.0",
      overrides: { vite: "^8.0.0" },
    });

    assert.equal(stagePackageJson.name, "threadlines");
    assert.equal(stagePackageJson.threadlinesCommitHash, "abcdef123456");
    assert.equal("badcodeCommitHash" in stagePackageJson, false);
    assert.equal("t3codeCommitHash" in stagePackageJson, false);
    assert.equal(stagePackageJson.author, "Threadlines");
    assert.deepStrictEqual(stagePackageJson.build, { appId: DESKTOP_RELEASE_APP_ID });
    assert.match(stagePackageJson.packageManager, /^pnpm@/u);
  });

  it("injects the artifact version into desktop build-time version env", () => {
    assert.deepStrictEqual(
      createDesktopArtifactBuildEnv("0.0.21-nightly.20260622.128", {
        PATH: "/bin",
        APP_VERSION: "0.0.21-nightly.20260622.127",
      }),
      {
        PATH: "/bin",
        APP_VERSION: "0.0.21-nightly.20260622.128",
        THREADLINES_APP_VERSION: "0.0.21-nightly.20260622.128",
        VITE_APP_VERSION: "0.0.21-nightly.20260622.128",
      },
    );

    assert.deepStrictEqual(
      createDesktopArtifactBuildEnv("0.0.21", { PATH: "/bin" }, { platform: "mac" }),
      {
        PATH: "/bin",
        APP_VERSION: "0.0.21",
        THREADLINES_APP_VERSION: "0.0.21",
        VITE_APP_VERSION: "0.0.21",
        THREADLINES_UNIVERSAL_MAC_HELPER: "1",
      },
    );

    assert.equal(
      createDesktopArtifactBuildEnv("0.0.21", { PATH: "/bin" }, { platform: "linux" })
        .THREADLINES_UNIVERSAL_MAC_HELPER,
      undefined,
    );
    assert.equal(
      createDesktopArtifactBuildEnv("0.0.21", { PATH: "/bin" }, { platform: "win" })
        .THREADLINES_UNIVERSAL_MAC_HELPER,
      undefined,
    );
  });

  it("prefers the Threadlines update repository env var over GitHub defaults", () => {
    assert.deepStrictEqual(
      resolveGitHubPublishConfig("latest", {
        THREADLINES_DESKTOP_UPDATE_REPOSITORY: "threadlines/app",
        GITHUB_REPOSITORY: "fallback/repo",
      }),
      {
        provider: "github",
        owner: "threadlines",
        repo: "app",
        releaseType: "release",
      },
    );
  });

  it("falls back to the GitHub repository env var", () => {
    assert.deepStrictEqual(
      resolveGitHubPublishConfig("latest", {
        BADCODE_DESKTOP_UPDATE_REPOSITORY: "badcuban/badcode",
        T3CODE_DESKTOP_UPDATE_REPOSITORY: "legacy/threadlines",
        GITHUB_REPOSITORY: "fallback/repo",
      }),
      {
        provider: "github",
        owner: "fallback",
        repo: "repo",
        releaseType: "release",
      },
    );
  });

  it("ignores legacy update repository env vars when GitHub repository is absent", () => {
    assert.deepStrictEqual(
      resolveGitHubPublishConfig("nightly", {
        T3CODE_DESKTOP_UPDATE_REPOSITORY: "legacy/threadlines",
      }),
      undefined,
    );
  });

  it.effect("prefers Threadlines desktop env aliases over BadCode and legacy T3Code aliases", () =>
    Effect.gen(function* () {
      const resolved = yield* resolveBuildOptions({
        platform: Option.none(),
        target: Option.none(),
        arch: Option.none(),
        buildVersion: Option.none(),
        outputDir: Option.none(),
        skipBuild: Option.none(),
        keepStage: Option.none(),
        signed: Option.none(),
        verbose: Option.none(),
        mockUpdates: Option.none(),
        mockUpdateServerPort: Option.none(),
      }).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                THREADLINES_DESKTOP_PLATFORM: "linux",
                BADCODE_DESKTOP_PLATFORM: "win",
                T3CODE_DESKTOP_PLATFORM: "mac",
                THREADLINES_DESKTOP_TARGET: "AppImage",
                BADCODE_DESKTOP_TARGET: "nsis",
                T3CODE_DESKTOP_TARGET: "dmg",
                THREADLINES_DESKTOP_ARCH: "arm64",
                BADCODE_DESKTOP_ARCH: "x64",
                T3CODE_DESKTOP_ARCH: "arm64",
                THREADLINES_DESKTOP_VERSION: "0.0.8",
                BADCODE_DESKTOP_VERSION: "0.0.7",
                T3CODE_DESKTOP_VERSION: "0.0.6",
                THREADLINES_DESKTOP_OUTPUT_DIR: "threadlines-release",
                BADCODE_DESKTOP_OUTPUT_DIR: "compat-release",
                T3CODE_DESKTOP_OUTPUT_DIR: "legacy-release",
                THREADLINES_DESKTOP_SKIP_BUILD: "false",
                BADCODE_DESKTOP_SKIP_BUILD: "true",
                T3CODE_DESKTOP_SKIP_BUILD: "false",
              },
            }),
          ),
        ),
      );

      assert.equal(resolved.platform, "linux");
      assert.equal(resolved.target, "AppImage");
      assert.equal(resolved.arch, "arm64");
      assert.equal(resolved.version, "0.0.8");
      assert.equal(resolved.outputDir.endsWith("threadlines-release"), true);
      assert.equal(resolved.skipBuild, false);
    }),
  );

  it.effect("falls back to legacy T3Code desktop env aliases", () =>
    Effect.gen(function* () {
      const resolved = yield* resolveBuildOptions({
        platform: Option.none(),
        target: Option.none(),
        arch: Option.none(),
        buildVersion: Option.none(),
        outputDir: Option.none(),
        skipBuild: Option.none(),
        keepStage: Option.none(),
        signed: Option.none(),
        verbose: Option.none(),
        mockUpdates: Option.none(),
        mockUpdateServerPort: Option.none(),
      }).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                T3CODE_DESKTOP_PLATFORM: "win",
                T3CODE_DESKTOP_TARGET: "nsis",
                T3CODE_DESKTOP_ARCH: "x64",
                T3CODE_DESKTOP_VERSION: "0.0.6",
                T3CODE_DESKTOP_SKIP_BUILD: "true",
              },
            }),
          ),
        ),
      );

      assert.equal(resolved.platform, "win");
      assert.equal(resolved.target, "nsis");
      assert.equal(resolved.arch, "x64");
      assert.equal(resolved.version, "0.0.6");
      assert.equal(resolved.skipBuild, true);
    }),
  );

  it.effect("preserves explicit false boolean flags over true env defaults", () =>
    Effect.gen(function* () {
      const resolved = yield* resolveBuildOptions({
        platform: Option.some("mac"),
        target: Option.none(),
        arch: Option.some("arm64"),
        buildVersion: Option.none(),
        outputDir: Option.some("release-test"),
        skipBuild: Option.some(false),
        keepStage: Option.some(false),
        signed: Option.some(false),
        verbose: Option.some(false),
        mockUpdates: Option.some(false),
        mockUpdateServerPort: Option.none(),
      }).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                BADCODE_DESKTOP_SKIP_BUILD: "true",
                BADCODE_DESKTOP_KEEP_STAGE: "true",
                BADCODE_DESKTOP_SIGNED: "true",
                BADCODE_DESKTOP_VERBOSE: "true",
                BADCODE_DESKTOP_MOCK_UPDATES: "true",
              },
            }),
          ),
        ),
      );

      assert.equal(resolved.skipBuild, false);
      assert.equal(resolved.keepStage, false);
      assert.equal(resolved.signed, false);
      assert.equal(resolved.verbose, false);
      assert.equal(resolved.mockUpdates, false);
    }),
  );
});
