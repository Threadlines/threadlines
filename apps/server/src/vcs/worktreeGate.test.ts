// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { afterEach, expect, it } from "vite-plus/test";

import { closeWorktree, holdWorktree } from "./worktreeGate.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await NodeFs.rm(root, { recursive: true, force: true });
});
const makeWorktree = async () => {
  const root = await NodeFs.realpath(await NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "gate-")));
  roots.push(root);
  await NodeFs.mkdir(NodePath.join(root, "tree/packages/web"), { recursive: true });
  await NodeFs.symlink(NodePath.join(root, "tree"), NodePath.join(root, "link"), "junction");
  return root;
};
const busy = Effect.succeed("busy" as const);
const settle = Effect.sleep("30 millis");

it("makes a start inside the worktree wait for a clear, whatever path it uses", async () => {
  const root = await makeWorktree();
  await Effect.runPromise(
    Effect.gen(function* () {
      const cleared = yield* Deferred.make<void>();
      const order: string[] = [];
      const clear = yield* Effect.forkChild(
        closeWorktree(
          NodePath.join(root, "tree"),
          Deferred.await(cleared).pipe(Effect.tap(() => Effect.sync(() => order.push("clear")))),
          busy,
        ),
      );
      yield* settle;
      const starts = yield* Effect.forEach(
        ["tree", "link", "tree/packages/web", "link/packages/web", "tree/not/there/yet"],
        (folder) =>
          Effect.forkChild(
            holdWorktree(
              NodePath.join(root, folder),
              Effect.sync(() => order.push("start")),
            ),
          ),
      );
      // Beside it, not in it.
      yield* holdWorktree(
        root,
        Effect.sync(() => order.push("outside")),
      );
      yield* settle;
      expect(order).toEqual(["outside"]);
      yield* Deferred.succeed(cleared, undefined);
      yield* Fiber.join(clear);
      yield* Fiber.joinAll(starts);
      expect(order).toEqual(["outside", "clear", ...starts.map(() => "start")]);
    }),
  );
});

it("gives up on a clear while something starts, also when holds are nested", async () => {
  const root = await makeWorktree();
  const tree = NodePath.join(root, "tree");
  await Effect.runPromise(
    Effect.gen(function* () {
      const close = closeWorktree(tree, Effect.succeed("cleared" as const), busy);
      const inside = NodePath.join(tree, "packages/web");
      expect(yield* holdWorktree(tree, holdWorktree(inside, close))).toBe("busy");
      expect(yield* holdWorktree(inside, close)).toBe("busy");
      expect(yield* closeWorktree(tree, close, busy)).toBe("busy");
      expect(yield* close).toBe("cleared");
      // Neither a failure nor an interruption leaves it shut or held.
      yield* closeWorktree(tree, Effect.fail("no"), busy).pipe(Effect.ignore);
      yield* holdWorktree(tree, Effect.fail("no")).pipe(Effect.ignore);
      const stuck = yield* Effect.forkChild(holdWorktree(tree, Effect.never));
      yield* settle;
      expect(yield* close).toBe("busy");
      yield* Fiber.interrupt(stuck);
      expect(yield* close).toBe("cleared");
    }),
  );
});

it("lets a start be cancelled while it waits", async () => {
  const root = await makeWorktree();
  const tree = NodePath.join(root, "tree");
  await Effect.runPromise(
    Effect.gen(function* () {
      const clear = yield* Effect.forkChild(closeWorktree(tree, Effect.never, busy));
      yield* settle;
      const start = yield* Effect.forkChild(holdWorktree(tree, Effect.void));
      yield* settle;
      yield* Fiber.interrupt(start);
      yield* Fiber.interrupt(clear);
      yield* holdWorktree(tree, Effect.void);
    }),
  );
});
