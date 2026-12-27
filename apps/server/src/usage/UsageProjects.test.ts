// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { NodeServices } from "@effect/platform-node";
import { ProjectId } from "@threadlines/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import { ServerConfig } from "../config.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { RepositoryIdentityResolver } from "../project/Services/RepositoryIdentityResolver.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { makeUsageProjects } from "./UsageProjects.ts";

/** A home folder, a Threadlines database and the lookup under test, all throwaway. */
const makeComputer = Effect.gen(function* () {
  const home = yield* Effect.acquireRelease(
    Effect.sync(() =>
      NodeFs.realpathSync(NodeFs.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "usage-projects-"))),
    ),
    (folder) => Effect.sync(() => NodeFs.rmSync(folder, { recursive: true, force: true })),
  );
  const sql = yield* SqlClient.SqlClient;
  const { worktreesDir } = yield* ServerConfig;
  const at = (minute: number) => `2026-08-01T00:${String(minute).padStart(2, "0")}:00.000Z`;
  let added = 0;
  const named: string[] = [];

  const folder = (...parts: ReadonlyArray<string>) => {
    const made = NodePath.join(home, ...parts);
    NodeFs.mkdirSync(made, { recursive: true });
    return made;
  };
  const repository = (...parts: ReadonlyArray<string>) => {
    const root = folder(...parts);
    NodeFs.mkdirSync(NodePath.join(root, ".git"), { recursive: true });
    return root;
  };
  const worktreeOf = (root: string, ...parts: ReadonlyArray<string>) => {
    const worktree = folder(...parts);
    NodeFs.writeFileSync(
      NodePath.join(worktree, ".git"),
      `gitdir: ${NodePath.join(root, ".git", "worktrees", NodePath.basename(worktree))}\n`,
    );
    return worktree;
  };
  const project = (id: string, root: string, removed = false) => {
    added += 1;
    return sql`
      INSERT INTO projection_projects (
        project_id, title, workspace_root, default_model_selection_json, scripts_json,
        created_at, updated_at, deleted_at
      )
      VALUES (${id}, ${`${id} title`}, ${root}, NULL, '[]', ${at(added)}, ${at(added)},
        ${removed ? at(added) : null})
    `;
  };
  const thread = (projectId: string, worktree: string) => {
    added += 1;
    return sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
        branch, worktree_path, latest_turn_id, latest_user_message_at, pending_approval_count,
        pending_user_input_count, has_actionable_proposed_plan, created_at, updated_at, deleted_at
      )
      VALUES (
        ${`thread-${added}`}, ${projectId}, 'Thread', '{"provider":"codex","model":"gpt-5-codex"}',
        'full-access', 'default', NULL, ${worktree}, NULL, NULL, 0, 0, 0, ${at(added)},
        ${at(added)}, ${at(added)}
      )
    `;
  };
  const resolve = Effect.fnUntraced(function* (folders: ReadonlyArray<string>) {
    const projects = yield* makeUsageProjects({
      homeDir: home,
      tempDirs: [NodePath.join(home, "temp")],
      platform: "darwin",
    }).pipe(
      Effect.provideService(RepositoryIdentityResolver, {
        resolve: (cwd) =>
          Effect.sync(() => {
            named.push(cwd);
            return {
              canonicalKey: `example.com/${NodePath.basename(cwd)}`,
              locator: { source: "git-remote", remoteName: "origin", remoteUrl: "" },
              // As git does: the nearest repository above, here the home folder's.
              rootPath: NodeFs.existsSync(NodePath.join(cwd, ".git")) ? cwd : home,
            } as const;
          }),
      }),
    );
    const { list, projectOf } = yield* projects.resolve(new Set(folders));
    return {
      list,
      names: folders.map((folder) => {
        const index = projectOf(folder);
        return index === undefined ? null : list[index]!.name;
      }),
    };
  });
  return { home, folder, repository, worktreeOf, project, thread, resolve, worktreesDir, named };
});

const testLayer = Layer.mergeAll(
  SqlitePersistenceMemory,
  ServerConfig.layerTest(process.cwd(), { prefix: "usage-projects-state-" }),
  ServerSettingsService.layerTest(),
).pipe(Layer.provideMerge(NodeServices.layer));

/** Each case gets a database of its own. */
const onItsOwnComputer = <A, E>(
  test: Effect.Effect<A, E, Layer.Success<typeof testLayer> | Scope.Scope>,
) => test.pipe(Effect.scoped, Effect.provide(testLayer));

it.live("counts a project's threads and subfolders as the project, after they are gone too", () =>
  onItsOwnComputer(
    Effect.gen(function* () {
      const { home, project, repository, resolve, thread, worktreesDir } = yield* makeComputer;
      const shop = repository("code", "shop");
      yield* project("shop", shop);
      const elsewhere = NodePath.join(home, "elsewhere", "a1");
      yield* thread("shop", elsewhere);

      const { list, names } = yield* resolve([
        shop,
        NodePath.join(shop, "apps", "web"),
        // The worktree of a thread, wherever it was made, and a folder in it.
        elsewhere,
        NodePath.join(elsewhere, "apps", "web"),
        // No thread knows this one anymore, but it was filed under the project's name.
        NodePath.join(worktreesDir, "shop", "b2"),
        NodePath.join(worktreesDir, "gone", "c3"),
      ]);

      assert.deepEqual(names, [...Array(5).fill("shop title"), null]);
      assert.deepEqual(list, [
        { projectId: ProjectId.make("shop"), name: "shop title", path: shop },
      ]);
    }),
  ),
);

it.live("follows worktrees made outside Threadlines to their repository", () =>
  onItsOwnComputer(
    Effect.gen(function* () {
      const { folder, project, repository, resolve, worktreeOf } = yield* makeComputer;
      const shop = repository("code", "shop");
      const blog = repository("code", "blog");
      const mono = repository("code", "mono");
      const app = folder("code", "mono", "apps", "site");
      yield* project("shop", shop);
      yield* project("blog", blog);
      yield* project("site", app);
      worktreeOf(mono, "trees", "mono-fix");

      const { names } = yield* resolve([
        worktreeOf(shop, "trees", "shop-fix"),
        // Another repository's worktree kept inside this project.
        worktreeOf(blog, "code", "shop", "trees", "blog-fix"),
        // A repository of its own in there is still this project's folder.
        repository("code", "shop", "vendor", "lib"),
        // Only the app is a project, so only its folder in the worktree is it.
        folder("trees", "mono-fix", "apps", "site"),
        folder("trees", "mono-fix", "docs"),
      ]);

      assert.deepEqual(names, ["shop title", "blog title", "shop title", "site title", "mono"]);
    }),
  ),
);

it.live("names the folders of no project, and leaves out what never is one", () =>
  onItsOwnComputer(
    Effect.gen(function* () {
      const { folder, home, repository, resolve } = yield* makeComputer;
      // A home folder kept in git doesn't make everything in it one project.
      repository();
      const tool = repository("code", "tool");
      const real = yield* FileSystem.FileSystem;
      const { list, names } = yield* resolve([
        tool,
        folder("code", "tool", "src"),
        folder("notes"),
        home,
        folder("temp", "probe"),
        NodePath.join(home, "code", "deleted"),
      ]).pipe(
        // The first folder is still listed first when the disk answers for it last.
        Effect.provideService(FileSystem.FileSystem, {
          ...real,
          stat: (path) =>
            path.startsWith(tool) ? Effect.delay(real.stat(path), "20 millis") : real.stat(path),
        }),
      );

      assert.deepEqual(names, ["tool", "tool", "notes", null, null, null]);
      assert.deepEqual(list, [
        {
          projectId: null,
          name: "tool",
          path: tool,
          repositoryKey: "example.com/tool",
        },
        {
          projectId: null,
          name: "notes",
          path: NodePath.join(home, "notes"),
        },
      ]);
    }),
  ),
);

it.live("keeps a removed project's name, unless the folder was added again", () =>
  onItsOwnComputer(
    Effect.gen(function* () {
      const { project, repository, resolve, thread, worktreesDir } = yield* makeComputer;
      const shop = repository("code", "shop");
      const blog = repository("code", "blog");
      yield* project("old", shop, true);
      yield* thread("old", NodePath.join(worktreesDir, "shop", "a1"));
      yield* project("new", shop);
      yield* project("blog", blog, true);

      const { list, names } = yield* resolve([
        NodePath.join(worktreesDir, "shop", "a1"),
        shop,
        blog,
      ]);

      assert.deepEqual(names, ["new title", "new title", "blog title"]);
      assert.deepEqual(
        list.map(({ projectId, repositoryKey }) => [projectId, repositoryKey]),
        // The repository still says what a removed project is on other computers.
        [
          ["new", undefined],
          [null, "example.com/blog"],
        ],
      );
    }),
  ),
);

it.live("doesn't guess between two removed projects with one folder name", () =>
  onItsOwnComputer(
    Effect.gen(function* () {
      const { project, repository, resolve, worktreeOf, worktreesDir } = yield* makeComputer;
      const first = repository("org-a", "web");
      yield* project("first", first, true);
      yield* project("second", repository("org-b", "web"), true);
      const kept = NodePath.join(worktreesDir, "web", "kept");
      NodeFs.mkdirSync(kept, { recursive: true });
      NodeFs.copyFileSync(
        NodePath.join(worktreeOf(first, "trees", "kept"), ".git"),
        NodePath.join(kept, ".git"),
      );

      const { names } = yield* resolve([kept, NodePath.join(worktreesDir, "web", "gone")]);

      assert.deepEqual(names, ["first title", null]);
    }),
  ),
);

it.live("tells another repository's worktree apart inside a project opened by a link", () =>
  onItsOwnComputer(
    Effect.gen(function* () {
      const { home, project, repository, resolve, worktreeOf } = yield* makeComputer;
      const real = repository("code", "shop");
      const blog = repository("code", "blog");
      const link = NodePath.join(home, "link-shop");
      NodeFs.symlinkSync(real, link);
      yield* project("shop", link);
      yield* project("blog", blog);

      const { names } = yield* resolve([
        worktreeOf(blog, "code", "shop", "trees", "blog-fix"),
        repository("code", "shop", "vendor", "lib"),
      ]);

      assert.deepEqual(names, ["blog title", "shop title"]);
    }),
  ),
);

it.live("never looks inside a folder macOS asks about", () =>
  onItsOwnComputer(
    Effect.gen(function* () {
      const { home, named, project, resolve } = yield* makeComputer;
      const guarded = [
        NodePath.join(home, "Documents", "shop"),
        NodePath.join(home, "Desktop", "old"),
        "/Volumes/work/site",
      ];
      yield* project("old", guarded[1]!, true);

      const real = yield* FileSystem.FileSystem;
      const touched: string[] = [];
      const watched = new Proxy(real, {
        get: (target, key, receiver) => {
          const member: unknown = Reflect.get(target, key, receiver);
          return typeof member === "function"
            ? (...args: ReadonlyArray<unknown>) => {
                touched.push(String(args[0]));
                return Reflect.apply(member, target, args);
              }
            : member;
        },
      });
      const { names } = yield* resolve(guarded).pipe(
        Effect.provideService(FileSystem.FileSystem, watched),
      );

      assert.deepEqual(names, ["shop", "old title", "site"]);
      assert.deepEqual(
        [...touched, ...named].filter((path) => guarded.some((folder) => path.startsWith(folder))),
        [],
      );
    }),
  ),
);
