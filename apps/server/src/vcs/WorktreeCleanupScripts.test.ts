// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId, type ProjectScript } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import { ServerConfig } from "../config.ts";
import { ProjectionProjectRepositoryLive } from "../persistence/Layers/ProjectionProjects.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { ProjectionProjectRepository } from "../persistence/Services/ProjectionProjects.ts";
import { makeSecretScrubber, SecretScrubber } from "../secrets/SecretScrubber.ts";
import { VerificationRunnerLive } from "../verification/VerificationRunner.ts";
import { WorktreePorts } from "../worktreePorts/WorktreePorts.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  WorktreeCleanupScripts,
  WorktreeCleanupScriptsLive,
  type WorktreeRemovalWithScript,
} from "./WorktreeCleanupScripts.ts";

const released: string[] = [];

const TestLayer = WorktreeCleanupScriptsLive.pipe(
  Layer.provide(
    Layer.mock(WorktreePorts)({
      environmentFor: () => Effect.succeed({ PORT: "20010" }),
      release: (path) => Effect.sync(() => void released.push(path)),
    }),
  ),
  Layer.provide(VerificationRunnerLive),
  Layer.provide(Layer.sync(SecretScrubber, () => makeSecretScrubber())),
  Layer.provideMerge(ProjectionProjectRepositoryLive),
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cleanup-scripts-" })),
  Layer.provideMerge(NodeServices.layer),
);

/** A Node script, so it runs the same in every shell. */
const node = (code: string) => `node -e "${code}"`;

/** A repository with one worktree. `log` is a file outside both for scripts to write to. */
const setUp = Effect.gen(function* () {
  const base = NodeFs.realpathSync.native(
    NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "cleanup-scripts-")),
  );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => NodeFs.rmSync(base, { recursive: true, force: true, maxRetries: 10 })),
  );
  const repo = NodePath.join(base, "repo");
  const worktree = NodePath.join(base, "worktrees", "feature");
  const log = NodePath.join(base, "log.txt");
  NodeFs.mkdirSync(repo);
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const git = (...args: string[]) =>
    driver.execute({ operation: "test", cwd: repo, args, timeoutMs: 10_000 });
  yield* git("init", "-b", "main");
  yield* git("config", "user.email", "test@test.com");
  yield* git("config", "user.name", "Test");
  NodeFs.writeFileSync(NodePath.join(repo, "README.md"), "hello");
  yield* git("add", ".");
  yield* git("commit", "-m", "initial");
  yield* driver.createWorktree({
    cwd: repo,
    path: worktree,
    refName: "main",
    newRefName: "feature",
  });

  const scripts = yield* WorktreeCleanupScripts;
  const remove = (
    options: Partial<WorktreeRemovalWithScript> & {
      readonly force?: boolean;
      readonly requireClean?: boolean;
    } = {},
  ) => {
    const { force = true, requireClean = false, ...rest } = options;
    return scripts.remove({
      worktreePath: worktree,
      projectRoot: repo,
      removeWorktree: ({ beforeDelete }) =>
        driver.removeWorktree({
          cwd: repo,
          path: worktree,
          force,
          ...(requireClean ? { requireCleanIncludingIgnored: true } : {}),
          ...(beforeDelete !== undefined ? { beforeDelete } : {}),
        }),
      ...rest,
    });
  };
  /** As automatic cleanup does it, for a worktree that was last used at `unusedSinceMs`. */
  const sweep = (options: Partial<WorktreeRemovalWithScript> = {}) =>
    scripts.remove({
      worktreePath: worktree,
      unusedSinceMs: 0,
      removeWorktree: ({ beforeDelete }) =>
        driver.removeWorktree({
          cwd: repo,
          path: worktree,
          force: false,
          requireCleanIncludingIgnored: true,
          ...(beforeDelete !== undefined ? { beforeDelete } : {}),
        }),
      ...options,
    });

  return {
    repo,
    worktree,
    log,
    driver,
    git,
    remove,
    sweep,
    exists: () => NodeFs.existsSync(worktree),
    runs: () =>
      NodeFs.existsSync(log) ? NodeFs.readFileSync(log, "utf8").split("\n").length - 1 : 0,
    /** Adds a line to the log on each run, then does the rest. */
    logged: (rest = "") =>
      node(`require('fs').appendFileSync('${log.replaceAll("\\", "/")}', 'ran\\n');${rest}`),
  };
});

const addProject = (id: string, workspaceRoot: string, command: string | null) =>
  Effect.flatMap(ProjectionProjectRepository, (projects) => {
    const scripts: ProjectScript[] =
      command === null
        ? []
        : [
            {
              id: "stop",
              name: "Stop database",
              command,
              icon: "play",
              runOnWorktreeCreate: false,
              runOnWorktreeDelete: true,
            },
          ];
    return projects.upsert({
      projectId: ProjectId.make(id),
      kind: "workspace",
      title: id,
      workspaceRoot,
      defaultModelSelection: null,
      scripts,
      createdAt: "2026-12-22T00:00:00.000Z",
      updatedAt: "2026-12-22T00:00:00.000Z",
      deletedAt: null,
    });
  });

const addDeletedThread = (projectId: string, worktreePath: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) =>
      sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, model_selection_json, worktree_path,
        created_at, updated_at, deleted_at
      ) VALUES (
        ${`thread-${projectId}`}, ${projectId}, 'Chat', '{}', ${worktreePath},
        '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z'
      )
    `,
  );

describe("WorktreeCleanupScripts", () => {
  it.live("runs the script in the worktree with its variables, then deletes it", () =>
    Effect.gen(function* () {
      const h = yield* setUp;
      const out = h.log.replaceAll("\\", "/");
      yield* addProject(
        "app",
        h.repo,
        node(
          `require('fs').writeFileSync('${out}', JSON.stringify([process.cwd(), process.env.PORT, process.env.THREADLINES_WORKTREE_PATH, process.env.THREADLINES_PROJECT_ROOT]))`,
        ),
      );
      released.length = 0;

      yield* h.remove();

      assert.deepEqual(JSON.parse(NodeFs.readFileSync(h.log, "utf8")), [
        h.worktree,
        "20010",
        h.worktree,
        h.repo,
      ]);
      assert.isFalse(h.exists());
      assert.deepEqual(released, [h.worktree]);
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("keeps the worktree when the script fails, and deletes it without the script", () =>
    Effect.gen(function* () {
      const h = yield* setUp;
      yield* addProject("app", h.repo, h.logged("console.log('no docker');process.exit(3)"));
      released.length = 0;

      const error = yield* Effect.flip(h.remove());

      assert.deepInclude(error, { _tag: "GitCommandError" });
      assert.deepEqual("cleanupScriptFailed" in error ? error.cleanupScriptFailed : null, {
        scriptName: "Stop database",
        exitCode: 3,
        timedOut: false,
        outputTail: "no docker",
      });
      assert.isTrue(h.exists());
      assert.deepEqual(released, []);

      yield* h.remove({ skipScript: true });
      assert.isFalse(h.exists());
      assert.equal(h.runs(), 1);
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("doesn't run the script when the worktree can't be deleted", () =>
    Effect.gen(function* () {
      const h = yield* setUp;
      yield* addProject("app", h.repo, h.logged());

      yield* h.git("worktree", "lock", h.worktree);
      yield* Effect.flip(h.remove());
      yield* h.git("worktree", "unlock", h.worktree);

      NodeFs.writeFileSync(NodePath.join(h.worktree, "draft.txt"), "unsaved");
      const dirty = yield* Effect.flip(h.remove({ force: false }));
      assert.include(dirty.message, "modified or untracked files");
      yield* Effect.flip(h.sweep());
      NodeFs.rmSync(NodePath.join(h.worktree, "draft.txt"));

      const inWorktree = (...args: string[]) => h.git("-C", h.worktree, ...args);
      const readme = NodePath.join(h.worktree, "README.md");
      NodeFs.writeFileSync(readme, "theirs");
      yield* inWorktree("stash");
      NodeFs.writeFileSync(readme, "ours");
      yield* inWorktree("commit", "-am", "ours");
      yield* inWorktree("stash", "apply").pipe(Effect.ignore);
      const conflict = yield* Effect.flip(h.remove());
      assert.include(conflict.message, "resolve unmerged conflicts first");
      yield* inWorktree("reset", "--hard");

      yield* inWorktree("-c", "protocol.file.allow=always", "submodule", "add", h.repo, "lib");
      yield* inWorktree("commit", "-m", "submodule");
      NodeFs.writeFileSync(NodePath.join(h.worktree, "lib", "README.md"), "changed");
      const submodule = yield* Effect.flip(h.remove());
      assert.include(submodule.message, "submodule");

      assert.equal(h.runs(), 0);
      assert.isTrue(h.exists());
      yield* h.git("-C", NodePath.join(h.worktree, "lib"), "checkout", ".");
      // Without force, Git keeps a worktree with a submodule even when it is clean.
      const unforced = yield* Effect.flip(h.remove({ force: false }));
      assert.include(unforced.message, "containing submodules");
      assert.equal(h.runs(), 0);
      yield* h.remove();
      assert.equal(h.runs(), 1);
      assert.isFalse(h.exists());
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("lets other worktrees of the repository change while the script runs", () =>
    Effect.gen(function* () {
      const h = yield* setUp;
      const go = NodePath.join(h.repo, "..", "go.txt").replaceAll("\\", "/");
      yield* addProject(
        "app",
        h.repo,
        h.logged(
          `const w=setInterval(()=>{if(require('fs').existsSync('${go}'))clearInterval(w)},20)`,
        ),
      );
      const other = NodePath.join(h.repo, "..", "worktrees", "other");

      yield* Effect.all(
        [
          h.remove(),
          Effect.gen(function* () {
            yield* Effect.sync(h.runs).pipe(
              Effect.flatMap((runs) => (runs > 0 ? Effect.void : Effect.fail("not yet"))),
              Effect.retry(Schedule.spaced("20 millis")),
            );
            yield* h.driver.createWorktree({
              cwd: h.repo,
              path: other,
              refName: "main",
              newRefName: "other",
            });
            NodeFs.writeFileSync(go, "");
          }),
        ],
        { concurrency: "unbounded" },
      );

      assert.isTrue(NodeFs.existsSync(other));
      assert.isFalse(h.exists());
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("runs the script once when the worktree is deleted twice at the same time", () =>
    Effect.gen(function* () {
      const h = yield* setUp;
      yield* addProject("app", h.repo, h.logged());

      yield* Effect.all([Effect.exit(h.remove()), Effect.exit(h.remove())], {
        concurrency: "unbounded",
      });

      assert.equal(h.runs(), 1);
      assert.isFalse(h.exists());
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("runs the script of the project whose thread used the worktree", () =>
    Effect.gen(function* () {
      const h = yield* setUp;
      yield* addProject("app", h.repo, node("process.exit(9)"));
      yield* addProject("docs", NodePath.join(h.repo, "docs"), h.logged());
      yield* addDeletedThread("docs", h.worktree);

      yield* h.remove();

      assert.equal(h.runs(), 1);
      assert.isFalse(h.exists());
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("automatic cleanup leaves a worktree alone when several projects could own it", () =>
    Effect.gen(function* () {
      const h = yield* setUp;
      yield* addProject("app", h.repo, h.logged());
      // The same command, but it would get the other project's variables.
      for (const command of [null, h.logged()]) {
        yield* addProject("docs", NodePath.join(h.repo, "docs"), command);
        assert.include((yield* Effect.flip(h.sweep())).message, "Several projects");
      }
      assert.equal(h.runs(), 0);
      assert.isTrue(h.exists());

      yield* addDeletedThread("app", h.worktree);
      yield* h.sweep();
      assert.equal(h.runs(), 1);
      assert.isFalse(h.exists());
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("automatic cleanup doesn't repeat a failed script until something changed", () =>
    Effect.gen(function* () {
      const h = yield* setUp;
      yield* addProject("app", h.repo, h.logged("process.exit(1)"));

      yield* Effect.flip(h.sweep());
      assert.include((yield* Effect.flip(h.sweep())).message, "failed with exit code 1");
      assert.equal(h.runs(), 1);

      yield* Effect.flip(h.sweep({ retryFailedScript: true }));
      assert.equal(h.runs(), 2);
      yield* Effect.flip(h.sweep({ unusedSinceMs: Date.now() + 60_000 }));
      assert.equal(h.runs(), 3);

      yield* addProject("app", h.repo, h.logged());
      yield* h.sweep();
      assert.equal(h.runs(), 4);
      assert.isFalse(h.exists());
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("automatic cleanup keeps files the script left, and doesn't run it again", () =>
    Effect.gen(function* () {
      const h = yield* setUp;
      yield* addProject("app", h.repo, h.logged("require('fs').writeFileSync('stopped.log', '')"));

      assert.include(
        (yield* Effect.flip(h.sweep())).message,
        'The cleanup script "Stop database" ran, but the worktree wasn\'t deleted',
      );
      yield* Effect.flip(h.sweep());
      assert.equal(h.runs(), 1);

      NodeFs.rmSync(NodePath.join(h.worktree, "stopped.log"));
      yield* h.sweep();
      assert.equal(h.runs(), 1);
      assert.isFalse(h.exists());
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );
});
