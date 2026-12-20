// @effect-diagnostics nodeBuiltinImport:off
import { execFileSync } from "node:child_process";
import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import { describe, expect } from "vite-plus/test";

import { CHECKPOINT_REFS_PREFIX, LEGACY_CHECKPOINT_REFS_PREFIX } from "./checkpointRefs.ts";
import { makeGitFastRefs } from "./gitFastRefs.ts";

describe("makeGitFastRefs", () => {
  it.effect(
    "resolves standard and worktree refs from disk and falls back conservatively on edge cases",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "git-fast-refs-test-" });
        const repo = path.join(root, "repo");
        const worktree = path.join(root, "wt");
        yield* fileSystem.makeDirectory(repo, { recursive: true });

        const run = (cwd: string, args: ReadonlyArray<string>) =>
          execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

        run(repo, ["init", "-q"]);
        run(repo, ["config", "user.email", "test@test.com"]);
        run(repo, ["config", "user.name", "Test"]);
        yield* fileSystem.writeFileString(path.join(repo, "file.txt"), "v1\n");
        run(repo, ["add", "."]);
        run(repo, ["commit", "-qm", "initial"]);

        const headCommit = run(repo, ["rev-parse", "HEAD^{commit}"]);
        const headTree = run(repo, ["rev-parse", "HEAD^{tree}"]);
        run(repo, ["worktree", "add", "-q", "-b", "wt-branch", worktree, "HEAD"]);

        const fastRefs = yield* makeGitFastRefs;

        // Main repo and linked worktree share gitCommonDir and resolve checkoutId.
        const mainDirs = yield* fastRefs.resolveGitDirsFast(repo);
        const wtDirs = yield* fastRefs.resolveGitDirsFast(worktree);
        expect(mainDirs).not.toBeNull();
        expect(wtDirs).not.toBeNull();
        expect(mainDirs!.checkoutId).toBe(".");
        expect(wtDirs!.gitCommonDir).toBe(mainDirs!.gitCommonDir);
        expect(wtDirs!.gitDir).not.toBe(mainDirs!.gitDir);
        expect(wtDirs!.checkoutId.startsWith("worktrees/")).toBe(true);

        const readTracking = () =>
          fastRefs.resolveRemoteTrackingOidsFast(mainDirs!.gitCommonDir, [
            "refs/remotes/origin/absent",
          ]);
        expect(yield* readTracking()).toEqual([null]);

        // Subdirectory falls back to null (cwd !== toplevel).
        yield* fileSystem.makeDirectory(path.join(repo, "sub"));
        expect(yield* fastRefs.resolveGitDirsFast(path.join(repo, "sub"))).toBeNull();

        // Unknown commit OID returns undefined until verified and remembered.
        expect(yield* fastRefs.resolveHeadCommitFast(repo)).toBeUndefined();
        fastRefs.rememberCommitTree(mainDirs!.gitCommonDir, headCommit, headTree);
        expect(fastRefs.getKnownCommitTree(mainDirs!.gitCommonDir, headCommit)).toBe(headTree);
        expect((yield* fastRefs.resolveHeadCommitFast(repo))?.headCommit).toBe(headCommit);
        expect((yield* fastRefs.resolveHeadCommitFast(worktree))?.headCommit).toBe(headCommit);

        // Checkpoint ref existence reads loose refs, missing refs, and packed-refs.
        const existingRef = `${CHECKPOINT_REFS_PREFIX}/thread-1/turn/0`;
        const missingRef = `${CHECKPOINT_REFS_PREFIX}/thread-1/turn/1`;
        run(repo, ["update-ref", existingRef, headCommit]);
        const looseCheck = yield* fastRefs.hasCheckpointRefsFast(worktree, [
          existingRef,
          missingRef,
        ]);
        expect(looseCheck?.get(existingRef)).toBe(true);
        expect(looseCheck?.get(missingRef)).toBe(false);

        // Packing refs deletes the loose file; fast path reads packed-refs instead.
        run(repo, ["pack-refs", "--all"]);
        const packedCheck = yield* fastRefs.hasCheckpointRefsFast(repo, [existingRef, missingRef]);
        expect(packedCheck?.get(existingRef)).toBe(true);
        expect(packedCheck?.get(missingRef)).toBe(false);
        expect((yield* fastRefs.resolveHeadCommitFast(repo))?.headCommit).toBe(headCommit);

        // No legacy refs initially; creating one (loose or packed) disables the fast skip.
        expect(yield* fastRefs.hasNoLegacyT3CheckpointsFast(repo)).toBe(true);
        const legacyRef = `${LEGACY_CHECKPOINT_REFS_PREFIX}/thread-1/turn/0`;
        run(repo, ["update-ref", legacyRef, headCommit]);
        expect(yield* fastRefs.hasNoLegacyT3CheckpointsFast(repo)).toBe(false);
        run(repo, ["pack-refs", "--all"]);
        yield* fileSystem.remove(path.join(mainDirs!.gitCommonDir, "refs/t3"), {
          recursive: true,
          force: true,
        });
        expect(yield* fastRefs.hasNoLegacyT3CheckpointsFast(repo)).toBe(false);
        run(repo, ["update-ref", "-d", legacyRef]);
        expect(yield* fastRefs.hasNoLegacyT3CheckpointsFast(repo)).toBe(true);

        // Annotated (peeled) tag at a checkpoint ref falls back conservatively to undefined.
        const tagOid = run(repo, ["tag", "-a", "-m", "annotated", "v-test", headCommit]).length
          ? run(repo, ["rev-parse", "refs/tags/v-test"])
          : run(repo, ["rev-parse", "refs/tags/v-test"]);
        const peeledRef = `${CHECKPOINT_REFS_PREFIX}/thread-1/turn/9`;
        run(repo, ["update-ref", peeledRef, tagOid]);
        run(repo, ["pack-refs", "--all"]);
        fastRefs.rememberKnownCommit(mainDirs!.gitCommonDir, tagOid);
        expect(yield* fastRefs.hasCheckpointRefsFast(repo, [peeledRef])).toBeUndefined();

        // Reftable directory presence forces fallback.
        yield* fileSystem.makeDirectory(path.join(mainDirs!.gitCommonDir, "reftable"));
        expect(yield* readTracking()).toEqual([undefined]);
        expect(yield* fastRefs.resolveGitDirsFast(repo)).toBeNull();
        yield* fileSystem.remove(path.join(mainDirs!.gitCommonDir, "reftable"), {
          recursive: true,
        });
        expect(yield* fastRefs.resolveGitDirsFast(repo)).not.toBeNull();

        // `refs/replace` disables cached commit->tree lookup.
        const freshDirs = yield* fastRefs.resolveGitDirsFast(repo);
        expect(yield* fastRefs.resolveKnownCommitTreeFast(freshDirs!, headCommit)).toBe(headTree);
        yield* fileSystem.makeDirectory(path.join(mainDirs!.gitCommonDir, "refs/replace"), {
          recursive: true,
        });
        const dirsWithReplace = yield* fastRefs.resolveGitDirsFast(repo);
        expect(yield* readTracking()).toEqual([undefined]);
        expect(
          yield* fastRefs.resolveKnownCommitTreeFast(dirsWithReplace!, headCommit),
        ).toBeUndefined();
        yield* fileSystem.remove(path.join(mainDirs!.gitCommonDir, "refs/replace"), {
          recursive: true,
        });

        // Shared-clone `objects/info/alternates` forces fallback so pruned alternates cannot lie.
        yield* fileSystem.makeDirectory(path.join(mainDirs!.gitCommonDir, "objects/info"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(mainDirs!.gitCommonDir, "objects/info/alternates"),
          "/nonexistent\n",
        );
        expect(yield* fastRefs.resolveGitDirsFast(repo)).toBeNull();
        yield* fileSystem.remove(path.join(mainDirs!.gitCommonDir, "objects/info/alternates"));

        // GIT_DIR env override forces fallback.
        const prevGitDir = process.env.GIT_DIR;
        process.env.GIT_DIR = mainDirs!.gitCommonDir;
        try {
          expect(yield* readTracking()).toEqual([undefined]);
          expect(yield* fastRefs.resolveGitDirsFast(repo)).toBeNull();
        } finally {
          if (prevGitDir === undefined) {
            delete process.env.GIT_DIR;
          } else {
            process.env.GIT_DIR = prevGitDir;
          }
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "checks branch absence, worktree HEAD absence, and worktree HEAD verification conservatively",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "git-fast-refs-branch-wt-",
        });
        const repo = path.join(root, "repo");
        const worktree = path.join(root, "wt");
        yield* fileSystem.makeDirectory(repo, { recursive: true });

        const run = (cwd: string, args: ReadonlyArray<string>) =>
          execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

        run(repo, ["init", "-q"]);
        run(repo, ["config", "user.email", "test@test.com"]);
        run(repo, ["config", "user.name", "Test"]);
        yield* fileSystem.writeFileString(path.join(repo, "file.txt"), "v1\n");
        run(repo, ["add", "."]);
        run(repo, ["commit", "-qm", "initial"]);
        const mainBranch = run(repo, ["symbolic-ref", "--short", "HEAD"]);
        run(repo, ["worktree", "add", "-q", "-b", "threadlines/wt-1", worktree, "HEAD"]);

        const fastRefs = yield* makeGitFastRefs;

        // Branch absence: missing returns true; existing loose, packed, or symbolic returns false.
        expect(yield* fastRefs.branchNotPresentFast(repo, "threadlines/missing")).toBe(true);
        expect(yield* fastRefs.branchNotPresentFast(repo, "threadlines/wt-1")).toBe(false);
        run(repo, ["branch", "threadlines/packed-branch", "HEAD"]);
        run(repo, ["pack-refs", "--all"]);
        expect(yield* fastRefs.branchNotPresentFast(repo, "threadlines/packed-branch")).toBe(false);
        expect(yield* fastRefs.branchNotPresentFast(repo, "threadlines/still-missing")).toBe(true);

        // Symbolic ref alias must NOT be treated as absent or verified as a direct branch.
        run(repo, ["symbolic-ref", "refs/heads/threadlines/alias", `refs/heads/${mainBranch}`]);
        expect(yield* fastRefs.branchNotPresentFast(repo, "threadlines/alias")).toBe(false);

        // Worktree branch scan: absent returns true; active branch returns false.
        expect(yield* fastRefs.noWorktreeOnBranchFast(repo, "threadlines/missing")).toBe(true);
        expect(yield* fastRefs.noWorktreeOnBranchFast(repo, "threadlines/wt-1")).toBe(false);
        expect(yield* fastRefs.noWorktreeOnBranchFast(repo, mainBranch)).toBe(false);

        // Worktree HEAD verification: direct loose non-symbolic branch returns true; wrong branch false.
        // Recreate a fresh loose branch ref after pack-refs so the loose ref exists.
        const worktree2 = path.join(root, "wt2");
        run(repo, ["worktree", "add", "-q", "-b", "threadlines/wt-2", worktree2, "HEAD"]);
        expect(yield* fastRefs.verifyWorktreeHeadBranchFast(worktree2, "threadlines/wt-2")).toBe(
          true,
        );
        expect(yield* fastRefs.verifyWorktreeHeadBranchFast(worktree2, "threadlines/other")).toBe(
          false,
        );

        // Pointing HEAD at a symbolic branch alias must fail fast verification and force
        // `noWorktreeOnBranchFast` to fall back conservatively to Git.
        const wt2Dirs = yield* fastRefs.resolveGitDirsFast(worktree2);
        expect(wt2Dirs).not.toBeNull();
        yield* fileSystem.writeFileString(
          path.join(wt2Dirs!.gitDir, "HEAD"),
          "ref: refs/heads/threadlines/alias\n",
        );
        expect(yield* fastRefs.verifyWorktreeHeadBranchFast(worktree2, "threadlines/alias")).toBe(
          false,
        );
        expect(yield* fastRefs.noWorktreeOnBranchFast(repo, "threadlines/missing")).toBe(false);

        // Trailing Unicode whitespace (U+00A0) in HEAD must not be stripped into a different ref.
        yield* fileSystem.writeFileString(
          path.join(wt2Dirs!.gitDir, "HEAD"),
          "ref: refs/heads/threadlines/wt-2\u00A0\n",
        );
        expect(yield* fastRefs.noWorktreeOnBranchFast(repo, "threadlines/missing")).toBe(false);
        expect(yield* fastRefs.verifyWorktreeHeadBranchFast(worktree2, "threadlines/wt-2")).toBe(
          false,
        );

        // Restore wt2 HEAD and verify legacy symlink HEAD also forces conservative fallback.
        if (process.platform !== "win32") {
          const wt2HeadPath = path.join(wt2Dirs!.gitDir, "HEAD");
          yield* fileSystem.remove(wt2HeadPath);
          yield* fileSystem.symlink(
            path.join(wt2Dirs!.gitCommonDir, "refs", "heads", "threadlines", "wt-2"),
            wt2HeadPath,
          );
          expect(yield* fastRefs.noWorktreeOnBranchFast(repo, "threadlines/missing")).toBe(false);
          expect(yield* fastRefs.verifyWorktreeHeadBranchFast(worktree2, "threadlines/wt-2")).toBe(
            false,
          );
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "normalizes Windows path separators and drive casing for caches and rejects non-NotFound commondir errors",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "git-fast-refs-win-" });
        const repo = path.join(root, "repo");
        const worktree = path.join(root, "wt");
        yield* fileSystem.makeDirectory(repo, { recursive: true });

        const run = (cwd: string, args: ReadonlyArray<string>) =>
          execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

        run(repo, ["init", "-q"]);
        run(repo, ["config", "user.email", "test@test.com"]);
        run(repo, ["config", "user.name", "Test"]);
        yield* fileSystem.writeFileString(path.join(repo, "file.txt"), "v1\n");
        run(repo, ["add", "."]);
        run(repo, ["commit", "-qm", "initial"]);
        const headCommit = run(repo, ["rev-parse", "HEAD^{commit}"]);
        const headTree = run(repo, ["rev-parse", "HEAD^{tree}"]);
        run(repo, ["worktree", "add", "-q", "-b", "wt-branch", worktree, "HEAD"]);

        const fastRefs = yield* makeGitFastRefs;

        // Forward slashes (from `git rev-parse --path-format=absolute` on Windows)
        // must match backslashes and differing drive-letter case from `fs.realPath`.
        fastRefs.rememberCommitTree("C:/Users/Will/repo/.git", headCommit, headTree);
        expect(fastRefs.getKnownCommitTree("c:\\Users\\Will\\repo\\.git\\", headCommit)).toBe(
          headTree,
        );

        // Ensure the linked worktree admin dir has its own `refs/` directory (as per-worktree
        // refs like `refs/bisect` create), then inject a non-NotFound read error on `commondir`.
        const wtDirs = yield* fastRefs.resolveGitDirsFast(worktree);
        expect(wtDirs).not.toBeNull();
        yield* fileSystem.makeDirectory(path.join(wtDirs!.gitDir, "refs"), { recursive: true });

        const flakyFsLayer = Layer.succeed(FileSystem.FileSystem, {
          ...fileSystem,
          readFileString: (targetPath, encoding) =>
            targetPath === path.join(wtDirs!.gitDir, "commondir")
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "readFileString",
                    pathOrDescriptor: targetPath,
                    description: "Simulated Windows sharing violation reading commondir.",
                  }),
                )
              : fileSystem.readFileString(targetPath, encoding),
        });

        const fastRefsWithFlakyFs = yield* makeGitFastRefs.pipe(Effect.provide(flakyFsLayer));
        expect(yield* fastRefsWithFlakyFs.resolveGitDirsFast(worktree)).toBeNull();
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "resolves HEAD, worktree HEAD, checkpoint refs, missing refs, and packed refs via resolveRefOidsFast",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "git-fast-ref-oids-" });
        const repo = path.join(root, "repo");
        const worktree = path.join(root, "wt");
        const unborn = path.join(root, "unborn");
        yield* fileSystem.makeDirectory(repo, { recursive: true });
        yield* fileSystem.makeDirectory(unborn, { recursive: true });

        const run = (cwd: string, args: ReadonlyArray<string>) =>
          execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

        run(unborn, ["init", "-q"]);
        run(repo, ["init", "-q"]);
        run(repo, ["config", "user.email", "test@test.com"]);
        run(repo, ["config", "user.name", "Test"]);
        yield* fileSystem.writeFileString(path.join(repo, "file.txt"), "v1\n");
        run(repo, ["add", "."]);
        run(repo, ["commit", "-qm", "c1"]);
        const c1 = run(repo, ["rev-parse", "HEAD"]);

        run(repo, ["worktree", "add", "-q", "-b", "wt-branch", worktree, "HEAD"]);
        yield* fileSystem.writeFileString(path.join(worktree, "file.txt"), "v2\n");
        run(worktree, ["add", "."]);
        run(worktree, ["commit", "-qm", "c2"]);
        const c2 = run(worktree, ["rev-parse", "HEAD"]);

        const cp1 = `${CHECKPOINT_REFS_PREFIX}/thread-1/turn/1`;
        const cpMissing = `${CHECKPOINT_REFS_PREFIX}/thread-1/turn/99`;
        run(repo, ["update-ref", cp1, c1]);

        const fastRefs = yield* makeGitFastRefs;
        const mainDirs = yield* fastRefs.resolveGitDirsFast(repo);
        const wtDirs = yield* fastRefs.resolveGitDirsFast(worktree);
        const unbornDirs = yield* fastRefs.resolveGitDirsFast(unborn);
        expect(mainDirs).not.toBeNull();
        expect(wtDirs).not.toBeNull();
        expect(unbornDirs).not.toBeNull();

        // Main HEAD vs worktree HEAD differ and each resolves from its own gitDir/HEAD.
        expect(yield* fastRefs.resolveRefOidFast(mainDirs!, "HEAD")).toBe(c1);
        expect(yield* fastRefs.resolveRefOidFast(wtDirs!, "HEAD")).toBe(c2);
        // Unborn repo HEAD resolves to null (absent).
        expect(yield* fastRefs.resolveRefOidFast(unbornDirs!, "HEAD")).toBeNull();

        // Batch resolution: loose ref, missing ref, explicit hex OID, and unsupported revspec.
        expect(
          yield* fastRefs.resolveRefOidsFast(mainDirs!, ["HEAD", cp1, cpMissing, c2, "HEAD~1"]),
        ).toEqual([c1, c1, null, c2, undefined]);

        // After pack-refs --all, both HEAD and checkpoint refs still resolve via packed-refs.
        run(repo, ["pack-refs", "--all"]);
        expect(yield* fastRefs.resolveRefOidsFast(mainDirs!, ["HEAD", cp1, cpMissing])).toEqual([
          c1,
          c1,
          null,
        ]);
        const tracking = "refs/remotes/origin/feature/example";
        const absent = "refs/remotes/origin/absent";
        const symbolic = "refs/remotes/origin/HEAD";
        run(repo, ["update-ref", tracking, c1]);
        run(repo, ["symbolic-ref", symbolic, tracking]);
        const readTracking = () =>
          fastRefs.resolveRemoteTrackingOidsFast(wtDirs!.gitCommonDir, [
            tracking,
            absent,
            symbolic,
            "refs/remotes/../HEAD",
          ]);
        expect(yield* readTracking()).toEqual([c1, null, undefined, undefined]);
        run(repo, ["pack-refs", "--all"]);
        expect(yield* readTracking()).toEqual([c1, null, undefined, undefined]);
        // A loose update takes precedence over the older packed ref.
        run(repo, ["update-ref", tracking, c2]);
        run(repo, ["update-ref", absent, c1]);
        expect(yield* readTracking()).toEqual([c2, c1, undefined, undefined]);
        run(repo, ["update-ref", "-d", tracking]);
        expect(yield* readTracking()).toEqual([null, c1, undefined, undefined]);

        expect(yield* fastRefs.resolveRefOidFast(wtDirs!, "HEAD")).toBe(c2);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
