import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  canRebuildIgnoredPaths,
  includesPackages,
  isRebuildableIgnoredPath,
  removeIgnoredPaths,
} from "./rebuildableIgnoredPaths.ts";

describe("isRebuildableIgnoredPath", () => {
  it.each([
    "node_modules/",
    "apps/web/node_modules/",
    "node_modules",
    "packages/shared/dist/",
    "apps/desktop/dist-electron/",
    "apps/web/tsconfig.tsbuildinfo",
    "next-env.d.ts",
    "apps/web/.vitest/",
    "android/app/src/main/assets/public/",
    "apps/android/app/src/main/res/xml/config.xml",
    "ios/App/App/capacitor.config.json",
  ])("clears %s", (entry) => {
    expect(isRebuildableIgnoredPath(entry)).toBe(true);
  });

  it.each([
    ".env",
    "apps/web/.env.local",
    "tmp/",
    "docs/video/out/",
    "dist-backups/",
    "public/",
    "config.xml",
    "android/keystore.properties",
    // The repository tracks part of these folders, so git lists the file itself.
    "build/signing.p12",
    "dist/notes.md",
    // A plain file that shares a folder's name.
    "build",
  ])("keeps %s", (entry) => {
    expect(isRebuildableIgnoredPath(entry)).toBe(false);
  });
});

it.each([
  ["build/.env", false],
  ["build/data/local.sqlite", false],
  ["build/release.keystore", false],
  ["build/assets/index.js", true],
  ["build/XCBuildData/build.db", true],
  ["build/node_modules/pkg/test.pem", true],
  // Folders with a tool's name, where only secrets and unfinished patches count.
  [".next/.env", false],
  [".gradle/gradle.properties", false],
  [".venv/private.pem", false],
  ["node_modules/.pnpm_patches/pkg@1.0.0/index.js", false],
  [".nx/workspace-data/project.db", true],
  [".venv/lib/python3.12/site-packages/certifi/cacert.pem", true],
  [".build/checkouts/swift-nio-ssl/test.key", true],
  ["node_modules/pkg/test.pem", true],
])("looks inside an ignored folder: %s", async (file, rebuildable) => {
  const root = await NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "tl-build-"));
  try {
    await NodeFs.mkdir(NodePath.dirname(NodePath.join(root, file)), { recursive: true });
    await NodeFs.writeFile(NodePath.join(root, file), "x");
    expect(await canRebuildIgnoredPaths(root, [`${file.split("/")[0]}/`])).toBe(rebuildable);
  } finally {
    await NodeFs.rm(root, { recursive: true, force: true });
  }
});

it("knows when packages were among them", () => {
  expect(includesPackages([".DS_Store", "packages/shared/dist/"])).toBe(false);
  expect(includesPackages([".DS_Store", "apps/web/node_modules/"])).toBe(true);
});

it("deletes ignored folders without following links out of the worktree", async () => {
  const root = await NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "tl-linked-"));
  try {
    const outside = NodePath.join(root, "outside");
    const worktree = NodePath.join(root, "worktree");
    await NodeFs.mkdir(outside);
    await NodeFs.writeFile(NodePath.join(outside, "keep"), "x");
    await NodeFs.mkdir(NodePath.join(worktree, "node_modules", "@scope"), { recursive: true });
    for (const link of ["dist", "node_modules/linked", "node_modules/@scope/linked"]) {
      await NodeFs.symlink(outside, NodePath.join(worktree, link), "junction");
    }
    // Git for Windows lists what is behind a junction as if it were inside.
    await NodeFs.symlink(root, NodePath.join(worktree, "beside"), "junction");
    await removeIgnoredPaths(worktree, ["dist/", "node_modules/", "beside/outside/", "gone/x/"]);
    expect(await NodeFs.readdir(worktree)).toEqual([]);
    expect(await NodeFs.readdir(outside)).toEqual(["keep"]);
  } finally {
    await NodeFs.rm(root, { recursive: true, force: true });
  }
});
