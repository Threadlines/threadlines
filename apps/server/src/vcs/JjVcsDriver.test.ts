// @effect-diagnostics nodeBuiltinImport:off
import { execFileSync } from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CheckpointRef } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";
import { afterEach, describe, expect, it } from "vitest";

import * as ProcessRunner from "../processRunner.ts";
import * as JjVcsDriver from "./JjVcsDriver.ts";
import { JJ_FIELD_SEP, JJ_RECORD_SEP } from "./jjParsers.ts";
import * as VcsProcess from "./VcsProcess.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createPureJjFixture(objectFormat = "sha1"): {
  root: string;
  jjRepoDir: string;
  backingGitDir: string;
  parentCommitSha: string;
} {
  const root = makeTempDir("jj-driver-pure-");
  const jjRepoDir = NodePath.join(root, ".jj", "repo");
  const storeDir = NodePath.join(jjRepoDir, "store");
  const backingGitDir = NodePath.join(storeDir, "git");
  NodeFS.mkdirSync(NodePath.join(root, ".jj", "working_copy"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(jjRepoDir, "op_heads", "heads"), { recursive: true });
  NodeFS.mkdirSync(backingGitDir, { recursive: true });
  execFileSync("git", ["init", "--bare", "--quiet", `--object-format=${objectFormat}`], {
    cwd: backingGitDir,
  });
  NodeFS.writeFileSync(NodePath.join(storeDir, "git_target"), "git", "utf8");

  // Seed an initial parent commit in the backing git store.
  NodeFS.writeFileSync(NodePath.join(root, "app.ts"), "line 1\nline 2\nline 3\n", "utf8");
  const tmpIndex = NodePath.join(root, ".tmp-seed-index");
  const env = {
    ...process.env,
    GIT_DIR: backingGitDir,
    GIT_WORK_TREE: root,
    GIT_INDEX_FILE: tmpIndex,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  execFileSync("git", ["-c", "core.autocrlf=false", "add", "--all", "--", "app.ts"], {
    cwd: root,
    env,
  });
  const treeSha = execFileSync("git", ["write-tree"], { cwd: root, env, encoding: "utf8" }).trim();
  const parentCommitSha = execFileSync("git", ["commit-tree", treeSha, "-m", "Initial"], {
    cwd: root,
    env,
    encoding: "utf8",
  }).trim();
  NodeFS.rmSync(tmpIndex, { force: true });

  return { root, jjRepoDir, backingGitDir, parentCommitSha };
}

function createSecondaryWorkspace(mainJjRepoDir: string): string {
  const wsRoot = makeTempDir("jj-driver-secondary-");
  NodeFS.mkdirSync(NodePath.join(wsRoot, ".jj", "working_copy"), { recursive: true });
  const rel = NodePath.relative(NodePath.join(wsRoot, ".jj"), mainJjRepoDir);
  NodeFS.writeFileSync(NodePath.join(wsRoot, ".jj", "repo"), rel, "utf8");
  return wsRoot;
}

function makeCommitRecord(opts: {
  commitId: string;
  changeId?: string;
  parents: string[];
  parentConflicts?: boolean[];
  hasConflict?: boolean;
  isEmpty?: boolean;
  description?: string;
}): string {
  return (
    [
      opts.commitId,
      opts.changeId ?? "k".repeat(32),
      opts.parents.join(" "),
      (opts.parentConflicts ?? opts.parents.map(() => false)).map((c) => (c ? "1" : "0")).join(" "),
      "",
      "",
      "",
      "",
      "Test",
      "2026-09-01 10:00:00.000 +00:00",
      opts.isEmpty ? "1" : "0",
      opts.hasConflict ? "1" : "0",
      "0",
      "1",
      opts.description ?? "",
    ].join(JJ_FIELD_SEP) + JJ_RECORD_SEP
  );
}

function makeHybridVcsProcessLayer(
  jjHandler: (input: VcsProcess.VcsProcessInput) => VcsProcess.VcsProcessOutput,
) {
  return Layer.effect(
    VcsProcess.VcsProcess,
    Effect.gen(function* () {
      const real = yield* VcsProcess.VcsProcess;
      return VcsProcess.VcsProcess.of({
        run: (input) =>
          input.command === "jj" ? Effect.sync(() => jjHandler(input)) : real.run(input),
      });
    }),
  ).pipe(
    Layer.provide(VcsProcess.layer),
    Layer.provide(ProcessRunner.layer),
    Layer.provide(NodeServices.layer),
  );
}

const okOut = (stdout: string): VcsProcess.VcsProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

afterEach(() => {
  while (tempDirs.length > 0) {
    NodeFS.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("JjVcsDriver", () => {
  it("implements VcsDriverShape (detect, listWorkspaceFiles, listRemotes, filterIgnoredPaths)", async () => {
    const { root, jjRepoDir } = createPureJjFixture();
    NodeFS.writeFileSync(NodePath.join(root, ".gitignore"), "*.log\n", "utf8");

    const hybridLayer = makeHybridVcsProcessLayer((input) => {
      const sub = input.args.filter((a) => !a.startsWith("--color") && !a.startsWith("--no-pager"));
      if (sub[0] === "workspace" && sub[1] === "root") {
        return okOut(`${root}\n`);
      }
      if (sub[0] === "file" && sub[1] === "list") {
        return okOut("app.ts\n.jj/repo/store/git\nsrc/index.ts\n");
      }
      if (sub[0] === "git" && sub[1] === "remote" && sub[2] === "list") {
        return okOut("origin https://github.com/acme/repo.git\n");
      }
      return okOut("");
    });

    const driver = await Effect.runPromise(
      JjVcsDriver.makeVcsDriverShape().pipe(
        Effect.provide(Layer.mergeAll(hybridLayer, NodeServices.layer)),
      ),
    );

    const detected = await Effect.runPromise(driver.detectRepository(root));
    expect(detected?.kind).toBe("jj");
    expect(detected?.rootPath).toBe(root);
    expect(detected?.metadataPath).toBe(NodeFS.realpathSync.native(jjRepoDir));

    const files = await Effect.runPromise(driver.listWorkspaceFiles(root));
    expect(files.paths).toEqual(["app.ts", "src/index.ts"]);

    const remotes = await Effect.runPromise(driver.listRemotes(root));
    expect(remotes.remotes).toHaveLength(1);
    expect(remotes.remotes[0]?.name).toBe("origin");
    expect(remotes.remotes[0]?.isPrimary).toBe(true);

    const kept = await Effect.runPromise(
      driver.filterIgnoredPaths(root, ["app.ts", "debug.log", ".jj/working_copy/checkout"]),
    );
    expect(kept).toEqual(["app.ts"]);
  });

  it("captures, diffs, isolates workspace ownership, and restores clean and conflicted checkpoints", async () => {
    const { root, jjRepoDir, backingGitDir, parentCommitSha } = createPureJjFixture();
    const secondaryRoot = createSecondaryWorkspace(jjRepoDir);
    const jjCalls: string[][] = [];

    let wcConflict = false;
    let wcParents: string[] = [parentCommitSha];
    let wcParentConflicts: boolean[] = [false];
    const wcCommitId = "c".repeat(40);

    const hybridLayer = makeHybridVcsProcessLayer((input) => {
      const sub = input.args.filter((a) => !a.startsWith("--color") && !a.startsWith("--no-pager"));
      jjCalls.push(sub);
      if (sub[0] === "workspace" && sub[1] === "list") {
        const isSecondary =
          NodeFS.realpathSync.native(input.cwd) === NodeFS.realpathSync.native(secondaryRoot);
        const rows = [
          ["default", root, isSecondary ? "0" : "1", wcCommitId, "main"].join(JJ_FIELD_SEP),
          ["ws-2", secondaryRoot, isSecondary ? "1" : "0", wcCommitId, "feat"].join(JJ_FIELD_SEP),
        ].join(JJ_RECORD_SEP);
        return okOut(`${rows}${JJ_RECORD_SEP}`);
      }
      if (sub[0] === "file" && sub[1] === "list") {
        return okOut("app.ts\ntracked-ignored.txt\n");
      }
      if (sub[0] === "log") {
        return okOut(
          makeCommitRecord({
            commitId: wcCommitId,
            parents: wcParents,
            parentConflicts: wcParentConflicts,
            hasConflict: wcConflict,
          }),
        );
      }
      return okOut("");
    });

    const driver = await Effect.runPromise(
      JjVcsDriver.makeVcsDriverShape().pipe(
        Effect.provide(Layer.mergeAll(hybridLayer, NodeServices.layer)),
      ),
    );
    const cp = driver.checkpoints!;

    const ref0 = CheckpointRef.make("refs/threadlines/checkpoints/t1/turn/0");
    const ref1 = CheckpointRef.make("refs/threadlines/checkpoints/t1/turn/1");

    // Turn 0 baseline capture
    await Effect.runPromise(cp.captureCheckpoint({ cwd: root, checkpointRef: ref0 }));
    expect(await Effect.runPromise(cp.hasCheckpointRef({ cwd: root, checkpointRef: ref0 }))).toBe(
      true,
    );

    // Edit file, add untracked file, add leading-space file, AND verify previously-tracked gitignored file is captured.
    NodeFS.writeFileSync(NodePath.join(root, ".gitignore"), "tracked-ignored.txt\n", "utf8");
    NodeFS.writeFileSync(NodePath.join(root, "tracked-ignored.txt"), "kept-secret\n", "utf8");
    NodeFS.writeFileSync(NodePath.join(root, "app.ts"), "line 1\nline 2 edited\nline 3\n", "utf8");
    NodeFS.writeFileSync(NodePath.join(root, "added.ts"), "export const x = 1;\n", "utf8");
    await Effect.runPromise(cp.captureCheckpoint({ cwd: root, checkpointRef: ref1 }));

    // As of a moment before all of that, it is the first snapshot again.
    const asOf = await Effect.runPromise(
      Effect.gen(function* () {
        const earlierCommit = yield* cp.resolveCheckpointCommit({ cwd: root, checkpointRef: ref0 });
        return yield* cp.stageCheckpoint!({
          cwd: root,
          checkpointRef: ref1,
          asOf: { sinceMs: 0, timeMs: 0, earlierCommit: earlierCommit! },
        });
      }),
    );
    expect(
      execFileSync("git", ["--git-dir", backingGitDir, "diff-tree", "-r", ref0, asOf.commitOid], {
        encoding: "utf8",
      }),
    ).toBe("");

    // Add a leading-space file " app.ts" after ref0 capture; restoring ref0 must remove " app.ts" WITHOUT deleting "app.ts".
    NodeFS.writeFileSync(NodePath.join(root, " app.ts"), "leading space file\n", "utf8");

    // Checkout ownership isolates primary workspace from secondary workspace sharing the same backing Git dir.
    expect(
      await Effect.runPromise(cp.checkpointCheckouts({ cwd: root, checkpointRefs: [ref0, ref1] })),
    ).toEqual(["here", "here"]);
    expect(
      await Effect.runPromise(
        cp.checkpointCheckouts({ cwd: secondaryRoot, checkpointRefs: [ref0, ref1] }),
      ),
    ).toEqual(["elsewhere", "elsewhere"]);

    // Diff checkpoints & diff against single non-conflicted parent baseline.
    const patch = await Effect.runPromise(
      cp.diffCheckpoints({
        cwd: root,
        fromCheckpointRef: ref0,
        toCheckpointRef: ref1,
        ignoreWhitespace: false,
      }),
    );
    expect(patch).toContain("line 2 edited");
    expect(patch).toContain("added.ts");

    const headStats = await Effect.runPromise(
      cp.diffCheckpointAgainstHead({ cwd: root, checkpointRef: ref1 }),
    );
    expect(
      headStats?.some((s) => s.path === "app.ts" && s.additions === 1 && s.deletions === 1),
    ).toBe(true);

    // listHeadMovementPaths always returns [] on jj
    expect(
      await Effect.runPromise(
        cp.listHeadMovementPaths({ cwd: root, fromCheckpointRef: ref0, toCheckpointRef: ref1 }),
      ),
    ).toEqual([]);

    // readRevisionFile handles HEAD -> @-
    const headFile = await Effect.runPromise(
      cp.readRevisionFile({ cwd: root, revision: "HEAD", path: "app.ts", maxBytes: 10_000 }),
    );
    expect(headFile.kind).toBe("file");
    if (headFile.kind === "file") {
      expect(Buffer.from(headFile.base64, "base64").toString("utf8")).toBe(
        "line 1\nline 2\nline 3\n",
      );
    }

    // Restore turn 0: restores app.ts, deletes added.ts and " app.ts", preserves .jj/
    expect(await Effect.runPromise(cp.restoreCheckpoint({ cwd: root, checkpointRef: ref0 }))).toBe(
      true,
    );
    expect(NodeFS.readFileSync(NodePath.join(root, "app.ts"), "utf8")).toBe(
      "line 1\nline 2\nline 3\n",
    );
    expect(NodeFS.existsSync(NodePath.join(root, "added.ts"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(root, " app.ts"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(root, ".jj", "repo", "store", "git_target"))).toBe(true);

    // A rename shows as one between two snapshots.
    const ref2 = CheckpointRef.make("refs/threadlines/checkpoints/t1/turn/9");
    const commitOf = async (checkpointRef: CheckpointRef) =>
      (await Effect.runPromise(cp.resolveCheckpointCommit({ cwd: root, checkpointRef })))!;
    NodeFS.renameSync(NodePath.join(root, "app.ts"), NodePath.join(root, "moved.ts"));
    await Effect.runPromise(cp.captureCheckpoint({ cwd: root, checkpointRef: ref2 }));
    expect(
      await Effect.runPromise(
        cp.listCheckpointRenames({
          cwd: root,
          fromCommit: await commitOf(ref0),
          toCommit: await commitOf(ref2),
        }),
      ),
    ).toEqual([{ path: "moved.ts", previousPath: "app.ts" }]);
    NodeFS.renameSync(NodePath.join(root, "moved.ts"), NodePath.join(root, "app.ts"));

    // An edit to a deleted file can be checked against the snapshot that still has it.
    NodeFS.rmSync(NodePath.join(root, "app.ts"));
    const undoEdit = {
      cwd: root,
      path: "app.ts",
      steps: [{ fromCommit: await commitOf(ref1), toCommit: await commitOf(ref0) }],
      dryRun: true,
    };
    expect(await Effect.runPromise(cp.restoreCheckpointFileEdits(undoEdit))).toBe(false);
    expect(
      await Effect.runPromise(
        cp.restoreCheckpointFileEdits({ ...undoEdit, startFrom: await commitOf(ref1) }),
      ),
    ).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(root, "app.ts"))).toBe(false);
    NodeFS.writeFileSync(NodePath.join(root, "app.ts"), "line 1\nline 2\nline 3\n", "utf8");

    // To macOS and Windows, a name that only changed case still leads to the restored file.
    NodeFS.renameSync(NodePath.join(root, "app.ts"), NodePath.join(root, "App.ts"));
    await Effect.runPromise(
      cp.restoreCheckpointPaths({
        cwd: root,
        checkpointCommit: await commitOf(ref0),
        restorePaths: ["app.ts"],
        deletePaths: ["App.ts"],
      }),
    );
    expect(NodeFS.readdirSync(root).filter((name) => /^app\.ts$/iu.test(name))).toEqual(["app.ts"]);

    // Previously-tracked gitignored file was captured in ref1.
    const ignoredTrackedInRef1 = await Effect.runPromise(
      cp.readRevisionFile({
        cwd: root,
        revision: ref1,
        path: "tracked-ignored.txt",
        maxBytes: 10_000,
      }),
    );
    expect(ignoredTrackedInRef1.kind).toBe("file");

    // Multi-parent merge working copy and conflicted single parent yield null head baseline.
    wcParents = [parentCommitSha, "d".repeat(40)];
    const refMerge = CheckpointRef.make("refs/threadlines/checkpoints/t1/turn/2");
    await Effect.runPromise(cp.captureCheckpoint({ cwd: root, checkpointRef: refMerge }));
    expect(
      await Effect.runPromise(cp.diffCheckpointAgainstHead({ cwd: root, checkpointRef: refMerge })),
    ).toBeNull();

    wcParents = [parentCommitSha];
    wcParentConflicts = [true];
    const refConflictedParent = CheckpointRef.make("refs/threadlines/checkpoints/t1/turn/3");
    await Effect.runPromise(
      cp.captureCheckpoint({ cwd: root, checkpointRef: refConflictedParent }),
    );
    expect(
      await Effect.runPromise(
        cp.diffCheckpointAgainstHead({ cwd: root, checkpointRef: refConflictedParent }),
      ),
    ).toBeNull();

    // Conflicted working copy checkpoint restores via `jj restore --from <jjCommitId> --to @`
    wcParentConflicts = [false];
    wcConflict = true;
    const refConflictedWc = CheckpointRef.make("refs/threadlines/checkpoints/t1/turn/4");
    await Effect.runPromise(cp.captureCheckpoint({ cwd: root, checkpointRef: refConflictedWc }));
    jjCalls.length = 0;
    await Effect.runPromise(cp.restoreCheckpoint({ cwd: root, checkpointRef: refConflictedWc }));
    expect(
      jjCalls.some(
        (args) =>
          args[0] === "restore" &&
          args.includes("--from") &&
          args.includes(wcCommitId) &&
          args.includes("--to") &&
          args.includes("@"),
      ),
    ).toBe(true);

    // That commit holds later changes too, so one cannot be taken without them.
    const conflictedAsOf = await Effect.runPromiseExit(
      cp.stageCheckpoint!({
        cwd: root,
        checkpointRef: refConflictedWc,
        asOf: {
          sinceMs: 0,
          timeMs: 0,
          earlierCommit: (await Effect.runPromise(
            cp.resolveCheckpointCommit({ cwd: root, checkpointRef: ref0 }),
          ))!,
        },
      }),
    );
    expect(Exit.isFailure(conflictedAsOf)).toBe(true);

    // Selective path restore on conflicted checkpoint ALSO preserves conflict sides via `jj restore --from`
    const conflictedOid = (await Effect.runPromise(
      cp.resolveCheckpointCommit({ cwd: root, checkpointRef: refConflictedWc }),
    ))!;
    jjCalls.length = 0;
    await Effect.runPromise(
      cp.restoreCheckpointPaths({
        cwd: root,
        checkpointCommit: conflictedOid,
        restorePaths: ["app.ts"],
        deletePaths: [],
      }),
    );
    expect(
      jjCalls.some(
        (args) =>
          args[0] === "restore" &&
          args.includes("--from") &&
          args.includes(wcCommitId) &&
          args.includes("--to") &&
          args.includes("@") &&
          args.includes('root-file:"app.ts"'),
      ),
    ).toBe(true);

    // Delete refs cleans up cleanly.
    await Effect.runPromise(cp.deleteCheckpointRefs({ cwd: root, checkpointRefs: [ref0, ref1] }));
    expect(await Effect.runPromise(cp.hasCheckpointRef({ cwd: root, checkpointRef: ref0 }))).toBe(
      false,
    );
  });

  const openCheckpoints = async (objectFormat?: string) => {
    const fixture = createPureJjFixture(objectFormat);
    const { root } = fixture;
    const commitId = "c".repeat(fixture.parentCommitSha.length);
    const layer = makeHybridVcsProcessLayer(({ args }) => {
      const [command, subcommand] = args.filter((arg) => !arg.startsWith("--"));
      if (command === "workspace" && subcommand === "list") {
        return okOut(["default", root, "1", commitId, "main"].join(JJ_FIELD_SEP) + JJ_RECORD_SEP);
      }
      if (command === "file" && subcommand === "list") return okOut("app.ts\n");
      if (command === "log") {
        return okOut(makeCommitRecord({ commitId, parents: [fixture.parentCommitSha] }));
      }
      return okOut("");
    });
    const driver = await Effect.runPromise(
      JjVcsDriver.makeVcsDriverShape().pipe(
        Effect.provide(Layer.mergeAll(layer, NodeServices.layer)),
      ),
    );
    const cp = driver.checkpoints!;
    const write = (name: string, text: string) =>
      NodeFS.writeFileSync(NodePath.join(root, name), text, "utf8");
    const snapshot = async (count: number) => {
      const checkpointRef = CheckpointRef.make(`refs/threadlines/checkpoints/t1/turn/${count}`);
      await Effect.runPromise(cp.captureCheckpoint({ cwd: root, checkpointRef }));
      return (await Effect.runPromise(cp.resolveCheckpointCommit({ cwd: root, checkpointRef })))!;
    };
    return { ...fixture, cp, write, snapshot };
  };

  const windowsLines = (...lines: string[]) => lines.map((line) => `${line}\r\n`).join("");
  it.each([
    {
      endings: "Windows",
      before: windowsLines("one", "two", "three"),
      turn: windowsLines("one by the agent", "two", "three"),
      since: windowsLines("one by the agent", "two", "three by the user"),
      undone: windowsLines("one", "two", "three by the user"),
    },
    {
      endings: "mixed",
      before: "one\ntwo\nthree\r\n",
      turn: "one by the agent\ntwo\nthree\r\n",
      since: "one by the agent\ntwo\nthree by the user\r\n",
      undone: "one\ntwo\nthree by the user\r\n",
    },
    {
      endings: "converted",
      gitattributes: "* text=auto\n",
      before: windowsLines("one", "two", "three"),
      turn: windowsLines("one by the agent", "two", "three"),
      since: windowsLines("one by the agent", "two", "three by the user"),
      undone: windowsLines("one", "two", "three by the user"),
    },
    {
      endings: "converted and mixed",
      gitattributes: "* text=auto\n",
      before: windowsLines("one", "two", "three"),
      turn: windowsLines("one by the agent", "two", "three"),
      since: "one by the agent\r\ntwo\r\nthree by the user\n",
      undone: "one\r\ntwo\r\nthree by the user\n",
    },
    {
      // The two lines differ in nothing but their endings.
      endings: "Unix, next to the user's own Windows",
      gitattributes: "* text=auto\n",
      before: "one\ntwo\n",
      turn: "one\nthree\ntwo\n",
      since: "one\nthree\r\nby the user\nthree\ntwo\n",
      undone: "one\nthree\r\nby the user\ntwo\n",
    },
  ])("undoes a turn's edit in a file with $endings line endings", async (file) => {
    const { cp, root, write, snapshot } = await openCheckpoints();

    if (file.gitattributes !== undefined) write(".gitattributes", file.gitattributes);
    write("app.ts", file.before);
    const toCommit = await snapshot(0);
    write("app.ts", file.turn);
    const fromCommit = await snapshot(1);

    write("app.ts", file.since);
    expect(
      await Effect.runPromise(
        cp.restoreCheckpointFileEdits({
          cwd: root,
          path: "app.ts",
          steps: [{ fromCommit, toCommit }],
        }),
      ),
    ).toBe(true);
    expect(NodeFS.readFileSync(NodePath.join(root, "app.ts"), "utf8")).toBe(file.undone);
  });

  it.each(["sha1", "sha256"])(
    "puts files back byte for byte whatever .gitattributes says (%s)",
    async (objectFormat) => {
      const { backingGitDir, cp, root, write, snapshot } = await openCheckpoints(objectFormat);
      const read = (name: string) => NodeFS.readFileSync(NodePath.join(root, name), "utf8");
      const files = {
        "windows.ts": windowsLines("one", "two"),
        "mixed.ts": "one\ntwo\r\n",
        "unix.bat": "one\ntwo\n",
      };
      write(".gitattributes", "* text=auto\n*.bat text eol=crlf\n");
      for (const [name, text] of Object.entries(files)) write(name, text);
      const before = await snapshot(0);

      // Undo deletes a file the turn created only while its content is the snapshot's.
      write("created.ts", windowsLines("by the agent"));
      const deleted = ["windows.ts", "unix.bat"] as const;
      for (const name of deleted) NodeFS.rmSync(NodePath.join(root, name));
      const after = await snapshot(1);
      const [created] = await Effect.runPromise(
        cp.hashWorktreePaths({ cwd: root, paths: ["created.ts"] }),
      );
      expect(created?.oid).toBe(
        execFileSync("git", ["rev-parse", `${after}:created.ts`], {
          cwd: backingGitDir,
          encoding: "utf8",
        }).trim(),
      );

      await Effect.runPromise(
        cp.restoreCheckpointPaths({
          cwd: root,
          checkpointCommit: before,
          restorePaths: deleted,
          deletePaths: ["created.ts"],
        }),
      );
      expect(deleted.map(read)).toEqual(deleted.map((name) => files[name]));

      for (const name of Object.keys(files)) write(name, "by the agent\n");
      await Effect.runPromise(
        cp.restoreCheckpoint({
          cwd: root,
          checkpointRef: CheckpointRef.make("refs/threadlines/checkpoints/t1/turn/0"),
        }),
      );
      expect(Object.keys(files).map(read)).toEqual(Object.values(files));
    },
  );

  it.each([
    ["from before they held exact bytes", "Threadlines checkpoint: "],
    ["of a Git checkout", "threadlines checkpoint ref="],
  ])("restores a snapshot %s the way Git took it", async (_, subject) => {
    const { backingGitDir, cp, root, write } = await openCheckpoints();
    write(".gitattributes", "*.bat text eol=crlf\n");
    write("run.bat", windowsLines("one", "two"));
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_DIR: backingGitDir,
          GIT_WORK_TREE: root,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }).trim();
    git("add", ".gitattributes", "run.bat");
    const checkpointRef = CheckpointRef.make("refs/threadlines/checkpoints/t1/turn/0");
    const message = `${subject}${checkpointRef}\n\nthreadlines-checkout: here`;
    const checkpointCommit = git("commit-tree", git("write-tree"), "-m", message);
    git("update-ref", checkpointRef, checkpointCommit);
    expect(git("cat-file", "blob", `${checkpointCommit}:run.bat`)).toBe("one\ntwo");

    // A turn that began with it ends the same way, so only its own file differs.
    write("created.bat", windowsLines("by the agent"));
    const { commitOid } = await Effect.runPromise(
      cp.stageCheckpoint!({
        cwd: root,
        checkpointRef: CheckpointRef.make("refs/threadlines/checkpoints/t1/turn/1"),
        asOf: { sinceMs: 0, timeMs: Infinity, earlierCommit: checkpointCommit },
      }),
    );
    expect(git("diff-tree", "-r", "--name-only", checkpointCommit, commitOid)).toBe(
      "app.ts\ncreated.bat",
    );

    const restorePaths = (from: string) =>
      cp.restoreCheckpointPaths({
        cwd: root,
        checkpointCommit: from,
        restorePaths: ["run.bat"],
        deletePaths: [],
      });
    const restores = [
      cp.restoreCheckpoint({ cwd: root, checkpointRef }),
      restorePaths(checkpointCommit),
      restorePaths(commitOid),
    ];
    for (const restore of restores) {
      write("run.bat", "by the agent\r\n");
      await Effect.runPromise<unknown, unknown>(restore);
      expect(NodeFS.readFileSync(NodePath.join(root, "run.bat"), "utf8")).toBe(
        windowsLines("one", "two"),
      );
    }
  });

  it("keeps what a clean filter would take out in the snapshots", async () => {
    const { backingGitDir, cp, root, write, snapshot } = await openCheckpoints();
    execFileSync("git", ["config", "filter.private.clean", "sed '/^private/d'"], {
      cwd: backingGitDir,
    });
    write(".gitattributes", "app.ts filter=private\n");
    write("app.ts", "one\n");
    const inSnapshot = async (count: number) =>
      execFileSync("git", ["rev-parse", `${await snapshot(count)}:app.ts`], {
        cwd: backingGitDir,
        encoding: "utf8",
      }).trim();
    const oid = await inSnapshot(0);
    write("app.ts", "one\nprivate note by the user\n");

    // Taken for unchanged, the file would be written over and the note lost.
    const [now] = await Effect.runPromise(cp.hashWorktreePaths({ cwd: root, paths: ["app.ts"] }));
    expect(now?.oid).not.toBe(oid);
    expect(await inSnapshot(1)).toBe(now?.oid);
  });
});
