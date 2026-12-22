// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { afterEach, expect, it } from "vite-plus/test";

import { readRealFolderIdentity } from "./clearableFolders.ts";
import {
  parseMountPoints,
  readMountPoints,
  removeFolderTree as removeExpected,
} from "./removeFolderTree.ts";

const removeFolderTree = async (
  folder: string,
  readMounts?: () => Promise<ReadonlyArray<string>>,
) => removeExpected(folder, (await readRealFolderIdentity(folder)) ?? "", readMounts);

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await NodeFs.rm(root, { recursive: true, force: true });
});
const makeRoot = async () => {
  const root = await NodeFs.realpath(await NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "tree-")));
  roots.push(root);
  await NodeFs.mkdir(NodePath.join(root, "aside/deep"), { recursive: true });
  await NodeFs.mkdir(NodePath.join(root, "theirs"));
  await NodeFs.writeFile(NodePath.join(root, "theirs/keep"), "x");
  return root;
};

it("deletes a folder without following the links in it", async () => {
  const root = await makeRoot();
  const theirs = NodePath.join(root, "theirs");
  await NodeFs.symlink(theirs, NodePath.join(root, "aside/deep/link"), "junction");
  await NodeFs.symlink(theirs, NodePath.join(root, "link"), "junction");
  expect(await removeFolderTree(NodePath.join(root, "link"))).toBe(false);
  expect(await removeFolderTree(NodePath.join(root, "aside"))).toBe(true);
  expect(await removeFolderTree(NodePath.join(root, "aside"))).toBe(true);
  expect((await NodeFs.readdir(root)).toSorted()).toEqual(["link", "theirs"]);
  expect(await NodeFs.readdir(theirs)).toEqual(["keep"]);
});

it("never says a folder is gone that is still there", async () => {
  const root = await makeRoot();
  const vanished = async () => Promise.reject(Object.assign(new Error("no"), { code: "ENOENT" }));
  expect(await removeFolderTree(NodePath.join(root, "aside"), vanished)).toBe(false);
  expect(await removeFolderTree(NodePath.join(root, "nothing"))).toBe(true);
});

it("leaves a folder another volume may be mounted in, however it is reached", async () => {
  const root = await makeRoot();
  const mounted = async () => [NodePath.join(root, "aside/deep")];
  await NodeFs.symlink(root, NodePath.join(root, "theirs/up"), "junction");
  expect(await removeFolderTree(NodePath.join(root, "aside"), mounted)).toBe(false);
  expect(await removeFolderTree(NodePath.join(root, "theirs/up/aside"), mounted)).toBe(false);
  expect(
    await removeFolderTree(NodePath.join(root, "aside"), () => Promise.reject(new Error("no"))),
  ).toBe(false);
  expect(await NodeFs.readdir(NodePath.join(root, "aside"))).toEqual(["deep"]);
});

it("leaves another folder that took the name", async () => {
  const root = await makeRoot();
  const expected = (await readRealFolderIdentity(NodePath.join(root, "aside")))!;
  await NodeFs.rename(NodePath.join(root, "aside"), NodePath.join(root, "moved"));
  await NodeFs.rename(NodePath.join(root, "theirs"), NodePath.join(root, "aside"));
  expect(await removeExpected(NodePath.join(root, "aside"), expected)).toBe(false);
  expect(await NodeFs.readdir(NodePath.join(root, "aside"))).toEqual(["keep"]);
});

it("reads mount points with spaces in them", async () => {
  expect(
    parseMountPoints(
      "/dev/disk3s1 on / (apfs, local)\n//me@nas/Share on /Volumes/My Share (smbfs, nodev)\n",
      "darwin",
    ),
  ).toEqual(["/", "/Volumes/My Share"]);
  expect(
    parseMountPoints(
      "36 35 98:0 / /mnt/my\\040disk rw,noatime master:1 - ext3 /dev/x rw\n",
      "linux",
    ),
  ).toEqual(["/mnt/my disk"]);
  if (process.platform !== "win32") expect(await readMountPoints()).toContain("/");
});
