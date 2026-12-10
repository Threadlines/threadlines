import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { canMakeSymlinks } from "../testUtils/symlinks.ts";
import { validateUploadFiles } from "./browserToolHandlers.ts";

describe("validateUploadFiles", () => {
  const tempDirs: string[] = [];

  const makeTempDir = async (prefix: string) => {
    const dir = await NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await NodeFs.rm(dir, { recursive: true, force: true });
    }
  });

  it("allows relative and absolute regular files inside workspace or thread page assets", async () => {
    const workspace = await makeTempDir("tl-upload-ws-");
    const assets = await makeTempDir("tl-upload-assets-");
    const repoFile = NodePath.join(workspace, "fixture.txt");
    const assetFile = NodePath.join(assets, "shot.png");
    await NodeFs.writeFile(repoFile, "hello");
    await NodeFs.writeFile(assetFile, "png");

    const result = await validateUploadFiles({
      files: ["fixture.txt", assetFile],
      primaryCwd: workspace,
      allowedRoots: [workspace, assets],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.files).toEqual([
        await NodeFs.realpath(repoFile),
        await NodeFs.realpath(assetFile),
      ]);
    }
  });

  it("rejects parent traversal, outside files, directories, and symlinks escaping allowed roots", async () => {
    const workspace = await makeTempDir("tl-upload-ws-");
    const outside = await makeTempDir("tl-upload-out-");
    const secretFile = NodePath.join(outside, "secret.txt");
    const subDir = NodePath.join(workspace, "subdir");
    const escapingDirLink = NodePath.join(workspace, "escape-dir");
    const escapingLink = NodePath.join(workspace, "escape.txt");
    await NodeFs.writeFile(secretFile, "top-secret");
    await NodeFs.mkdir(subDir);
    await NodeFs.symlink(
      outside,
      escapingDirLink,
      process.platform === "win32" ? "junction" : "dir",
    );
    if (canMakeSymlinks) {
      await NodeFs.symlink(secretFile, escapingLink);
    }

    const outsideRes = await validateUploadFiles({
      files: [secretFile],
      primaryCwd: workspace,
      allowedRoots: [workspace],
    });
    expect(outsideRes.ok).toBe(false);

    const traversalRes = await validateUploadFiles({
      files: [NodePath.relative(workspace, secretFile)],
      primaryCwd: workspace,
      allowedRoots: [workspace],
    });
    expect(traversalRes.ok).toBe(false);

    const dirLinkRes = await validateUploadFiles({
      files: [NodePath.join(escapingDirLink, "secret.txt")],
      primaryCwd: workspace,
      allowedRoots: [workspace],
    });
    expect(dirLinkRes.ok).toBe(false);

    if (canMakeSymlinks) {
      const symlinkRes = await validateUploadFiles({
        files: [escapingLink],
        primaryCwd: workspace,
        allowedRoots: [workspace],
      });
      expect(symlinkRes.ok).toBe(false);
    }

    const dirRes = await validateUploadFiles({
      files: [subDir],
      primaryCwd: workspace,
      allowedRoots: [workspace],
    });
    expect(dirRes.ok).toBe(false);
  });
});
