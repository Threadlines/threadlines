// @effect-diagnostics nodeBuiltinImport:off
import { execFileSync } from "node:child_process";
import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  findClearableFolders,
  newestChangeInFolders,
  readRealFolderIdentity,
} from "./clearableFolders.ts";
import { readMountPoints, removeFolderTree } from "./removeFolderTree.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await NodeFs.rm(root, { recursive: true, force: true });
});

const makeRoot = async () => {
  const root = await NodeFs.realpath(
    await NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "clearable-")),
  );
  roots.push(root);
  return root;
};
const put = async (root: string, files: ReadonlyArray<string>) => {
  for (const file of files) {
    await NodeFs.mkdir(NodePath.dirname(NodePath.join(root, file)), { recursive: true });
    await NodeFs.writeFile(NodePath.join(root, file), "x");
  }
};
const find = async (
  files: ReadonlyArray<string>,
  ignored: ReadonlyArray<string>,
  prepare?: (root: string) => Promise<ReadonlyArray<string> | void>,
) => {
  const root = await makeRoot();
  await put(root, files);
  const mounts = (await prepare?.(root)) ?? [];
  return (await findClearableFolders(root, ignored, mounts)).map((folder) => folder.path);
};

const PNPM = ["node_modules/.modules.yaml", "node_modules/a/index.js"];
const CARGO = ["target/CACHEDIR.TAG", "target/.rustc_info.json", "target/debug/app"];

describe("findClearableFolders", () => {
  it("takes folders their own tool marked, the root packages first", async () => {
    expect(
      await find(
        [
          ...PNPM,
          "apps/web/node_modules/b/index.js",
          "npm/node_modules/.package-lock.json",
          ...CARGO,
          ".venv/pyvenv.cfg",
          ".venv/lib/site.py",
          // Every pip brings this one.
          ".venv/lib/python3.12/site-packages/pip/_vendor/certifi/cacert.pem",
          ".next/server/app.js",
          "apps/web/.turbo/cache/x",
          "android/.gradle/8.0/x",
        ],
        [
          ".next/",
          ".venv/",
          "android/.gradle/",
          "apps/web/.turbo/",
          "apps/web/node_modules/",
          "node_modules/",
          "npm/node_modules/",
          "target/",
        ],
      ),
    ).toEqual([
      "node_modules",
      "npm/node_modules",
      "apps/web/node_modules",
      ".venv",
      ".next",
      "target",
      "android/.gradle",
      "apps/web/.turbo",
    ]);
  });

  it("keeps folders with only a familiar name, and output nothing proves the origin of", async () => {
    const files = [
      "node_modules/a/index.js",
      "target/notes",
      ".venv/lib/site.py",
      "dist/app.js",
      "build/app.js",
      "coverage/index.html",
      "test-results/one.txt",
      "Pods/Manifest.lock",
    ];
    expect(
      await find(
        files,
        files.map((file) => `${file.split("/")[0]}/`),
      ),
    ).toEqual([]);
    // Single ignored files are never folders to clear.
    expect(await find([".env", "app.log"], [".env", "app.log"])).toEqual([]);
  });

  it.each([
    ".env",
    "keys/server.pem",
    "gradle.properties",
    "notes.md",
    "todo.txt",
    "someones-worktree/.git",
  ])("keeps every kind of folder but packages when it holds %s", async (personal) => {
    const folders = {
      target: CARGO,
      ".venv": [".venv/pyvenv.cfg"],
      ".next": [".next/build.js"],
      ".turbo": [".turbo/cache/x"],
      ".gradle": [".gradle/8.0/x"],
    };
    for (const [folder, files] of Object.entries(folders)) {
      expect(await find(files, [`${folder}/`])).toEqual([folder]);
      expect(await find([...files, `${folder}/${personal}`], [`${folder}/`])).toEqual([]);
    }
  });

  it.each([
    ["an unfinished pnpm patch", ["node_modules/.pnpm_patches/a@1/index.js"]],
    ["a file of the user's own beside the packages", ["node_modules/notes.txt"]],
    ["packages nothing marked", ["other/node_modules/a/index.js"]],
  ])("keeps all packages when one folder holds %s", async (_, extra) => {
    const ignored = ["node_modules/", "apps/web/node_modules/", "target/"];
    const files = [...PNPM, "apps/web/node_modules/b/index.js", ...CARGO];
    expect(await find(files, ignored)).toHaveLength(3);
    // The unmarked one is outside every marked folder's project.
    const unmarked = extra[0]!.startsWith("other/");
    expect(
      await find(
        [...(unmarked ? files.filter((file) => file !== PNPM[0]) : files), ...extra],
        unmarked ? [...ignored, "other/node_modules/"] : ignored,
      ),
    ).toEqual(["target"]);
  });

  it("never passes a link, in the folder itself or above it", async () => {
    const outside = await makeRoot();
    await put(outside, [
      ...PNPM,
      ...CARGO,
      "app/target/CACHEDIR.TAG",
      "app/target/.rustc_info.json",
    ]);
    const link = (name: string, target: string) => async (root: string) => {
      await NodeFs.symlink(NodePath.join(outside, target), NodePath.join(root, name), "junction");
    };
    expect(await find([], ["node_modules/"], link("node_modules", "node_modules"))).toEqual([]);
    expect(await find([], ["target/"], link("target", "target"))).toEqual([]);
    expect(await find([], ["app/target/"], link("app", "app"))).toEqual([]);
    // One linked package folder keeps the others too.
    expect(
      await find(
        [...PNPM, "app/package.json"],
        ["node_modules/", "app/node_modules/"],
        link("app/node_modules", "node_modules"),
      ),
    ).toEqual([]);
  });

  it("keeps a folder with another volume mounted inside", async () => {
    const mount = (folder: string) => async (root: string) => [NodePath.join(root, folder)];
    const ignored = ["node_modules/", "target/"];
    expect(await find([...PNPM, ...CARGO], ignored, mount("target/debug"))).toEqual([
      "node_modules",
    ]);
    expect(await find([...PNPM, ...CARGO], ignored, mount("node_modules/a"))).toEqual(["target"]);
    expect(await find([...PNPM, ...CARGO], ignored, mount("src"))).toHaveLength(2);
  });

  it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)(
    "keeps a folder it can't read",
    async () => {
      const root = await makeRoot();
      await put(root, CARGO);
      const closed = NodePath.join(root, "target/debug");
      await NodeFs.chmod(closed, 0o000);
      try {
        expect(await findClearableFolders(root, ["target/"], [])).toEqual([]);
        expect(await newestChangeInFolders([NodePath.join(root, "target")], Infinity)).toBe(
          Infinity,
        );
      } finally {
        await NodeFs.chmod(closed, 0o755);
      }
    },
  );
});

it("sees a change up to two levels inside a folder", async () => {
  const root = await makeRoot();
  await put(root, ["target/debug/deps/lib"]);
  const old = new Date(Date.now() - 30 * 86_400_000);
  for (const entry of ["target/debug/deps/lib", "target/debug/deps", "target/debug", "target"]) {
    await NodeFs.utimes(NodePath.join(root, entry), old, old);
  }
  const target = NodePath.join(root, "target");
  expect(await newestChangeInFolders([target], Infinity)).toBeCloseTo(old.getTime(), -1);
  const now = new Date();
  await NodeFs.utimes(NodePath.join(target, "debug/deps"), now, now);
  expect(await newestChangeInFolders([target], Infinity)).toBeCloseTo(now.getTime(), -1);
});

it.runIf(process.platform === "darwin")(
  "keeps a folder with a real disk image mounted inside",
  async () => {
    const root = await makeRoot();
    await put(root, CARGO);
    const mounted = NodePath.join(root, "target/debug/disk");
    const image = NodePath.join(root, "disk.dmg");
    await NodeFs.mkdir(mounted);
    execFileSync("hdiutil", ["create", "-size", "2m", "-fs", "HFS+", "-volname", "t", image]);
    execFileSync("hdiutil", ["attach", image, "-mountpoint", mounted, "-nobrowse"]);
    try {
      expect(await findClearableFolders(root, ["target/"], await readMountPoints())).toEqual([]);
      const target = NodePath.join(root, "target");
      const identity = (await readRealFolderIdentity(target))!;
      expect(await removeFolderTree(target, identity)).toBe(false);
      expect(await NodeFs.readdir(NodePath.join(root, "target"))).toHaveLength(3);
      // Also when nothing says that a volume is there, as on Windows.
      await NodeFs.writeFile(NodePath.join(mounted, "theirs"), "x");
      expect(await removeFolderTree(target, identity, async () => [])).toBe(false);
      expect(await NodeFs.readdir(mounted)).toContain("theirs");
    } finally {
      execFileSync("hdiutil", ["detach", mounted, "-force"]);
    }
    // What was not on the other volume went.
    await put(root, CARGO);
    expect(await findClearableFolders(root, ["target/"], await readMountPoints())).toHaveLength(1);
  },
);
