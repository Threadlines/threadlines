// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { FolderCleared } from "../folderClearing.ts";
import {
  type CacheRowWords,
  cacheFolderSource,
  DOWNLOAD_CACHES,
  TEST_BROWSERS,
  XCODE_DEVICE_FILES,
} from "./cacheFolders.ts";
import type { MeasuredSize, StorageHost } from "./source.ts";
import {
  clearSource,
  describeSource,
  folderSize,
  GB,
  hostAt,
  makeHome,
  put,
  recordingClearing,
  size,
} from "./testKit.ts";

const words: CacheRowWords = {
  itemId: "download-caches",
  group: "safe",
  category: "caches",
  title: "Download caches",
  detail: "",
  ownRowBytes: 10 * GB,
};

const setUp = (options?: {
  readonly host?: (home: string) => StorageHost;
  readonly commands?: ReadonlyArray<string> | null;
  readonly answer?: (name: string) => FolderCleared;
  readonly folders?: typeof DOWNLOAD_CACHES;
}) =>
  Effect.gen(function* () {
    const home = yield* makeHome;
    const { asked, clearing } = recordingClearing(options?.answer);
    const commands = options?.commands === undefined ? [] : options.commands;
    const source = cacheFolderSource(
      {
        host: options?.host?.(home) ?? hostAt(home),
        clearing,
        processes: Effect.sync(
          () => commands?.map((command, index) => ({ pid: index + 10, ppid: 1, command })) ?? null,
        ),
      },
      options?.folders ?? DOWNLOAD_CACHES,
      words,
    );
    return { home, asked, source };
  });

/** The folder with one clearable child of this size. */
const measured = (root: string, child: string, gb: number, whole = gb): MeasuredSize =>
  size(root, whole, { children: [folderSize(NodePath.join(root, child), gb)] });

describe("download caches", () => {
  it.effect("puts small ones in one row and gives a large one its own", () =>
    Effect.gen(function* () {
      const { home, source } = yield* setUp();
      const npm = NodePath.join(home, ".npm");
      const pip = NodePath.join(home, "Library/Caches/pip");
      const gradle = NodePath.join(home, ".gradle");
      put(NodePath.join(npm, "_cacache/index-v5/x"));
      put(NodePath.join(pip, "http-v2/a"));
      put(NodePath.join(gradle, "caches/9.1/x"));
      const { lines, items } = yield* describeSource(
        source,
        new Map([
          ["cache:npm", measured(npm, "_cacache", 3, 4)],
          ["cache:pip", measured(pip, "http-v2", 0.001)],
          ["cache:gradle", measured(gradle, "caches", 12)],
        ]),
      );
      assert.deepStrictEqual(
        lines.map(({ id, bytes }) => [id, bytes]),
        [
          ["cache:npm", 4 * GB],
          ["cache:gradle", 12 * GB],
        ],
      );
      assert.deepStrictEqual(
        items.map(({ item }) => [item.id, item.title, item.bytes, item.parts.length]),
        [
          ["cache:gradle", "Gradle cache", 12 * GB, 0],
          ["download-caches", "Other download caches", 3 * GB, 1],
        ],
      );
    }),
  );

  it.effect("clears only what the tool writes, and only what was picked", () =>
    Effect.gen(function* () {
      const { home, asked, source } = yield* setUp();
      const npm = NodePath.join(home, ".npm");
      const gradle = NodePath.join(home, ".gradle");
      const pip = NodePath.join(home, "Library/Caches/pip");
      put(NodePath.join(npm, "_cacache/content-v2/x"));
      put(NodePath.join(npm, "_logs/x"));
      put(NodePath.join(gradle, "caches/9.1/x"));
      put(NodePath.join(gradle, "gradle.properties"), "token=1");
      put(NodePath.join(pip, "http-v2/a/x"));
      const sizes = new Map([
        ["cache:npm", measured(npm, "_cacache", 3)],
        ["cache:gradle", measured(gradle, "caches", 2)],
        ["cache:pip", measured(pip, "http-v2", 1)],
      ]);
      const outcome = yield* clearSource(source, "download-caches", sizes, ["npm", "gradle"]);
      assert.deepStrictEqual(asked, [
        NodePath.join(npm, "_cacache"),
        NodePath.join(gradle, "caches"),
      ]);
      assert.deepStrictEqual(outcome, {
        status: "done",
        freedBytes: 5 * GB,
        clearedPartIds: ["npm", "gradle"],
        lineIds: ["cache:npm", "cache:gradle"],
      });
      assert.isNull(yield* clearSource(source, "docker:clear", sizes));
    }),
  );

  it.effect("leaves a cache alone whose tool is running, and clears the others", () =>
    Effect.gen(function* () {
      const { home, asked, source } = yield* setUp({ commands: ["npm install"] });
      const npm = NodePath.join(home, ".npm");
      const pip = NodePath.join(home, "Library/Caches/pip");
      put(NodePath.join(npm, "_cacache/tmp/x"));
      put(NodePath.join(pip, "http-v2/a/x"));
      const outcome = yield* clearSource(
        source,
        "download-caches",
        new Map([
          ["cache:npm", measured(npm, "_cacache", 3)],
          ["cache:pip", measured(pip, "http-v2", 1)],
        ]),
      );
      assert.deepStrictEqual(asked, [NodePath.join(pip, "http-v2")]);
      assert.deepStrictEqual(outcome, {
        status: "done",
        freedBytes: GB,
        message: "npm is running. Try again once it stops.",
        clearedPartIds: ["pip"],
        // Its own line shrinks, and not npm's.
        lineIds: ["cache:pip"],
      });
    }),
  );

  it.effect("goes by what runs from the folders it clears, not from beside them", () =>
    Effect.gen(function* () {
      const commands: string[] = [];
      const { home, asked, source } = yield* setUp({ commands });
      const npm = NodePath.join(home, ".npm");
      const pnpm = NodePath.join(home, "Library/Caches/pnpm");
      put(NodePath.join(npm, "_cacache/tmp/x"));
      put(NodePath.join(npm, "_npx/1/node_modules/.bin/server"));
      put(NodePath.join(pnpm, "dlx/1/node_modules/.bin/server"));
      const sizes = new Map([
        ["cache:npm", measured(npm, "_cacache", 3)],
        ["cache:pnpm-metadata", measured(pnpm, "dlx", 1)],
      ]);
      commands.push(
        // With the Mac's slash wherever this runs, like the source it asks.
        `node ${NodePath.join(npm, "_npx")}/1/node_modules/.bin/server`,
        `node ${NodePath.join(pnpm, "dlx")}/1/node_modules/.bin/server`,
      );
      const outcome = yield* clearSource(source, "download-caches", sizes);
      assert.deepStrictEqual(asked, [NodePath.join(npm, "_cacache")]);
      assert.strictEqual(
        outcome?.message,
        "Something is running from the pnpm downloads folder. Try again once it stops.",
      );
    }),
  );

  it.effect("clears nothing when the running programs can't be listed", () =>
    Effect.gen(function* () {
      const { home, asked, source } = yield* setUp({ commands: null });
      const npm = NodePath.join(home, ".npm");
      put(NodePath.join(npm, "_cacache/tmp/x"));
      const outcome = yield* clearSource(
        source,
        "download-caches",
        new Map([["cache:npm", measured(npm, "_cacache", 3)]]),
      );
      assert.strictEqual(outcome?.status, "skipped");
      assert.deepStrictEqual(asked, []);
    }),
  );

  it.effect("does not clear the user's own folder a wrong setting names", () =>
    Effect.gen(function* () {
      const { home, asked, source } = yield* setUp({
        host: (at) => hostAt(at, "darwin", { npm_config_cache: NodePath.join(at, "work") }),
      });
      const work = NodePath.join(home, "work");
      put(NodePath.join(work, "_cacache/thesis.doc"));
      const outcome = yield* clearSource(
        source,
        "download-caches",
        new Map([["cache:npm", measured(work, "_cacache", 3)]]),
      );
      assert.deepStrictEqual(asked, []);
      assert.strictEqual(outcome?.status, "skipped");
      assert.include(outcome?.message, "does not recognize everything in it");
    }),
  );

  it.effect("does not take the home folder for a cache", () =>
    Effect.gen(function* () {
      const { home, source } = yield* setUp({
        host: (at) => hostAt(at, "darwin", { UV_CACHE_DIR: at }),
      });
      put(NodePath.join(home, "archive-v1/photos.zip"));
      put(NodePath.join(home, "CACHEDIR.TAG"));
      assert.deepStrictEqual((yield* source.collect).requests, []);
    }),
  );

  it.effect("takes a folder for uv's cache only when uv marked it", () =>
    Effect.gen(function* () {
      const { home, source } = yield* setUp({
        host: (at) => hostAt(at, "darwin", { UV_CACHE_DIR: NodePath.join(at, "work") }),
      });
      put(NodePath.join(home, "work/archive-v1/photos.zip"));
      assert.deepStrictEqual((yield* source.collect).requests, []);
      put(NodePath.join(home, "work/CACHEDIR.TAG"));
      assert.strictEqual((yield* source.collect).requests.length, 1);
    }),
  );

  it.effect("says when files were in use or would not go", () =>
    Effect.gen(function* () {
      const answers: Record<string, FolderCleared> = { http: "in-use", wheels: "cleared" };
      const { home, source } = yield* setUp({ answer: (name) => answers[name] ?? "missing" });
      const pip = NodePath.join(home, "Library/Caches/pip");
      put(NodePath.join(pip, "http/a/x"));
      put(NodePath.join(pip, "wheels/b/x"));
      const outcome = yield* clearSource(
        source,
        "download-caches",
        new Map([
          [
            "cache:pip",
            size(pip, 3, {
              children: [
                folderSize(NodePath.join(pip, "http"), 1),
                folderSize(NodePath.join(pip, "wheels"), 2),
              ],
            }),
          ],
        ]),
      );
      assert.strictEqual(outcome?.freedBytes, 2 * GB);
      assert.strictEqual(outcome?.message, "Some pip files are in use. Try again later.");
    }),
  );

  it.effect("counts only what comes free of a cache that projects share", () =>
    Effect.gen(function* () {
      const { home, source } = yield* setUp();
      const uv = NodePath.join(home, ".cache/uv");
      const npm = NodePath.join(home, ".npm");
      put(NodePath.join(uv, "archive-v0/x"));
      put(NodePath.join(uv, "CACHEDIR.TAG"));
      put(NodePath.join(npm, "_cacache/tmp/x"));
      const { requests } = yield* source.collect;
      assert.deepStrictEqual(
        requests.map(({ key, count }) => [key, count]),
        [
          ["cache:npm", "allocated"],
          ["cache:uv", "freed"],
        ],
      );
      const { items } = yield* describeSource(
        source,
        new Map([
          [
            "cache:uv",
            size(uv, 2, {
              exact: false,
              children: [
                { ...folderSize(NodePath.join(uv, "archive-v0"), 2), exact: false },
                folderSize(NodePath.join(uv, "wheels-v5"), 1),
              ],
            }),
          ],
        ]),
      );
      assert.strictEqual(items[0]?.item.bytes, 2 * GB);
      assert.isTrue(items[0]?.item.upTo);
    }),
  );

  it.effect("counts both of npm's folders on Windows, and one of them only once", () =>
    Effect.gen(function* () {
      const cachesFor = (setting: (home: string) => Record<string, string>) =>
        Effect.gen(function* () {
          const { home, source } = yield* setUp({
            host: (at) =>
              hostAt(at, "win32", { LOCALAPPDATA: NodePath.join(at, "local"), ...setting(at) }),
          });
          put(NodePath.join(home, "local/npm-cache/_cacache/tmp/x"));
          put(NodePath.join(home, "npm-cache/_cacache/tmp/x"));
          const { requests } = yield* source.collect;
          return requests.map(({ key, path }) => [key, NodePath.relative(home, path)]);
        });
      assert.deepStrictEqual(yield* cachesFor(() => ({})), [
        ["cache:npm", NodePath.join("local", "npm-cache")],
        ["cache:npm-home", "npm-cache"],
      ]);
      const own = (home: string) => ({ npm_config_cache: NodePath.join(home, "npm-cache") });
      assert.deepStrictEqual(yield* cachesFor(own), [["cache:npm", "npm-cache"]]);
    }),
  );

  it("knows the folders on Windows", () => {
    const host = hostAt("C:\\Users\\me", "win32", {
      LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local",
    });
    const roots = DOWNLOAD_CACHES.flatMap((folder) => folder.roots(host)).map((root) =>
      root.replaceAll("/", "\\"),
    );
    assert.include(roots, "C:\\Users\\me\\AppData\\Local\\npm-cache");
    assert.include(roots, "C:\\Users\\me\\AppData\\Local\\electron\\Cache");
    assert.isFalse(roots.some((root) => /swiftpm|Homebrew/u.test(root)));
  });
});

describe("test browsers and device files", () => {
  it.effect("never touch the profiles beside the browsers", () =>
    Effect.gen(function* () {
      const { home, asked, source } = yield* setUp({ folders: TEST_BROWSERS });
      const root = NodePath.join(home, "Library/Caches/ms-playwright");
      for (const name of ["chromium-1200", "webkit-2100", "mcp-chrome-profile", ".links"]) {
        put(NodePath.join(root, name, "INSTALLATION_COMPLETE"));
      }
      // The user's own, in a folder a setting named.
      put(NodePath.join(root, "android-14/app/main.kt"));
      const outcome = yield* clearSource(
        source,
        "download-caches",
        new Map([["cache:playwright", measured(root, "chromium-1200", 1)]]),
      );
      assert.deepStrictEqual(asked.map((path) => NodePath.basename(path)).sort(), [
        "chromium-1200",
        "webkit-2100",
      ]);
      assert.include(outcome?.message, "does not recognize everything in it");
    }),
  );

  it("know Xcode's names for a device's files, old and new", () => {
    const { child } = XCODE_DEVICE_FILES[0]!;
    for (const name of ["iPhone17,1 26.1 (23B85)", "17.0 (21A329) arm64e", "16.4 (20E247)"]) {
      assert.isTrue(child.test(name), name);
    }
    assert.isFalse(child.test("My notes"));
  });
});
