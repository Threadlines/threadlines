// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { CLEARING_FOLDER_PREFIX } from "./WorktreeBuildFiles.ts";
import { NODE_PACKAGE_MARKERS, readRealFolderIdentity } from "./clearableFolders.ts";
import { makeClearedWorktrees, type Rename } from "./clearedWorktrees.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await NodeFs.rm(root, { recursive: true, force: true });
});

const ROOT = { path: "node_modules", markers: NODE_PACKAGE_MARKERS };
const noMounts = async () => [];
const exists = (target: string) =>
  NodeFs.lstat(target).then(
    () => true,
    () => false,
  );

const makeFixture = async () => {
  const base = await NodeFs.realpath(
    await NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "cleared-")),
  );
  roots.push(base);
  const tree = NodePath.join(base, "tree");
  for (const file of [
    "src/index.ts",
    "node_modules/.modules.yaml",
    "node_modules/a/index.js",
    "app/node_modules/b/index.js",
    "target/debug/app",
  ]) {
    await NodeFs.mkdir(NodePath.dirname(NodePath.join(tree, file)), { recursive: true });
    await NodeFs.writeFile(NodePath.join(tree, file), "x");
  }
  const old = new Date(Date.now() - 20 * 86_400_000);
  await NodeFs.utimes(tree, old, old);
  const state = NodePath.join(base, "state");
  const folder = async (path: string, kind: "packages" | "build") => ({
    path,
    kind,
    root: kind === "packages" ? ROOT : null,
    identity: (await readRealFolderIdentity(NodePath.join(tree, path)))!,
  });
  const all = [
    await folder("node_modules", "packages"),
    await folder("app/node_modules", "packages"),
    await folder("target", "build"),
  ];
  const move = (folders: typeof all, rename?: Rename) =>
    makeClearedWorktrees(state).moveOut({
      path: tree,
      folders,
      setupHash: "hash",
      setupRan: true,
      nowMs: Date.now(),
      ...(rename ? { rename } : {}),
    });
  return {
    base,
    tree,
    old,
    state,
    all,
    move,
    // As a server that starts after a stop: nothing kept in memory.
    restarted: () => makeClearedWorktrees(state),
    inTree: async (path: string) => exists(NodePath.join(tree, path)),
    holdings: async () =>
      (await NodeFs.readdir(base)).filter((name) => name.startsWith(CLEARING_FOLDER_PREFIX)),
  };
};

/** Never answers from the given call on, as if the server stopped there. */
const stopsAt = (call: number, after: boolean) => {
  let calls = 0;
  let reached: () => void = () => undefined;
  const stopped = new Promise<void>((resolve) => (reached = resolve));
  const rename: Rename = async (from, to) => {
    calls += 1;
    if (calls < call) return NodeFs.rename(from, to);
    if (after) await NodeFs.rename(from, to);
    reached();
    return new Promise(() => undefined);
  };
  return { rename, stopped };
};

describe("clearing", () => {
  it("moves everything out, keeps the worktree's age, and deletes it afterwards", async () => {
    const f = await makeFixture();
    const { moved, failure } = await f.move(f.all);
    expect(failure).toBeNull();
    expect(moved.map((folder) => folder.path)).toEqual([
      "node_modules",
      "app/node_modules",
      "target",
    ]);
    expect((await NodeFs.stat(f.tree)).mtimeMs).toBeCloseTo(f.old.getTime(), -1);
    expect(await f.holdings()).toHaveLength(3);
    expect(await f.restarted().finish(f.tree, noMounts)).toEqual({ left: [], unknown: [] });
    expect(await f.holdings()).toEqual([]);
    expect(await f.inTree("src/index.ts")).toBe(true);
    // Also asked from a folder inside, by another path.
    await NodeFs.symlink(f.tree, NodePath.join(f.base, "link"), "junction");
    for (const from of ["tree", "tree/src", "link/src"]) {
      expect(await f.restarted().missingPackages(NodePath.join(f.base, from))).toMatchObject({
        path: f.tree,
        setupHash: "hash",
        setupRan: true,
        setupStartedAtMs: null,
      });
    }
    expect(await f.restarted().missingPackages(f.base)).toBeNull();
  });

  it("puts every package folder back when one can't move", async () => {
    const f = await makeFixture();
    const { moved, failure } = await f.move(f.all, async (from, to) => {
      if (from.endsWith(NodePath.join("app", "node_modules"))) {
        throw Object.assign(new Error("in use"), { code: "EBUSY" });
      }
      await NodeFs.rename(from, to);
    });
    expect(moved).toEqual([]);
    expect(failure).toContain("in use");
    expect(await f.inTree("node_modules/a/index.js")).toBe(true);
    expect(await f.holdings()).toEqual([]);
    expect(await f.restarted().missingPackages(f.tree)).toBeNull();
    expect(await f.restarted().list()).toEqual([]);
  });

  it("counts packages as missing when they can't be put back either", async () => {
    const f = await makeFixture();
    const { moved, failure } = await f.move(f.all, async (from, to) => {
      if (from.endsWith(NodePath.join("app", "node_modules")) || to.endsWith("node_modules")) {
        throw Object.assign(new Error("in use"), { code: "EBUSY" });
      }
      await NodeFs.rename(from, to);
    });
    expect(moved.map((folder) => folder.path)).toEqual(["node_modules"]);
    expect(failure).not.toBeNull();
    expect(await f.restarted().missingPackages(f.tree)).not.toBeNull();
  });

  it("gives back a folder that took the place of one it checked", async () => {
    const f = await makeFixture();
    const theirs = NodePath.join(f.base, "theirs");
    await NodeFs.mkdir(theirs);
    await NodeFs.writeFile(NodePath.join(theirs, "mine"), "keep");
    let swapped = false;
    const { moved, failure } = await f.move(f.all, async (from, to) => {
      if (from.endsWith("target") && !swapped) {
        swapped = true;
        await NodeFs.rename(from, NodePath.join(f.base, "elsewhere"));
        await NodeFs.symlink(theirs, from, "junction");
      }
      await NodeFs.rename(from, to);
    });
    expect(failure).toContain("changed");
    expect(moved).toEqual([]);
    await f.restarted().finish(f.tree, noMounts);
    expect((await NodeFs.lstat(NodePath.join(f.tree, "target"))).isSymbolicLink()).toBe(true);
    expect(await NodeFs.readFile(NodePath.join(theirs, "mine"), "utf8")).toBe("keep");
    expect(await f.inTree("node_modules/a/index.js")).toBe(true);
  });

  it("keeps what is mounted inside a folder it moved, and tries again later", async () => {
    const f = await makeFixture();
    const { moved } = await f.move([f.all[2]!]);
    const mounted = [NodePath.join(moved[0]!.holding, "debug")];
    expect((await f.restarted().finish(f.tree, async () => mounted)).left).toHaveLength(1);
    const unreadable = async () => Promise.reject(new Error("no"));
    expect((await f.restarted().finish(f.tree, unreadable)).left).toHaveLength(1);
    expect(await f.holdings()).toHaveLength(1);
    expect((await f.restarted().finish(f.tree, noMounts)).left).toEqual([]);
    expect(await f.holdings()).toEqual([]);
  });
});

describe("a stop in the middle", () => {
  it("does nothing when it came after the record and before the first move", async () => {
    const f = await makeFixture();
    const { rename, stopped } = stopsAt(1, false);
    void f.move(f.all, rename);
    await stopped;
    expect(await f.restarted().missingPackages(f.tree)).toBeNull();
    await f.restarted().finish(f.tree, noMounts);
    expect(await f.inTree("node_modules/a/index.js")).toBe(true);
    expect(await f.inTree("target/debug/app")).toBe(true);
    expect(await f.restarted().list()).toEqual([]);
  });

  it.each([1, 2, 3])("finishes after move %i of 3", async (call) => {
    const f = await makeFixture();
    const { rename, stopped } = stopsAt(call, true);
    void f.move(f.all, rename);
    await stopped;
    // Known right away, before anything was finished.
    expect(await f.restarted().missingPackages(f.tree)).not.toBeNull();
    expect(await f.restarted().finish(f.tree, noMounts)).toEqual({ left: [], unknown: [] });
    expect(await f.holdings()).toEqual([]);
    expect(await f.inTree("node_modules")).toBe(false);
    expect(await f.inTree("target")).toBe(call < 3);
    expect((await NodeFs.stat(f.tree)).mtimeMs).toBeCloseTo(f.old.getTime(), -1);
    expect(await f.restarted().missingPackages(f.tree)).not.toBeNull();
  });

  it("asks for no install after one that only cleared build output", async () => {
    const f = await makeFixture();
    const { rename, stopped } = stopsAt(1, true);
    void f.move([f.all[2]!], rename);
    await stopped;
    expect(await f.restarted().missingPackages(f.tree)).toBeNull();
    await f.restarted().finish(f.tree, noMounts);
    expect(await f.holdings()).toEqual([]);
    expect(await f.restarted().list()).toEqual([]);
  });

  it("finishes one that came while deleting", async () => {
    const f = await makeFixture();
    const { moved } = await f.move(f.all);
    await NodeFs.rm(NodePath.join(moved[0]!.holding, "a"), { recursive: true });
    await NodeFs.rm(moved[1]!.holding, { recursive: true });
    await f.restarted().finish(f.tree, noMounts);
    expect(await f.holdings()).toEqual([]);
    expect(await f.restarted().missingPackages(f.tree)).not.toBeNull();
  });

  it("reports a folder it doesn't recognize without deleting it", async () => {
    const f = await makeFixture();
    const { moved } = await f.move([f.all[2]!]);
    const { holding } = moved[0]!;
    await NodeFs.rename(holding, NodePath.join(f.base, "aside"));
    await NodeFs.mkdir(holding);
    await NodeFs.writeFile(NodePath.join(holding, "mine"), "keep");
    expect((await f.restarted().finish(f.tree, noMounts)).unknown).toEqual([holding]);
    expect(await NodeFs.readFile(NodePath.join(holding, "mine"), "utf8")).toBe("keep");
  });

  it("puts the worktree back when it came while asking Windows who uses it", async () => {
    const f = await makeFixture();
    const { rename, stopped } = stopsAt(1, true);
    void makeClearedWorktrees(f.state).isFolderFree({ path: f.tree, nowMs: Date.now(), rename });
    await stopped;
    expect(await exists(f.tree)).toBe(false);
    expect(await f.restarted().finish(f.tree, noMounts)).toEqual({ left: [], unknown: [] });
    expect(await f.inTree("node_modules/a/index.js")).toBe(true);
    expect(await f.holdings()).toEqual([]);
    expect(await f.restarted().list()).toEqual([]);
  });

  it("changes nothing when that question is answered no", async () => {
    const f = await makeFixture();
    const inUse: Rename = async () => {
      throw Object.assign(new Error("in use"), { code: "EPERM" });
    };
    const store = f.restarted();
    expect(await store.isFolderFree({ path: f.tree, nowMs: 1, rename: inUse })).toBe(false);
    expect(await store.isFolderFree({ path: f.tree, nowMs: 1 })).toBe(true);
    expect((await NodeFs.stat(f.tree)).mtimeMs).toBeCloseTo(f.old.getTime(), -1);
    expect(await store.list()).toEqual([]);
  });

  it("never deletes on the word of a record that names a folder elsewhere", async () => {
    const f = await makeFixture();
    const { moved } = await f.move([f.all[2]!]);
    const directory = NodePath.join(f.state, "cleared-worktrees");
    const [name] = await NodeFs.readdir(directory);
    const file = NodePath.join(directory, name!);
    const source = NodePath.join(f.tree, "src");
    await NodeFs.writeFile(
      file,
      (await NodeFs.readFile(file, "utf8")).replaceAll(JSON.stringify(moved[0]!.holding), () =>
        JSON.stringify(source),
      ),
    );
    await expect(f.restarted().finish(f.tree, noMounts)).rejects.toThrow("Invalid");
    expect(await f.inTree("src/index.ts")).toBe(true);
  });
});

describe("knowing when packages are back", () => {
  it("goes by the package manager's marker, not by a folder with the same name", async () => {
    const f = await makeFixture();
    await f.move(f.all);
    await f.restarted().finish(f.tree, noMounts);
    const folder = NodePath.join(f.tree, "node_modules");
    // A tool's cache makes the folder again without installing anything.
    await NodeFs.mkdir(NodePath.join(folder, ".cache"), { recursive: true });
    expect(await f.restarted().missingPackages(f.tree)).not.toBeNull();
    await NodeFs.writeFile(NodePath.join(folder, ".package-lock.json"), "{}");
    expect(await f.restarted().missingPackages(f.tree)).toBeNull();
    expect(await f.restarted().list()).toEqual([]);
  });

  it("doesn't take a marker from before for a new install", async () => {
    const f = await makeFixture();
    const missing = (sinceMs: number) =>
      f.restarted().markMissing({ path: f.tree, roots: [ROOT], setupHash: null, sinceMs });
    await missing(Date.now() + 60_000);
    expect(await f.restarted().missingPackages(f.tree)).not.toBeNull();
    await missing(Date.now() - 60_000);
    expect(await f.restarted().missingPackages(f.tree)).toBeNull();
  });

  it("lets setup start once per clear", async () => {
    const f = await makeFixture();
    await f.move(f.all);
    const store = f.restarted();
    expect(await Promise.all([store.claimSetup(f.tree, 1), store.claimSetup(f.tree, 2)])).toEqual([
      true,
      false,
    ]);
    await store.releaseSetup(f.tree);
    expect(await store.claimSetup(f.tree, 3)).toBe(true);
    await store.packagesBack(NodePath.join(f.tree, "src"));
    expect(await store.missingPackages(f.tree)).toBeNull();
  });

  it("says nothing about another folder that took the worktree's place", async () => {
    const f = await makeFixture();
    await f.move(f.all);
    await f.restarted().finish(f.tree, noMounts);
    await NodeFs.rename(f.tree, NodePath.join(f.base, "old-tree"));
    await NodeFs.mkdir(f.tree);
    expect(await f.restarted().missingPackages(f.tree)).toBeNull();
  });

  it("remembers earlier missing packages when only build output goes next", async () => {
    const f = await makeFixture();
    await f.move(f.all.slice(0, 2));
    await f.move([f.all[2]!]);
    expect(await f.restarted().missingPackages(f.tree)).toMatchObject({ setupHash: "hash" });
  });
});
