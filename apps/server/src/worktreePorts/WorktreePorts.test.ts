// @effect-diagnostics nodeBuiltinImport:off
import { execFileSync } from "node:child_process";
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { ProjectId, type WorktreeVariable } from "@threadlines/contracts";
import { NetService } from "@threadlines/shared/Net";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { ProjectionProjectRepositoryLive } from "../persistence/Layers/ProjectionProjects.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { ProjectionProjectRepository } from "../persistence/Services/ProjectionProjects.ts";
import { findLinkedWorktree } from "./linkedWorktree.ts";
import { WorktreePorts, WorktreePortsLive } from "./WorktreePorts.ts";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd,
    stdio: "pipe",
  });

/** A repository with two worktrees next to it. */
const repository = Effect.gen(function* () {
  const base = NodeFs.realpathSync.native(
    NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "worktree-ports-")),
  );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => NodeFs.rmSync(base, { recursive: true, force: true, maxRetries: 10 })),
  );
  const main = NodePath.join(base, "main");
  NodeFs.mkdirSync(NodePath.join(main, "src"), { recursive: true });
  NodeFs.writeFileSync(NodePath.join(main, "src", "index.ts"), "");
  git(main, "init", "-b", "main");
  git(main, "add", ".");
  git(main, "commit", "-m", "initial");
  const first = NodePath.join(base, "first");
  const second = NodePath.join(base, "second");
  git(main, "worktree", "add", "-b", "first", first);
  git(main, "worktree", "add", "-b", "second", second);
  return { base, main, first, second };
});

const portsLayer = (usedPorts: ReadonlyArray<number> = [], usedOn = "127.0.0.1") =>
  WorktreePortsLive.pipe(
    Layer.provide(
      Layer.mock(NetService)({
        hasActiveListener: (port, host) =>
          Effect.succeed(host === usedOn && usedPorts.includes(port)),
        canListenOnHost: () => Effect.succeed(true),
      }),
    ),
    Layer.provideMerge(ProjectionProjectRepositoryLive),
    Layer.provideMerge(SqlitePersistenceMemory),
  );

const addProject = (
  id: string,
  workspaceRoot: string,
  worktreeVariables: ReadonlyArray<WorktreeVariable>,
) =>
  Effect.flatMap(ProjectionProjectRepository, (projects) =>
    projects.upsert({
      projectId: ProjectId.make(id),
      kind: "workspace",
      title: id,
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      worktreeVariables,
      createdAt: "2026-12-22T00:00:00.000Z",
      updatedAt: "2026-12-22T00:00:00.000Z",
      deletedAt: null,
    }),
  );

describe("findLinkedWorktree", () => {
  it.live("finds the worktree a folder is in, and none in the main checkout", () =>
    Effect.gen(function* () {
      const { base, main, first } = yield* repository;
      const find = (cwd: string) => Effect.promise(() => findLinkedWorktree(cwd));

      assert.deepEqual(yield* find(first), { root: first, mainCheckout: main });
      assert.deepEqual(yield* find(NodePath.join(first, "src")), {
        root: first,
        mainCheckout: main,
      });
      assert.isNull(yield* find(main));
      assert.isNull(yield* find(NodePath.join(main, "src")));
      assert.isNull(yield* find(base));
      assert.isNull(yield* find(NodePath.join(base, "missing")));
    }).pipe(Effect.scoped),
  );

  it.live("sees a submodule as part of the checkout around it", () =>
    Effect.gen(function* () {
      const { main, first } = yield* repository;
      for (const checkout of [main, first]) {
        // Named so that its Git folder looks the most like a worktree's.
        git(
          checkout,
          "-c",
          "protocol.file.allow=always",
          "submodule",
          "add",
          main,
          "worktrees/lib",
        );
      }
      const find = (checkout: string) =>
        Effect.promise(() => findLinkedWorktree(NodePath.join(checkout, "worktrees", "lib")));

      assert.isNull(yield* find(main));
      assert.deepEqual(yield* find(first), { root: first, mainCheckout: main });
    }).pipe(Effect.scoped),
  );

  it.live("knows an extra Jujutsu workspace by its pointer to the main one", () =>
    Effect.gen(function* () {
      const { base } = yield* repository;
      const main = NodePath.join(base, "jj-main");
      const extra = NodePath.join(base, "jj-extra");
      NodeFs.mkdirSync(NodePath.join(main, ".jj", "repo"), { recursive: true });
      NodeFs.mkdirSync(NodePath.join(extra, ".jj"), { recursive: true });
      NodeFs.writeFileSync(NodePath.join(extra, ".jj", "repo"), "../../jj-main/.jj/repo");

      assert.isNull(yield* Effect.promise(() => findLinkedWorktree(main)));
      assert.deepEqual(yield* Effect.promise(() => findLinkedWorktree(extra)), {
        root: extra,
        mainCheckout: main,
      });
    }).pipe(Effect.scoped),
  );
});

describe("WorktreePorts", () => {
  it.live("gives each worktree ports of its own, and keeps them until it is deleted", () =>
    Effect.gen(function* () {
      const { main, first, second } = yield* repository;
      const ports = yield* WorktreePorts;

      const [firstPort, secondPort] = yield* Effect.all(
        [ports.firstPort(first), ports.firstPort(second)],
        { concurrency: "unbounded" },
      );
      assert.isNotNull(firstPort);
      assert.isNotNull(secondPort);
      assert.isAtLeast(Math.abs(firstPort! - secondPort!), 10);
      assert.equal(yield* ports.firstPort(NodePath.join(first, "src")), firstPort);
      assert.isNull(yield* ports.firstPort(main));
      assert.deepEqual(yield* ports.environmentFor({ cwd: main }), {});

      git(main, "worktree", "remove", first);
      yield* ports.release(first);
      const sql = yield* SqlClient.SqlClient;
      assert.deepEqual(yield* sql`SELECT worktree_path AS "path" FROM worktree_port_blocks`, [
        { path: second },
      ]);
    }).pipe(Effect.scoped, Effect.provide(portsLayer())),
  );

  it.live("passes over ports that something already listens on", () =>
    Effect.gen(function* () {
      const { first } = yield* repository;
      const usual = yield* Effect.flatMap(WorktreePorts, (ports) => ports.firstPort(first)).pipe(
        Effect.provide(portsLayer()),
      );
      for (const address of ["127.0.0.1", "::1"]) {
        const moved = yield* Effect.flatMap(WorktreePorts, (ports) => ports.firstPort(first)).pipe(
          Effect.provide(portsLayer([usual! + 9], address)),
        );
        assert.notEqual(moved, usual);
      }
    }).pipe(Effect.scoped),
  );

  it.live("uses the variables of the project the command is for", () =>
    Effect.gen(function* () {
      const { base, main, first } = yield* repository;
      const ports = yield* WorktreePorts;
      yield* addProject("app", main, [{ name: "PORT", value: "{port}" }]);
      yield* addProject("docs", NodePath.join(main, "docs"), [
        { name: "DOCS_PORT", value: "{port+2}" },
      ]);
      const port = (yield* ports.firstPort(first))!;
      const own = { THREADLINES_WORKTREE_PORT: String(port) };

      // Nothing said: the project at the worktree's main checkout.
      assert.deepEqual(yield* ports.environmentFor({ cwd: first }), {
        ...own,
        PORT: String(port),
      });
      const docs = { ...own, DOCS_PORT: String(port + 2) };
      assert.deepEqual(
        yield* ports.environmentFor({ cwd: first, projectId: ProjectId.make("docs") }),
        docs,
      );
      assert.deepEqual(
        yield* ports.environmentFor({ cwd: first, projectRoot: NodePath.join(main, "docs") }),
        docs,
      );

      // A project saved under a link to its folder, asked for from the worktree's own.
      const linked = NodePath.join(base, "linked");
      NodeFs.symlinkSync(main, linked, "junction");
      yield* addProject("app", linked, [{ name: "WEB_PORT", value: "{port}" }]);
      assert.deepEqual(yield* ports.environmentFor({ cwd: first, projectRoot: first }), {
        ...own,
        WEB_PORT: String(port),
      });

      const outsider = yield* ports.agentSetupFor({ cwd: first, portsOnly: true });
      assert.deepEqual(outsider?.environment, own);
      assert.notInclude(outsider!.instruction, "PORT=");
    }).pipe(Effect.scoped, Effect.provide(portsLayer())),
  );
});
