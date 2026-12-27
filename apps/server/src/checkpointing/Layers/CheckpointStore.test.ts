// @effect-diagnostics nodeBuiltinImport:off
import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import { describe, expect } from "vite-plus/test";

import { checkpointPreTurnRefForThreadTurnCount, checkpointRefForThreadTurn } from "../Utils.ts";
import { CHECKPOINT_REFS_PREFIX, LEGACY_CHECKPOINT_REFS_PREFIX } from "../../vcs/checkpointRefs.ts";
import { SCRATCH_INDEX_CACHE_PREFIX } from "../../vcs/scratchIndex.ts";
import { CheckpointStoreLive } from "./CheckpointStore.ts";
import { CheckpointStore } from "../Services/CheckpointStore.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import type { VcsError } from "@threadlines/contracts";
import { ServerConfig } from "../../config.ts";
import { ThreadId } from "@threadlines/contracts";

const ServerConfigLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-checkpoint-store-test-",
});
const VcsProcessTestLayer = VcsProcess.layer.pipe(Layer.provide(NodeServices.layer));
const VcsDriverTestLayer = VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcessTestLayer));
const CheckpointStoreTestLayer = CheckpointStoreLive.pipe(
  Layer.provideMerge(VcsDriverTestLayer),
  Layer.provideMerge(NodeServices.layer),
);
const TestLayer = CheckpointStoreTestLayer.pipe(
  Layer.provideMerge(VcsProcessTestLayer),
  Layer.provideMerge(VcsDriverTestLayer),
  Layer.provideMerge(ServerConfigLayer),
  Layer.provideMerge(NodeServices.layer),
);

function makeTmpDir(
  prefix = "checkpoint-store-test-",
): Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem | Scope.Scope> {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* fileSystem.makeTempDirectoryScoped({ prefix });
  });
}

function writeTextFile(
  filePath: string,
  contents: string,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.writeFileString(filePath, contents);
  });
}

function git(
  cwd: string,
  args: ReadonlyArray<string>,
  env?: NodeJS.ProcessEnv,
): Effect.Effect<string, VcsError, VcsProcess.VcsProcess> {
  return Effect.gen(function* () {
    const process = yield* VcsProcess.VcsProcess;
    const result = yield* process.run({
      operation: "CheckpointStore.test.git",
      command: "git",
      cwd,
      args,
      timeoutMs: 10_000,
      ...(env === undefined ? {} : { env }),
    });
    return result.stdout.trim();
  });
}

function initRepoWithCommit(
  cwd: string,
): Effect.Effect<
  void,
  VcsError | PlatformError.PlatformError,
  VcsProcess.VcsProcess | FileSystem.FileSystem
> {
  return Effect.gen(function* () {
    yield* git(cwd, ["init"]);
    yield* git(cwd, ["config", "user.email", "test@test.com"]);
    yield* git(cwd, ["config", "user.name", "Test"]);
    yield* git(cwd, ["config", "core.autocrlf", "false"]);
    yield* writeTextFile(path.join(cwd, "README.md"), "# test\n");
    yield* git(cwd, ["add", "."]);
    yield* git(cwd, ["commit", "-m", "initial commit"]);
  });
}

function buildLargeText(lineCount = 5_000): string {
  return Array.from({ length: lineCount }, (_, index) => `line ${String(index).padStart(5, "0")}`)
    .join("\n")
    .concat("\n");
}

it.layer(TestLayer)("CheckpointStoreLive", (it) => {
  describe("captureCheckpoint", () => {
    it.effect("records one snapshot under every ref it is given", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        yield* writeTextFile(path.join(tmp, "edited.txt"), "not committed\n");
        const checkpointStore = yield* CheckpointStore;
        const threadId = ThreadId.make("thread-one-capture");
        const baselineRef = checkpointRefForThreadTurn(threadId, 0);
        const preTurnRef = checkpointPreTurnRefForThreadTurnCount(threadId, 1);

        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: baselineRef,
          alsoCheckpointRefs: [preTurnRef],
        });

        const baselineCommit = yield* git(tmp, ["rev-parse", baselineRef]);
        expect(yield* git(tmp, ["rev-parse", preTurnRef])).toBe(baselineCommit);
        expect(yield* git(tmp, ["show", `${preTurnRef}:edited.txt`])).toBe("not committed");
      }),
    );

    it.effect("records the same snapshot from a cached scratch index as from a cold one", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const tmp = yield* makeTmpDir();
        const scratch = yield* makeTmpDir("checkpoint-store-cold-index-");
        yield* initRepoWithCommit(tmp);
        yield* writeTextFile(path.join(tmp, "edited.txt"), "edit v1\n");
        yield* writeTextFile(path.join(tmp, "doomed.txt"), "doomed\n");
        yield* writeTextFile(path.join(tmp, "crlf.txt"), "one\r\ntwo\r\n");
        yield* git(tmp, ["add", "."]);
        yield* git(tmp, ["commit", "-m", "files"]);
        // Older than any index written below, so git trusts their stat data.
        const past = new Date(Date.now() - 60_000);
        for (const name of ["README.md", "edited.txt", "doomed.txt", "crlf.txt"]) {
          yield* fileSystem.utimes(path.join(tmp, name), past, past);
        }
        const checkpointStore = yield* CheckpointStore;
        const threadId = ThreadId.make("thread-cached-capture");
        let turn = 0;
        const coldEnv = { GIT_INDEX_FILE: path.join(scratch, "index") };
        const expectCaptureMatchesCold = Effect.gen(function* () {
          yield* fileSystem.remove(coldEnv.GIT_INDEX_FILE, { force: true });
          yield* git(tmp, ["read-tree", "HEAD"], coldEnv);
          yield* git(tmp, ["add", "-A", "--", "."], coldEnv);
          const coldTree = yield* git(tmp, ["write-tree"], coldEnv);
          turn += 1;
          const checkpointRef = checkpointRefForThreadTurn(threadId, turn);
          yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef });
          expect(yield* git(tmp, ["rev-parse", `${checkpointRef}^{tree}`])).toBe(coldTree);
        });
        const cacheNames = fileSystem
          .readDirectory(path.join(tmp, ".git"))
          .pipe(
            Effect.map((names) =>
              names.filter((name) => name.startsWith(SCRATCH_INDEX_CACHE_PREFIX)),
            ),
          );

        yield* expectCaptureMatchesCold;
        expect(yield* cacheNames).toHaveLength(1);

        // Right after that capture: an edit that keeps the size, a deletion
        // and a new file.
        yield* writeTextFile(path.join(tmp, "edited.txt"), "edit v2\n");
        yield* fileSystem.remove(path.join(tmp, "doomed.txt"));
        yield* writeTextFile(path.join(tmp, "fresh.txt"), "fresh\n");
        yield* expectCaptureMatchesCold;

        // New line-ending rules change crlf.txt's blob, not its bytes, even
        // from an attributes file git ignores.
        yield* writeTextFile(path.join(tmp, ".gitignore"), "/.gitattributes\n");
        yield* expectCaptureMatchesCold;
        yield* writeTextFile(path.join(tmp, ".gitattributes"), "*.txt text eol=lf\n");
        yield* expectCaptureMatchesCold;
        expect(yield* cacheNames).toHaveLength(1);

        // Under ignoreStat, an index built from scratch marks every file it
        // records as unchanged; a cached copy would then skip README.md's edit.
        yield* git(tmp, ["config", "core.ignoreStat", "2"]);
        for (const name of yield* cacheNames) {
          yield* fileSystem.remove(path.join(tmp, ".git", name));
        }
        yield* expectCaptureMatchesCold;
        yield* writeTextFile(path.join(tmp, "README.md"), "# TEST\n");
        yield* expectCaptureMatchesCold;
        yield* git(tmp, ["config", "--unset", "core.ignoreStat"]);

        // A cache git cannot read falls back to the cold path.
        for (const name of yield* cacheNames) {
          yield* writeTextFile(path.join(tmp, ".git", name), "not an index");
        }
        yield* expectCaptureMatchesCold;
      }),
    );
  });

  describe("checkpointCheckouts", () => {
    it.effect("says which checkout of the repository each snapshot was taken in", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir();
        const worktree = path.join(yield* makeTmpDir("checkpoint-store-worktree-"), "feature");
        yield* initRepoWithCommit(tmp);
        yield* git(tmp, ["worktree", "add", "-b", "feature", worktree]);
        const checkpointStore = yield* CheckpointStore;
        const threadId = ThreadId.make("thread-two-checkouts");
        const inProject = checkpointRefForThreadTurn(threadId, 1);
        const inWorktree = checkpointRefForThreadTurn(threadId, 2);
        const older = checkpointRefForThreadTurn(threadId, 3);
        const gone = checkpointRefForThreadTurn(threadId, 4);

        // A thread that worked in the project folder, then moved to the worktree.
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: inProject });
        // Taken from a folder inside it: a checkout is its root, however deep the cwd.
        yield* git(worktree, ["mv", "README.md", "docs.md"]);
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(path.join(worktree, "src"));
        yield* checkpointStore.captureCheckpoint({
          cwd: path.join(worktree, "src"),
          checkpointRef: inWorktree,
        });
        // A snapshot from before they recorded their checkout.
        const tree = yield* git(tmp, ["rev-parse", "HEAD^{tree}"]);
        const legacy = yield* git(tmp, [
          "commit-tree",
          tree,
          "-m",
          `threadlines checkpoint ref=${older}`,
        ]);
        yield* git(tmp, ["update-ref", older, legacy]);

        const checkpointRefs = [inProject, inWorktree, older, gone];
        expect(yield* checkpointStore.checkpointCheckouts({ cwd: tmp, checkpointRefs })).toEqual([
          "here",
          "elsewhere",
          "unknown",
          "unknown",
        ]);
        // The same snapshots, asked from the worktree it moved to.
        expect(
          yield* checkpointStore.checkpointCheckouts({ cwd: worktree, checkpointRefs }),
        ).toEqual(["elsewhere", "here", "unknown", "unknown"]);

        // A checkout is still itself after its folder is renamed: its
        // snapshots stay revertible there.
        const renamed = path.join(path.dirname(worktree), "renamed");
        yield* git(tmp, ["worktree", "move", worktree, renamed]);
        expect(
          yield* checkpointStore.checkpointCheckouts({ cwd: renamed, checkpointRefs }),
        ).toEqual(["elsewhere", "here", "unknown", "unknown"]);
      }),
    );
  });

  describe("diffCheckpoints", () => {
    it.effect("returns full oversized checkpoint diffs without truncation", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore;
        const threadId = ThreadId.make("thread-checkpoint-store");
        const fromCheckpointRef = checkpointRefForThreadTurn(threadId, 0);
        const toCheckpointRef = checkpointRefForThreadTurn(threadId, 1);

        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: fromCheckpointRef,
        });
        yield* writeTextFile(path.join(tmp, "README.md"), buildLargeText());
        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: toCheckpointRef,
        });

        const diff = yield* checkpointStore.diffCheckpoints({
          cwd: tmp,
          fromCheckpointRef,
          toCheckpointRef,
          ignoreWhitespace: true,
        });

        expect(diff).toContain("diff --git");
        expect(diff).not.toContain("[truncated]");
        expect(diff).toContain("+line 04999");
      }),
    );

    it.effect("can hide indentation churn when changes wrap existing lines", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore;
        const threadId = ThreadId.make("thread-checkpoint-store-whitespace");
        const fromCheckpointRef = checkpointRefForThreadTurn(threadId, 0);
        const toCheckpointRef = checkpointRefForThreadTurn(threadId, 1);

        const componentPath = path.join(tmp, "Component.tsx");
        yield* writeTextFile(
          componentPath,
          [
            "export function View() {",
            "  return (",
            "    <section>",
            "      <h1>Title</h1>",
            "      <p>Body</p>",
            "    </section>",
            "  );",
            "}",
            "",
          ].join("\n"),
        );
        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: fromCheckpointRef,
        });
        yield* writeTextFile(
          componentPath,
          [
            "export function View() {",
            "  return (",
            "    <section>",
            "      {isReady ? (",
            "        <div>",
            "          <h1>Title</h1>",
            "          <p>Body</p>",
            "        </div>",
            "      ) : null}",
            "    </section>",
            "  );",
            "}",
            "",
          ].join("\n"),
        );
        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: toCheckpointRef,
        });

        const normalDiff = yield* checkpointStore.diffCheckpoints({
          cwd: tmp,
          fromCheckpointRef,
          toCheckpointRef,
          ignoreWhitespace: false,
        });
        const whitespaceIgnoredDiff = yield* checkpointStore.diffCheckpoints({
          cwd: tmp,
          fromCheckpointRef,
          toCheckpointRef,
          ignoreWhitespace: true,
        });

        expect(normalDiff).toContain("diff --git");
        expect(normalDiff).toContain("-      <h1>Title</h1>");
        expect(normalDiff).toContain("+          <h1>Title</h1>");
        expect(whitespaceIgnoredDiff).toContain("diff --git");
        expect(whitespaceIgnoredDiff).toContain("+      {isReady ? (");
        expect(whitespaceIgnoredDiff).toContain("+        <div>");
        expect(whitespaceIgnoredDiff).not.toContain("-      <h1>Title</h1>");
        expect(whitespaceIgnoredDiff).not.toContain("+          <h1>Title</h1>");
      }),
    );

    it.effect("restricts checkpoint diffs to literal attributed file paths", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore;
        const threadId = ThreadId.make("thread-checkpoint-store-attributed-paths");
        const fromCheckpointRef = checkpointRefForThreadTurn(threadId, 0);
        const toCheckpointRef = checkpointRefForThreadTurn(threadId, 1);

        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: fromCheckpointRef });
        yield* writeTextFile(path.join(tmp, "README.md"), "# attributed\n");
        yield* writeTextFile(path.join(tmp, "foreign.txt"), "unrelated session\n");
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: toCheckpointRef });

        const diff = yield* checkpointStore.diffCheckpoints({
          cwd: tmp,
          fromCheckpointRef,
          toCheckpointRef,
          ignoreWhitespace: true,
          filePaths: ["README.md"],
        });

        expect(diff).toContain("diff --git a/README.md b/README.md");
        expect(diff).not.toContain("foreign.txt");

        // Scoped to a rename's new path, the diff still reads as a rename
        // rather than a whole added file.
        const renamedCheckpointRef = checkpointRefForThreadTurn(threadId, 2);
        yield* writeTextFile(path.join(tmp, "notes.md"), buildLargeText(40));
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: toCheckpointRef });
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.rename(path.join(tmp, "notes.md"), path.join(tmp, "guide.md"));
        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: renamedCheckpointRef,
        });
        const renameDiff = yield* checkpointStore.diffCheckpoints({
          cwd: tmp,
          fromCheckpointRef: toCheckpointRef,
          toCheckpointRef: renamedCheckpointRef,
          ignoreWhitespace: true,
          filePaths: ["guide.md"],
        });
        expect(renameDiff).toContain("rename from notes.md");
        expect(renameDiff).toContain("rename to guide.md");
      }),
    );
  });

  describe("head movement", () => {
    it.effect(
      "separates history that moved HEAD from edits and measures what stayed uncommitted",
      () =>
        Effect.gen(function* () {
          const tmp = yield* makeTmpDir();
          yield* initRepoWithCommit(tmp);
          const checkpointStore = yield* CheckpointStore;
          const threadId = ThreadId.make("thread-checkpoint-store-head-movement");
          const fromCheckpointRef = checkpointRefForThreadTurn(threadId, 0);
          const toCheckpointRef = checkpointRefForThreadTurn(threadId, 1);
          const branch = yield* git(tmp, ["symbolic-ref", "--short", "HEAD"]);

          // Before the turn: upstream work on another branch, a commit the turn
          // will cherry-pick, and a local commit the turn will amend. Dated in
          // the past so HEAD's reflog places them before the snapshot.
          const earlier = {
            GIT_AUTHOR_DATE: "2001-01-01T00:00:00Z",
            GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z",
          };
          yield* git(tmp, ["checkout", "-b", "upstream"], earlier);
          yield* writeTextFile(path.join(tmp, "upstream.txt"), "from upstream\n");
          yield* writeTextFile(path.join(tmp, "mixed.txt"), "from upstream\n");
          yield* git(tmp, ["add", "."], earlier);
          yield* git(tmp, ["commit", "-m", "upstream work"], earlier);
          yield* git(tmp, ["checkout", "-b", "side", branch], earlier);
          yield* writeTextFile(path.join(tmp, "picked.txt"), "picked\n");
          yield* git(tmp, ["add", "picked.txt"], earlier);
          yield* git(tmp, ["commit", "-m", "side work"], earlier);
          yield* git(tmp, ["checkout", branch], earlier);
          yield* writeTextFile(path.join(tmp, "amended.txt"), "draft\n");
          yield* writeTextFile(path.join(tmp, "withdrawn.txt"), "second thoughts\n");
          yield* git(tmp, ["add", "amended.txt", "withdrawn.txt"], earlier);
          yield* git(tmp, ["commit", "-m", "draft"], earlier);

          yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: fromCheckpointRef });

          // The turn: amend the older commit (changing one file and taking
          // another back out), merge upstream, cherry-pick, commit its own
          // file, then leave edits uncommitted -- including on top of a merged
          // file.
          yield* writeTextFile(path.join(tmp, "amended.txt"), "final\n");
          yield* git(tmp, ["rm", "--quiet", "withdrawn.txt"]);
          yield* git(tmp, ["commit", "--amend", "--no-edit", "--all"]);
          yield* git(tmp, ["merge", "--no-edit", "upstream"]);
          yield* git(tmp, ["cherry-pick", "side"]);
          yield* writeTextFile(path.join(tmp, "own.txt"), "agent commit\n");
          yield* git(tmp, ["add", "own.txt"]);
          yield* git(tmp, ["commit", "-m", "agent work"]);
          yield* writeTextFile(path.join(tmp, "mixed.txt"), "from upstream\nagent line\n");
          yield* writeTextFile(path.join(tmp, "edited.txt"), "one\ntwo\n");
          yield* git(tmp, ["mv", "README.md", "GUIDE.md"]);

          yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: toCheckpointRef });

          const headMovementPaths = yield* checkpointStore.listHeadMovementPaths({
            cwd: tmp,
            fromCheckpointRef,
            toCheckpointRef,
          });
          expect([...headMovementPaths].toSorted()).toEqual(["picked.txt", "upstream.txt"]);

          const uncommitted = yield* checkpointStore.diffCheckpointAgainstHead({
            cwd: tmp,
            checkpointRef: toCheckpointRef,
          });
          expect(
            [...(uncommitted ?? [])].toSorted((left, right) => left.path.localeCompare(right.path)),
          ).toEqual([
            { path: "edited.txt", additions: 2, deletions: 0 },
            { path: "GUIDE.md", previousPath: "README.md", additions: 0, deletions: 0 },
            { path: "mixed.txt", additions: 1, deletions: 0 },
          ]);

          // Without head movement there is nothing to leave out.
          expect(
            yield* checkpointStore.listHeadMovementPaths({
              cwd: tmp,
              fromCheckpointRef: toCheckpointRef,
              toCheckpointRef,
            }),
          ).toEqual([]);
        }),
    );
  });

  describe("selective revert operations", () => {
    it.effect("diffs checkpoint entries and restores only the requested paths", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore;
        const threadId = ThreadId.make("thread-selective-restore");
        const targetCheckpointRef = checkpointRefForThreadTurn(threadId, 1);
        const latestCheckpointRef = checkpointRefForThreadTurn(threadId, 2);

        yield* writeTextFile(path.join(tmp, "mine.txt"), "mine v1\n");
        yield* writeTextFile(path.join(tmp, "doomed.txt"), "doomed v1\n");
        yield* writeTextFile(path.join(tmp, "foreign.txt"), "foreign v1\n");
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: targetCheckpointRef });

        // The thread edits mine.txt, deletes doomed.txt, and creates fresh.txt.
        yield* writeTextFile(path.join(tmp, "mine.txt"), "mine v2\n");
        yield* fileSystem.remove(path.join(tmp, "doomed.txt"));
        yield* writeTextFile(path.join(tmp, "fresh.txt"), "fresh v1\n");
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: latestCheckpointRef });

        // Another session changes foreign.txt after the thread's last snapshot.
        yield* writeTextFile(path.join(tmp, "foreign.txt"), "foreign v2\n");

        const targetCommit = yield* checkpointStore.resolveCheckpointCommit({
          cwd: tmp,
          checkpointRef: targetCheckpointRef,
        });
        const latestCommit = yield* checkpointStore.resolveCheckpointCommit({
          cwd: tmp,
          checkpointRef: latestCheckpointRef,
        });
        expect(targetCommit).not.toBeNull();
        expect(latestCommit).not.toBeNull();

        const entries = yield* checkpointStore.diffCheckpointEntries({
          cwd: tmp,
          fromCommit: targetCommit ?? "",
          toCommit: latestCommit ?? "",
        });
        const entryByPath = new Map(entries.map((entry) => [entry.path, entry]));
        expect([...entryByPath.keys()].toSorted()).toEqual(["doomed.txt", "fresh.txt", "mine.txt"]);
        expect(entryByPath.get("mine.txt")?.fromOid).not.toBeNull();
        expect(entryByPath.get("mine.txt")?.toOid).not.toBeNull();
        expect(entryByPath.get("doomed.txt")?.toOid).toBeNull();
        expect(entryByPath.get("fresh.txt")?.fromOid).toBeNull();

        const worktreeStates = yield* checkpointStore.hashWorktreePaths({
          cwd: tmp,
          paths: ["mine.txt", "doomed.txt", "fresh.txt"],
        });
        const stateByPath = new Map(worktreeStates.map((state) => [state.path, state]));
        expect(stateByPath.get("mine.txt")?.kind).toBe("file");
        expect(stateByPath.get("mine.txt")?.oid).toBe(entryByPath.get("mine.txt")?.toOid);
        expect(stateByPath.get("doomed.txt")?.kind).toBe("missing");
        expect(stateByPath.get("fresh.txt")?.oid).toBe(entryByPath.get("fresh.txt")?.toOid);

        yield* checkpointStore.restoreCheckpointPaths({
          cwd: tmp,
          checkpointCommit: targetCommit ?? "",
          restorePaths: ["mine.txt", "doomed.txt"],
          deletePaths: ["fresh.txt"],
        });

        expect(yield* fileSystem.readFileString(path.join(tmp, "mine.txt"))).toBe("mine v1\n");
        expect(yield* fileSystem.readFileString(path.join(tmp, "doomed.txt"))).toBe("doomed v1\n");
        expect(yield* fileSystem.exists(path.join(tmp, "fresh.txt"))).toBe(false);
        // The untouched path keeps the other session's content.
        expect(yield* fileSystem.readFileString(path.join(tmp, "foreign.txt"))).toBe(
          "foreign v2\n",
        );
      }),
    );

    it.effect("keeps the restored file when only the case of its name had changed", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore;
        const checkpointRef = checkpointRefForThreadTurn(ThreadId.make("thread-case"), 1);
        yield* writeTextFile(path.join(tmp, "Notes.txt"), "notes\n");
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef });
        yield* fileSystem.rename(path.join(tmp, "Notes.txt"), path.join(tmp, "notes.txt"));

        yield* checkpointStore.restoreCheckpointPaths({
          cwd: tmp,
          checkpointCommit:
            (yield* checkpointStore.resolveCheckpointCommit({ cwd: tmp, checkpointRef })) ?? "",
          restorePaths: ["Notes.txt"],
          deletePaths: ["notes.txt"],
        });

        const files = yield* fileSystem.readDirectory(tmp);
        expect(files.filter((name) => name !== ".git").toSorted()).toEqual([
          "Notes.txt",
          "README.md",
        ]);
        expect(yield* fileSystem.readFileString(path.join(tmp, "Notes.txt"))).toBe("notes\n");
      }),
    );

    it.effect("reports a path as something else when putting it back would replace that", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore;
        const kindOf = (relativePath: string) =>
          checkpointStore
            .hashWorktreePaths({ cwd: tmp, paths: [relativePath] })
            .pipe(Effect.map(([state]) => state?.kind));

        yield* writeTextFile(path.join(tmp, "tool"), "a file where a folder was\n");
        expect(yield* kindOf("tool")).toBe("file");
        expect(yield* kindOf("tool/main")).toBe("other");
        expect(yield* kindOf("gone/main")).toBe("missing");
        if (process.platform !== "win32") {
          // The link reads like the file it leads to, which may be the only copy.
          yield* fileSystem.symlink("tool", path.join(tmp, "link"));
          expect(yield* kindOf("link")).toBe("other");
        }
      }),
    );

    it.effect("applies inverse hunks around non-overlapping later edits and rejects overlaps", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore;
        const threadId = ThreadId.make("thread-hunk-restore");
        const targetCheckpointRef = checkpointRefForThreadTurn(threadId, 1);
        const latestCheckpointRef = checkpointRefForThreadTurn(threadId, 2);

        const lines = (first: string, last: string): string =>
          [first, "line2", "line3", "line4", "line5", "line6", "line7", "line8", "line9", last]
            .join("\n")
            .concat("\n");

        const filePath = path.join(tmp, "lines.txt");
        yield* writeTextFile(filePath, lines("line1", "line10"));
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: targetCheckpointRef });

        // The thread edits the first line.
        yield* writeTextFile(filePath, lines("line1-thread", "line10"));
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: latestCheckpointRef });

        // Another actor later edits the last line, far from the thread's hunk.
        yield* writeTextFile(filePath, lines("line1-thread", "line10-other"));

        const targetCommit = yield* checkpointStore.resolveCheckpointCommit({
          cwd: tmp,
          checkpointRef: targetCheckpointRef,
        });
        const latestCommit = yield* checkpointStore.resolveCheckpointCommit({
          cwd: tmp,
          checkpointRef: latestCheckpointRef,
        });

        const applied = yield* checkpointStore.restoreCheckpointFileEdits({
          cwd: tmp,
          path: "lines.txt",
          steps: [{ fromCommit: latestCommit ?? "", toCommit: targetCommit ?? "" }],
        });
        expect(applied).toBe(true);
        // The thread's edit is undone while the other actor's edit survives.
        expect(yield* fileSystem.readFileString(filePath)).toBe(lines("line1", "line10-other"));

        // Overlapping case: the other actor rewrites the same line the
        // thread touched, so the inverse patch must be refused.
        yield* writeTextFile(filePath, lines("line1", "line10"));
        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: checkpointRefForThreadTurn(threadId, 3),
        });
        yield* writeTextFile(filePath, lines("line1-thread-again", "line10"));
        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: checkpointRefForThreadTurn(threadId, 4),
        });
        yield* writeTextFile(filePath, lines("line1-other-overwrite", "line10"));

        const overlapTargetCommit = yield* checkpointStore.resolveCheckpointCommit({
          cwd: tmp,
          checkpointRef: checkpointRefForThreadTurn(threadId, 3),
        });
        const overlapLatestCommit = yield* checkpointStore.resolveCheckpointCommit({
          cwd: tmp,
          checkpointRef: checkpointRefForThreadTurn(threadId, 4),
        });
        const overlapApplied = yield* checkpointStore.restoreCheckpointFileEdits({
          cwd: tmp,
          path: "lines.txt",
          steps: [{ fromCommit: overlapLatestCommit ?? "", toCommit: overlapTargetCommit ?? "" }],
        });
        expect(overlapApplied).toBe(false);
        expect(yield* fileSystem.readFileString(filePath)).toBe(
          lines("line1-other-overwrite", "line10"),
        );
      }),
    );

    it.effect(
      "preserves CRLF line endings when selectively reverting under core.autocrlf=true",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const tmp = yield* makeTmpDir();
          yield* initRepoWithCommit(tmp);
          yield* git(tmp, ["config", "core.autocrlf", "true"]);
          const checkpointStore = yield* CheckpointStore;
          const threadId = ThreadId.make("thread-crlf-revert");
          const targetCheckpointRef = checkpointRefForThreadTurn(threadId, 1);
          const latestCheckpointRef = checkpointRefForThreadTurn(threadId, 2);

          const crlfLines = (first: string, last: string) =>
            [first, "line2", "line3", "line4", "line5", "line6", "line7", "line8", "line9", last]
              .join("\r\n")
              .concat("\r\n");

          const filePath = path.join(tmp, "crlf-lines.txt");
          yield* writeTextFile(filePath, crlfLines("line1", "line10"));
          yield* checkpointStore.captureCheckpoint({
            cwd: tmp,
            checkpointRef: targetCheckpointRef,
          });

          yield* writeTextFile(filePath, crlfLines("line1-thread", "line10"));
          yield* checkpointStore.captureCheckpoint({
            cwd: tmp,
            checkpointRef: latestCheckpointRef,
          });

          // Another actor edits a disjoint line while keeping Windows CRLF endings.
          yield* writeTextFile(filePath, crlfLines("line1-thread", "line10-other"));

          const targetCommit = yield* checkpointStore.resolveCheckpointCommit({
            cwd: tmp,
            checkpointRef: targetCheckpointRef,
          });
          const latestCommit = yield* checkpointStore.resolveCheckpointCommit({
            cwd: tmp,
            checkpointRef: latestCheckpointRef,
          });

          const applied = yield* checkpointStore.restoreCheckpointFileEdits({
            cwd: tmp,
            path: "crlf-lines.txt",
            steps: [{ fromCommit: latestCommit ?? "", toCommit: targetCommit ?? "" }],
          });
          expect(applied).toBe(true);
          expect(yield* fileSystem.readFileString(filePath)).toBe(
            crlfLines("line1", "line10-other"),
          );

          // The same when that edit has the other line ending. It keeps it.
          const withUnixLine = (text: string) => text.replace("line10\r\n", "line10-other\n");
          yield* writeTextFile(filePath, withUnixLine(crlfLines("line1-thread", "line10")));
          expect(
            yield* checkpointStore.restoreCheckpointFileEdits({
              cwd: tmp,
              path: "crlf-lines.txt",
              steps: [{ fromCommit: latestCommit ?? "", toCommit: targetCommit ?? "" }],
            }),
          ).toBe(true);
          expect(yield* fileSystem.readFileString(filePath)).toBe(
            withUnixLine(crlfLines("line1", "line10")),
          );
        }),
    );

    it.effect("hunk-reverts an EOF append when another session appended right after it", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore;
        const threadId = ThreadId.make("thread-eof-append");
        const targetCheckpointRef = checkpointRefForThreadTurn(threadId, 1);
        const latestCheckpointRef = checkpointRefForThreadTurn(threadId, 2);

        const baseline = ["# TODO", "", "- [ ] existing item"].join("\n").concat("\n");
        const threadBlock = ["", "## thread scratchpad", "", "- [ ] mine"].join("\n").concat("\n");
        const foreignBlock = ["", "## second session", "", "- [ ] theirs"].join("\n").concat("\n");

        const filePath = path.join(tmp, "notes.md");
        yield* writeTextFile(filePath, baseline);
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: targetCheckpointRef });

        // The thread appends its block at the end of the file.
        yield* writeTextFile(filePath, baseline + threadBlock);
        yield* checkpointStore.captureCheckpoint({ cwd: tmp, checkpointRef: latestCheckpointRef });

        // Another session appends its own block directly after the thread's.
        yield* writeTextFile(filePath, baseline + threadBlock + foreignBlock);

        const targetCommit = yield* checkpointStore.resolveCheckpointCommit({
          cwd: tmp,
          checkpointRef: targetCheckpointRef,
        });
        const latestCommit = yield* checkpointStore.resolveCheckpointCommit({
          cwd: tmp,
          checkpointRef: latestCheckpointRef,
        });

        const applied = yield* checkpointStore.restoreCheckpointFileEdits({
          cwd: tmp,
          path: "notes.md",
          steps: [{ fromCommit: latestCommit ?? "", toCommit: targetCommit ?? "" }],
        });

        expect(applied).toBe(true);
        expect(yield* fileSystem.readFileString(filePath)).toBe(baseline + foreignBlock);
      }),
    );

    it.effect("rolls a thread's turns back one at a time around interleaved foreign edits", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore;
        const threadId = ThreadId.make("thread-turn-rollback");

        // Another session created the file (the thread's pre-turn snapshot
        // records that pristine state), then the thread edited it twice.
        const foreignPristine = ["# Notes", "", "- original item"].join("\n").concat("\n");
        const afterFirstEdit = ["# Notes", "", "- original item (edited by thread)"]
          .join("\n")
          .concat("\n");
        const afterSecondEdit = [
          "# Notes",
          "",
          "- original item (edited by thread)",
          "- second thread item",
        ]
          .join("\n")
          .concat("\n");

        const filePath = path.join(tmp, "notes.md");
        yield* writeTextFile(filePath, foreignPristine);
        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: checkpointRefForThreadTurn(threadId, 10),
        });
        yield* writeTextFile(filePath, afterFirstEdit);
        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: checkpointRefForThreadTurn(threadId, 11),
        });
        yield* writeTextFile(filePath, afterSecondEdit);
        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: checkpointRefForThreadTurn(threadId, 12),
        });

        const preFirst = yield* checkpointStore.resolveCheckpointCommit({
          cwd: tmp,
          checkpointRef: checkpointRefForThreadTurn(threadId, 10),
        });
        const postFirst = yield* checkpointStore.resolveCheckpointCommit({
          cwd: tmp,
          checkpointRef: checkpointRefForThreadTurn(threadId, 11),
        });
        const postSecond = yield* checkpointStore.resolveCheckpointCommit({
          cwd: tmp,
          checkpointRef: checkpointRefForThreadTurn(threadId, 12),
        });

        // Undo newest-first: second edit, then first edit.
        const applied = yield* checkpointStore.restoreCheckpointFileEdits({
          cwd: tmp,
          path: "notes.md",
          steps: [
            { fromCommit: postSecond ?? "", toCommit: postFirst ?? "" },
            { fromCommit: postFirst ?? "", toCommit: preFirst ?? "" },
          ],
        });
        expect(applied).toBe(true);
        // The foreign creation survives; both thread edits are unwound.
        expect(yield* fileSystem.readFileString(filePath)).toBe(foreignPristine);

        // Atomicity: when a later step cannot merge, no step is written.
        yield* writeTextFile(filePath, afterSecondEdit);
        yield* checkpointStore.captureCheckpoint({
          cwd: tmp,
          checkpointRef: checkpointRefForThreadTurn(threadId, 13),
        });
        // A foreign actor rewrites the line the first edit touched.
        const conflicted = [
          "# Notes",
          "",
          "- original item (rewritten by someone else)",
          "- second thread item",
        ]
          .join("\n")
          .concat("\n");
        yield* writeTextFile(filePath, conflicted);

        const blockedApplied = yield* checkpointStore.restoreCheckpointFileEdits({
          cwd: tmp,
          path: "notes.md",
          steps: [
            { fromCommit: postSecond ?? "", toCommit: postFirst ?? "" },
            { fromCommit: postFirst ?? "", toCommit: preFirst ?? "" },
          ],
        });
        expect(blockedApplied).toBe(false);
        expect(yield* fileSystem.readFileString(filePath)).toBe(conflicted);
      }),
    );

    it.effect("reports non-file worktree paths and honors head fallback resolution", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore;
        const threadId = ThreadId.make("thread-selective-kinds");
        const missingCheckpointRef = checkpointRefForThreadTurn(threadId, 0);

        yield* fileSystem.makeDirectory(path.join(tmp, "a-directory"));

        const states = yield* checkpointStore.hashWorktreePaths({
          cwd: tmp,
          paths: ["a-directory", "not-there.txt"],
        });
        expect(states).toEqual([
          { path: "a-directory", kind: "other", oid: null },
          { path: "not-there.txt", kind: "missing", oid: null },
        ]);

        const withoutFallback = yield* checkpointStore.resolveCheckpointCommit({
          cwd: tmp,
          checkpointRef: missingCheckpointRef,
        });
        expect(withoutFallback).toBeNull();

        const headCommit = yield* git(tmp, ["rev-parse", "HEAD"]);
        const withFallback = yield* checkpointStore.resolveCheckpointCommit({
          cwd: tmp,
          checkpointRef: missingCheckpointRef,
          fallbackToHead: true,
        });
        expect(withFallback).toBe(headCommit);
      }),
    );
  });

  describe("legacy checkpoint ref migration", () => {
    const toLegacyRef = (checkpointRef: string): string =>
      checkpointRef.replace(CHECKPOINT_REFS_PREFIX, LEGACY_CHECKPOINT_REFS_PREFIX);

    const listLegacyRefs = (cwd: string) =>
      git(cwd, ["for-each-ref", "--format=%(refname)", LEGACY_CHECKPOINT_REFS_PREFIX]);

    it.effect("moves refs/t3 checkpoint refs to the threadlines namespace on first use", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore;
        const threadId = ThreadId.make("thread-legacy-migration");
        const checkpointRef = checkpointRefForThreadTurn(threadId, 1);
        const headCommit = yield* git(tmp, ["rev-parse", "HEAD"]);
        yield* git(tmp, ["update-ref", toLegacyRef(checkpointRef), headCommit]);

        const hasCheckpoint = yield* checkpointStore.hasCheckpointRef({
          cwd: tmp,
          checkpointRef,
        });

        expect(hasCheckpoint).toBe(true);
        expect(yield* git(tmp, ["rev-parse", checkpointRef])).toBe(headCommit);
        expect(yield* listLegacyRefs(tmp)).toBe("");
      }),
    );

    it.effect("keeps existing threadlines refs on collision and still drops legacy refs", () =>
      Effect.gen(function* () {
        const tmp = yield* makeTmpDir();
        yield* initRepoWithCommit(tmp);
        const checkpointStore = yield* CheckpointStore;
        const threadId = ThreadId.make("thread-legacy-collision");
        const collidingRef = checkpointRefForThreadTurn(threadId, 1);
        const legacyOnlyRef = checkpointRefForThreadTurn(threadId, 2);

        const firstCommit = yield* git(tmp, ["rev-parse", "HEAD"]);
        yield* writeTextFile(path.join(tmp, "README.md"), "# updated\n");
        yield* git(tmp, ["add", "."]);
        yield* git(tmp, ["commit", "-m", "second commit"]);
        const secondCommit = yield* git(tmp, ["rev-parse", "HEAD"]);

        yield* git(tmp, ["update-ref", collidingRef, secondCommit]);
        yield* git(tmp, ["update-ref", toLegacyRef(collidingRef), firstCommit]);
        yield* git(tmp, ["update-ref", toLegacyRef(legacyOnlyRef), firstCommit]);

        const hasCheckpoint = yield* checkpointStore.hasCheckpointRef({
          cwd: tmp,
          checkpointRef: collidingRef,
        });

        expect(hasCheckpoint).toBe(true);
        expect(yield* git(tmp, ["rev-parse", collidingRef])).toBe(secondCommit);
        expect(yield* git(tmp, ["rev-parse", legacyOnlyRef])).toBe(firstCommit);
        expect(yield* listLegacyRefs(tmp)).toBe("");
      }),
    );
  });
});
