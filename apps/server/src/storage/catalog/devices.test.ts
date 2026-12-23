// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { androidSource, deviceKey, emulatorRuns } from "./android.ts";
import { simulatorSource } from "./simulators.ts";
import {
  clearSource,
  describeSource,
  fakeRun,
  GB,
  hostAt,
  makeHome,
  put,
  recordingClearing,
  size,
} from "./testKit.ts";

describe("Android", () => {
  const setUp = (options?: {
    readonly commands?: ReadonlyArray<string>;
    readonly claimed?: ReadonlyArray<string> | null;
    readonly brokenConfig?: boolean;
  }) =>
    Effect.gen(function* () {
      const home = yield* makeHome;
      const sdk = NodePath.join(home, "Library/Android/sdk");
      const avd = NodePath.join(home, ".android/avd");
      const images = [
        "android-36/google_apis/arm64-v8a",
        "android-37.0/google_apis_playstore/arm64-v8a",
      ];
      for (const image of images) {
        put(NodePath.join(sdk, "system-images", image, "source.properties"));
      }
      put(NodePath.join(avd, "Pixel_9.ini"), `avd.ini.encoding=UTF-8\npath=${avd}/Pixel_9.avd\n`);
      put(
        NodePath.join(avd, "Pixel_9.avd/config.ini"),
        options?.brokenConfig
          ? "hw.ramSize = 2048\n"
          : "avd.ini.displayname = Pixel 9\nimage.sysdir.1 = system-images/android-37.0/google_apis_playstore/arm64-v8a/\n",
      );
      const { asked, clearing } = recordingClearing();
      const source = androidSource({
        host: hostAt(home),
        clearing,
        processes: Effect.succeed(
          (options?.commands ?? []).map((command) => ({ pid: 10, ppid: 1, command })),
        ),
        claimed: Effect.succeed(
          options?.claimed === null ? null : new Set((options?.claimed ?? []).map(deviceKey)),
        ),
      });
      const sizes = new Map([
        ["android-emulators:Pixel_9", size(`${avd}/Pixel_9.avd`, 6)],
        [`android-images:system-images/${images[0]}`, size("b", 2)],
        [`android-images:system-images/${images[1]}`, size("c", 3)],
        ["android-tools", size("d", 1)],
      ]);
      return { home, sdk, avd, asked, source, sizes };
    });

  it.effect("offers emulators, and only the images none of them uses", () =>
    Effect.gen(function* () {
      const { sdk, avd, asked, source, sizes } = yield* setUp();
      const { lines, items } = yield* describeSource(source, sizes);
      assert.deepStrictEqual(
        lines.map(({ id, bytes }) => [id, bytes]),
        [
          ["android-emulators", 6 * GB],
          ["android-images", 5 * GB],
          ["android-tools", GB],
        ],
      );
      assert.deepStrictEqual(
        items.map(({ item }) => item.parts.map(({ title }) => title)),
        [["Pixel 9"], ["Android 36, google apis"]],
      );

      assert.strictEqual((yield* clearSource(source, "android-images", sizes))?.freedBytes, 2 * GB);
      assert.deepStrictEqual(asked, [
        NodePath.join(sdk, "system-images/android-36/google_apis/arm64-v8a"),
      ]);
      const outcome = yield* clearSource(source, "android-emulators", sizes, ["Pixel_9"]);
      assert.deepStrictEqual(outcome?.clearedPartIds, ["Pixel_9"]);
      assert.isDefined(outcome?.sizes);
      assert.strictEqual(asked.at(-1), NodePath.join(avd, "Pixel_9.avd"));
      assert.isFalse(NodeFs.existsSync(NodePath.join(avd, "Pixel_9.ini")));
    }),
  );

  it.effect("offers no image when it can't tell which one an emulator uses", () =>
    Effect.gen(function* () {
      const { source, sizes } = yield* setUp({ brokenConfig: true });
      const { items } = yield* describeSource(source, sizes);
      assert.deepStrictEqual(
        items.map(({ item }) => item.id),
        ["android-emulators"],
      );
    }),
  );

  it.effect("offers and deletes no image while an emulator's own file can't be read", () =>
    Effect.gen(function* () {
      const { avd, asked, source, sizes } = yield* setUp();
      const collected = yield* source.collect;
      // A folder in its place can't be read as a file.
      NodeFs.mkdirSync(NodePath.join(avd, "Old_phone.ini"));
      const cleared = yield* collected.clear({
        itemId: "android-images",
        partIds: null,
        paths: [],
        sizes,
        scannedFromMs: 0,
        progress: () => Effect.void,
      })!;
      assert.strictEqual(cleared.status, "skipped");
      assert.deepStrictEqual(asked, []);
      const { items } = yield* describeSource(source, sizes);
      assert.deepStrictEqual(
        items.map(({ item }) => item.id),
        ["android-emulators"],
      );
    }),
  );

  it.effect("keeps an emulator that runs or that a thread has", () =>
    Effect.gen(function* () {
      for (const options of [
        {
          commands: [
            "/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64 -avd Pixel_9 -no-window",
          ],
        },
        { claimed: ["Pixel 9"] },
        { claimed: null },
      ]) {
        const { avd, asked, source, sizes } = yield* setUp(options);
        const outcome = yield* clearSource(source, "android-emulators", sizes);
        assert.strictEqual(outcome?.status, "skipped");
        assert.deepStrictEqual(asked, []);
        assert.isTrue(NodeFs.existsSync(NodePath.join(avd, "Pixel_9.ini")));
      }
    }),
  );

  it.effect("leaves an emulator alone whose file names another folder since the scan", () =>
    Effect.gen(function* () {
      const { avd, asked, source, sizes } = yield* setUp();
      put(NodePath.join(avd, "Pixel_9.ini"), `path=${avd}/Other.avd\n`);
      put(NodePath.join(avd, "Other.avd/config.ini"), "avd.ini.displayname = Other\n");
      const outcome = yield* clearSource(source, "android-emulators", sizes, ["Pixel_9"]);
      assert.strictEqual(outcome?.status, "skipped");
      assert.deepStrictEqual(asked, []);
    }),
  );

  it("tells two emulators with similar names apart", () => {
    const rows = [{ command: "emulator -avd Pixel_9_Pro -no-window" }, { command: "vim @Pixel_9" }];
    const at = (name: string) => ({ name, folder: `/avd/${name}.avd` });
    assert.isTrue(emulatorRuns(rows, at("Pixel_9_Pro")));
    assert.isFalse(emulatorRuns(rows, at("Pixel_9")));
    assert.isTrue(emulatorRuns([{ command: "emulator @Pixel_9" }], at("Pixel_9")));
  });
});

describe("Apple simulators", () => {
  const RUNTIME = "com.apple.CoreSimulator.SimRuntime";
  const devices = (state: string) =>
    JSON.stringify({
      devices: {
        [`${RUNTIME}.iOS-26-1`]: [
          {
            udid: "AAAA",
            name: "iPhone 17",
            state: "Shutdown",
            dataPathSize: 2 * GB,
            isAvailable: true,
          },
          { udid: "BBBB", name: "iPad", state, dataPathSize: GB },
        ],
        [`${RUNTIME}.iOS-27-2`]: [{ udid: "CCCC", name: "iPhone 18", state: "Shutdown" }],
        [`${RUNTIME}.tvOS-26-0`]: [],
      },
    });
  const runtimes = JSON.stringify({
    "1": {
      identifier: "IMAGE-1",
      runtimeIdentifier: `${RUNTIME}.iOS-26-1`,
      sizeBytes: 8 * GB,
      deletable: true,
      state: "Ready",
    },
    "2": {
      identifier: "IMAGE-2",
      runtimeIdentifier: `${RUNTIME}.iOS-27-2`,
      sizeBytes: 9 * GB,
      deletable: false,
    },
  });
  const setUp = (options?: {
    readonly state?: string;
    readonly claimed?: ReadonlyArray<string>;
    readonly refuse?: string;
  }) => {
    const { lines, run } = fakeRun({
      "/usr/bin/xcode-select -p": "/Applications/Xcode.app/Contents/Developer\n",
      "xcrun simctl list -j devices": devices(options?.state ?? "Shutdown"),
      "xcrun simctl runtime list -j": runtimes,
      "xcrun simctl delete": "",
      "xcrun simctl runtime delete": (line) => (line.endsWith(options?.refuse ?? "-") ? null : ""),
    });
    const source = simulatorSource({
      host: hostAt("/Users/me"),
      run,
      claimed: Effect.succeed(new Set(options?.claimed)),
    });
    return { source, deletes: () => lines.filter((line) => line.includes(" delete ")) };
  };
  const OLD = `${RUNTIME}.iOS-26-1`;

  it.effect("go by the system they run", () =>
    Effect.gen(function* () {
      const { source, deletes } = setUp();
      const { items } = yield* describeSource(source);
      assert.deepStrictEqual(
        items[0]?.item.parts.map(({ title, bytes }) => [title, bytes]),
        [
          ["iOS 26.1, 2 simulators", 11 * GB],
          ["iOS 27.2, 1 simulator", 0],
        ],
      );
      const outcome = yield* clearSource(source, "simulators", new Map(), [OLD]);
      assert.deepStrictEqual(outcome, {
        status: "done",
        freedBytes: 11 * GB,
        clearedPartIds: [OLD],
      });
      assert.deepStrictEqual(deletes(), [
        "xcrun simctl delete AAAA",
        "xcrun simctl delete BBBB",
        "xcrun simctl runtime delete IMAGE-1",
      ]);
    }),
  );

  it.effect("stay when one of them runs or a thread has it", () =>
    Effect.gen(function* () {
      for (const options of [{ state: "Booted" }, { claimed: ["AAAA"] }]) {
        const { source, deletes } = setUp(options);
        const outcome = yield* clearSource(source, "simulators", new Map(), [OLD]);
        assert.strictEqual(outcome?.status, "skipped");
        assert.deepStrictEqual(deletes(), []);
      }
    }),
  );

  it.effect("count what went before one would not go", () =>
    Effect.gen(function* () {
      const { source } = setUp({ refuse: "IMAGE-1" });
      assert.deepStrictEqual(yield* clearSource(source, "simulators", new Map(), [OLD]), {
        status: "failed",
        freedBytes: 3 * GB,
        message: "iOS 26.1 could not be deleted. You can delete it in Xcode.",
        clearedPartIds: [],
      });
    }),
  );

  it.effect("are not asked about without Xcode, which would open a dialog", () =>
    Effect.gen(function* () {
      const { lines, run } = fakeRun({
        "/usr/bin/xcode-select -p": "/Library/Developer/CommandLineTools",
      });
      const source = simulatorSource({
        host: hostAt("/Users/me"),
        run,
        claimed: Effect.succeed(new Set()),
      });
      assert.deepStrictEqual((yield* describeSource(source)).items, []);
      assert.deepStrictEqual(lines, ["/usr/bin/xcode-select -p"]);
    }),
  );
});
