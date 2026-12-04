// @effect-diagnostics nodeBuiltinImport:off
import { execFileSync } from "node:child_process";
import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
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
});
