// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import type { FolderMeasured, FolderRequest } from "./protocol.ts";
import { FolderReader } from "./reader.ts";
import { measureFolder } from "./walk.ts";

const isWindows = process.platform === "win32";
const isMac = process.platform === "darwin";
const isRoot = process.getuid?.() === 0;

let root = "";
const at = (...parts: ReadonlyArray<string>) => NodePath.join(root, ...parts);

function folder(...parts: ReadonlyArray<string>): string {
  NodeFs.mkdirSync(at(...parts), { recursive: true });
  return at(...parts);
}

/** Random, so no file system stores it in less, and big enough to need blocks of its own. */
function file(path: string, kilobytes = 20): string {
  NodeFs.mkdirSync(NodePath.dirname(at(path)), { recursive: true });
  NodeFs.writeFileSync(at(path), NodeCrypto.randomBytes(kilobytes * 1024));
  return at(path);
}

/** Folders and links without a file symlink, which Windows only gives to administrators. */
const linkFolder = (target: string, path: string) =>
  NodeFs.symlinkSync(target, at(path), isWindows ? "junction" : "dir");

const onDisk = (...paths: ReadonlyArray<string>): number =>
  paths.reduce(
    (total, path) => total + Number(NodeFs.lstatSync(at(path), { bigint: true }).blocks) * 512,
    0,
  );

beforeEach(() => {
  root = NodeFs.realpathSync(
    NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "threadlines-measure-")),
  );
});

afterEach(() => {
  NodeFs.rmSync(root, { recursive: true, force: true });
});

type Measure = (request: Omit<FolderRequest, "id">) => Promise<FolderMeasured>;

const pick = (measured: ReadonlyArray<FolderMeasured["children"][number]>) =>
  Object.fromEntries(
    measured.map((entry) => [
      NodePath.relative(root, entry.path).replaceAll("\\", "/"),
      { bytes: entry.bytes, files: entry.files, unreadable: entry.unreadable },
    ]),
  );

function sharedRules(measure: () => Measure): void {
  it("adds up a tree, with each folder inside on its own", async () => {
    file("one/a");
    file("one/deep/b", 40);
    file("two/c");
    file("loose");
    const measured = await measure()({ path: root, count: "allocated", children: true });
    expect(measured).toMatchObject({ path: root, missing: false, files: 4, unreadable: 0 });
    expect(measured.bytes).toBe(
      onDisk(".", "one", "one/a", "one/deep", "one/deep/b", "two", "two/c", "loose"),
    );
    expect(pick(measured.children)).toEqual({
      one: { bytes: onDisk("one", "one/a", "one/deep", "one/deep/b"), files: 2, unreadable: 0 },
      two: { bytes: onDisk("two", "two/c"), files: 1, unreadable: 0 },
    });
    expect(measured.folders).toEqual([]);
  });

  it("frees a hard-linked file only when every link is inside", async () => {
    file("item/inside");
    NodeFs.linkSync(at("item/inside"), at("item/inside-2"));
    file("outside/shared");
    folder("item/sub");
    NodeFs.linkSync(at("outside/shared"), at("item/sub/shared"));
    const freed = await measure()({ path: at("item"), count: "freed" });
    expect(freed.bytes).toBe(onDisk("item", "item/sub", "item/inside"));
    const allocated = await measure()({ path: at("item"), count: "allocated" });
    expect(allocated.bytes).toBe(onDisk("item", "item/sub", "item/inside", "item/sub/shared"));
    expect(allocated.files).toBe(3);
  });

  it("decides links for each reported folder by itself", async () => {
    file("a/shared");
    folder("b/node_modules");
    NodeFs.linkSync(at("a/shared"), at("b/node_modules/shared"));
    file("b/node_modules/own");
    NodeFs.linkSync(at("b/node_modules/own"), at("b/copy"));
    const freed = await measure()({
      path: root,
      count: "freed",
      children: true,
      folderNames: ["node_modules"],
    });
    expect(freed.bytes).toBe(
      onDisk(".", "a", "b", "b/node_modules", "a/shared", "b/node_modules/own"),
    );
    expect(pick(freed.children)).toEqual({
      a: { bytes: onDisk("a"), files: 1, unreadable: 0 },
      b: { bytes: onDisk("b", "b/node_modules", "b/copy"), files: 3, unreadable: 0 },
    });
    expect(pick(freed.folders)).toEqual({
      "b/node_modules": { bytes: onDisk("b/node_modules"), files: 2, unreadable: 0 },
    });
  });

  it("gives the outermost named folders only", async () => {
    file("app/node_modules/pkg/index");
    file("app/node_modules/pkg/node_modules/inner/index");
    file("app/node_modules/pkg/target/out");
    file("app/crates/target/debug/out");
    file("node_modules/top");
    const measured = await measure()({
      path: root,
      count: "allocated",
      folderNames: ["node_modules", "target"],
    });
    expect(Object.keys(pick(measured.folders)).toSorted()).toEqual([
      "app/crates/target",
      "app/node_modules",
      "node_modules",
    ]);
    expect(pick(measured.folders)["app/node_modules"]?.files).toBe(3);
    // The requested folder is the caller's own choice, whatever its name.
    const inside = await measure()({
      path: at("app/node_modules"),
      count: "allocated",
      folderNames: ["node_modules"],
    });
    expect(Object.keys(pick(inside.folders))).toEqual(["app/node_modules/pkg/node_modules"]);
  });

  it("leaves out skipped folders and files", async () => {
    file("keep/a");
    file("keep/skipped/b");
    file("keep/state");
    file("gone/c");
    const measured = await measure()({
      path: root,
      count: "allocated",
      children: true,
      folderNames: ["skipped"],
      skip: [at("keep/skipped"), at("gone") + NodePath.sep, at("keep/state"), at("never-there")],
    });
    expect(measured.bytes).toBe(onDisk(".", "keep", "keep/a"));
    expect(measured.files).toBe(1);
    expect(Object.keys(pick(measured.children))).toEqual(["keep"]);
    expect(measured.folders).toEqual([]);
  });

  it("does not follow links or junctions, out of the folder or back up", async () => {
    file("outside/big", 400);
    file("item/a");
    linkFolder(at("outside"), "item/out");
    linkFolder(root, "item/up");
    linkFolder(at("item"), "item/self");
    const measured = await measure()({ path: at("item"), count: "allocated", children: true });
    expect(measured.files).toBe(1);
    expect(measured.unreadable).toBe(0);
    expect(measured.children).toEqual([]);
    expect(measured.bytes).toBe(onDisk("item", "item/a", "item/out", "item/up", "item/self"));
    // Nor when the request itself names one.
    const link = await measure()({ path: at("item/out"), count: "allocated" });
    expect(link).toMatchObject({ bytes: null, files: 0, missing: false });
  });

  it("tells a missing folder from an empty one", async () => {
    folder("empty");
    expect(await measure()({ path: at("nothing/here"), count: "freed" })).toMatchObject({
      missing: true,
      bytes: 0,
      files: 0,
      children: [],
    });
    expect(await measure()({ path: at("empty"), count: "freed" })).toMatchObject({
      missing: false,
      bytes: onDisk("empty"),
      files: 0,
    });
  });

  it("reads a request for one file", async () => {
    file("state.sqlite", 64);
    const measured = await measure()({ path: at("state.sqlite"), count: "allocated" });
    expect(measured).toMatchObject({ bytes: onDisk("state.sqlite"), files: 1, missing: false });
  });

  it("reads names in any writing", async () => {
    const names = ["プロジェクト", "Ünïcödé e\u0301", "emoji 🧵", "it's \u0024(quoted) & 100%"];
    if (!isWindows) names.push("line\nbreak\ttab", 'quote" back\\slash');
    for (const name of names) file(NodePath.join(name, name));
    const measured = await measure()({ path: root, count: "allocated", children: true });
    expect(measured.files).toBe(names.length);
    expect(measured.unreadable).toBe(0);
    expect(measured.children.map((child) => NodePath.basename(child.path)).toSorted()).toEqual(
      NodeFs.readdirSync(root).toSorted(),
    );
    expect(measured.children.every((child) => child.bytes !== null && child.bytes > 0)).toBe(true);
  });

  it.skipIf(isWindows || isRoot)(
    "counts what it could not read instead of calling it 0",
    async () => {
      file("item/a");
      file("item/closed/secret");
      file("item/listed/secret");
      file("item/open/node_modules/secret");
      const closed = [at("item/closed"), at("item/open/node_modules")];
      try {
        for (const path of closed) NodeFs.chmodSync(path, 0o000);
        // The names show, but nothing about the files does.
        NodeFs.chmodSync(at("item/listed"), 0o444);
        const measured = await measure()({
          path: at("item"),
          count: "allocated",
          children: true,
          folderNames: ["node_modules"],
        });
        expect(measured).toMatchObject({ files: 1, unreadable: 3 });
        expect(pick(measured.children)).toEqual({
          "item/closed": { bytes: null, files: 0, unreadable: 0 },
          "item/listed": { bytes: null, files: 0, unreadable: 0 },
          "item/open": { bytes: onDisk("item/open"), files: 0, unreadable: 1 },
        });
        expect(pick(measured.folders)).toEqual({
          "item/open/node_modules": { bytes: null, files: 0, unreadable: 0 },
        });
        expect(await measure()({ path: at("item/closed"), count: "freed" })).toMatchObject({
          bytes: null,
          missing: false,
        });
      } finally {
        for (const path of [...closed, at("item/listed")]) NodeFs.chmodSync(path, 0o755);
      }
    },
  );
}

describe("the Node walk", () => {
  sharedRules(() => (request) => measureFolder({ ...request, id: 1 }, () => undefined));

  it("says when shared space makes a freed size a maximum", async () => {
    file("a");
    const freed = await measureFolder(
      { id: 1, path: root, count: "freed", mayShareSpace: true },
      () => undefined,
    );
    expect(freed.exact).toBe(false);
    const allocated = await measureFolder(
      { id: 1, path: root, count: "allocated", mayShareSpace: true },
      () => undefined,
    );
    expect(allocated.exact).toBe(true);
  });

  it.runIf(process.platform === "linux")("reads names that are not UTF-8", async () => {
    folder("item");
    const raw = Buffer.concat([Buffer.from(`${at("item")}/bad-`), Buffer.from([0xff, 0xfe])]);
    NodeFs.mkdirSync(raw);
    NodeFs.writeFileSync(Buffer.concat([raw, Buffer.from("/file")]), Buffer.alloc(8192, 1));
    const measured = await measureFolder(
      { id: 1, path: at("item"), count: "freed" },
      () => undefined,
    );
    expect(measured).toMatchObject({ files: 1, unreadable: 0 });
    expect(measured.bytes).toBeGreaterThanOrEqual(8192);
  });
});

describe.runIf(isMac)("the Mac helper", () => {
  let reader: FolderReader;
  let nextId = 0;
  const measure: Measure = async (request) => {
    nextId += 1;
    const measured = await reader.measure({ ...request, id: nextId }, () => undefined);
    if (measured === null) throw new Error("The helper left this to the Node walk.");
    return measured;
  };

  beforeAll(async () => {
    const desktop = NodePath.resolve(import.meta.dirname, "../../../../desktop");
    NodeChildProcess.execFileSync(process.execPath, [
      NodePath.join(desktop, "scripts/build-macos-storage-measure.mjs"),
    ]);
    reader = FolderReader.startHelper(
      NodePath.join(desktop, "dist-native/threadlines-storage-measure"),
    );
    await reader.ready;
  }, 120_000);

  afterAll(() => reader.stop());

  sharedRules(() => measure);

  // Cached test runs can substitute a cp that lacks the macOS clone flag.
  const clone = (from: string, to: string) =>
    NodeChildProcess.execFileSync("/usr/bin/ditto", ["--clone", at(from), at(to)]);
  /** APFS settles what a file shares when it writes the change out. */
  const settle = () => NodeChildProcess.execFileSync("/bin/sync");

  it("counts clones inside the folder once", async () => {
    file("item/original", 512);
    clone("item/original", "item/copy");
    clone("item/original", "item/copy-2");
    settle();
    const freed = await measure({ path: at("item"), count: "freed" });
    expect(freed).toMatchObject({ bytes: onDisk("item", "item/original"), files: 3, exact: true });
    // What it holds, by contrast, is what each file says it holds.
    const allocated = await measure({ path: at("item"), count: "allocated" });
    expect(allocated.bytes).toBe(3 * onDisk("item/original"));
    const node = await measureFolder({ id: 1, path: at("item"), count: "freed" }, () => undefined);
    expect(node).toMatchObject({ bytes: 3 * onDisk("item/original"), exact: false });
  });

  it("frees nothing for a clone of a file outside", async () => {
    file("store/package", 512);
    folder("one/node_modules");
    folder("two");
    clone("store/package", "one/node_modules/package");
    clone("store/package", "two/package");
    file("one/own", 64);
    settle();
    const freed = await measure({
      path: at("one"),
      count: "freed",
      folderNames: ["node_modules"],
    });
    expect(freed.bytes).toBe(onDisk("one/own"));
    expect(pick(freed.folders)).toEqual({
      "one/node_modules": { bytes: 0, files: 1, unreadable: 0 },
    });
    // Together they hold every copy, so together they free it.
    const all = await measure({ path: root, count: "freed", children: true });
    expect(all.bytes).toBe(onDisk("store/package", "one/own"));
    expect(pick(all.children)["two"]?.bytes).toBe(0);
  });

  it("stays out of another volume mounted inside", async () => {
    file("item/a");
    folder("item/mounted");
    const hdiutil = (verb: string, ...rest: ReadonlyArray<string>) =>
      NodeChildProcess.execFileSync("/usr/bin/hdiutil", [verb, "-quiet", ...rest]);
    const image = at("disk.sparseimage");
    hdiutil("create", "-size", "20m", "-fs", "APFS", "-type", "SPARSE", image);
    hdiutil("attach", "-nobrowse", "-mountpoint", at("item/mounted"), image);
    try {
      file("item/mounted/b", 200);
      const request = { path: at("item"), count: "allocated", children: true } as const;
      const node = await measureFolder({ ...request, id: 1 }, () => undefined);
      for (const measured of [await measure(request), node]) {
        expect(measured).toMatchObject({ files: 1, unreadable: 0, children: [] });
        expect(measured.bytes).toBe(onDisk("item", "item/a"));
      }
      // Asked for by name, it is measured like any other folder.
      expect((await measure({ ...request, path: at("item/mounted") })).files).toBeGreaterThan(0);
    } finally {
      hdiutil("detach", "-force", at("item/mounted"));
    }
  }, 60_000);

  it("frees the part of a clone that was changed", async () => {
    file("store/package", 512);
    folder("item");
    clone("store/package", "item/package");
    const handle = NodeFs.openSync(at("item/package"), "r+");
    NodeFs.writeSync(handle, NodeCrypto.randomBytes(64 * 1024), 0, 64 * 1024, 0);
    NodeFs.fsyncSync(handle);
    NodeFs.closeSync(handle);
    settle();
    const freed = await measure({ path: at("item"), count: "freed" });
    expect(freed.bytes).toBeGreaterThanOrEqual(64 * 1024);
    expect(freed.bytes).toBeLessThan(512 * 1024);
  });
});
