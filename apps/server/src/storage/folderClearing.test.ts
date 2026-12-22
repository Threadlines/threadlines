// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeFolderClearing } from "./folderClearing.ts";
import { HOLDING_PREFIX, removeTree } from "./removeFolder.ts";
import type { RemoveFolder } from "./removeWorker.ts";

const windows = process.platform === "win32";

/** A folder link as each system makes one without special rights. */
const link = (target: string, at: string) =>
  NodeFs.symlinkSync(target, at, windows ? "junction" : "dir");

const put = (file: string, text = "x") => {
  NodeFs.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFs.writeFileSync(file, text);
};

const removeHere: RemoveFolder = (request) =>
  Effect.promise(() =>
    removeTree(request.target, request.identity, { onlyLinks: request.onlyLinks }),
  );

const setUp = Effect.gen(function* () {
  const base = NodeFs.realpathSync.native(
    NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "folder-clearing-")),
  );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => NodeFs.rmSync(base, { recursive: true, force: true, maxRetries: 10 })),
  );
  const root = NodePath.join(base, "cache");
  const outside = NodePath.join(base, "outside");
  const notesDir = NodePath.join(base, "notes");
  NodeFs.mkdirSync(root);
  put(NodePath.join(outside, "mine.txt"), "keep");
  const make = (options?: {
    readonly keep?: ReadonlyArray<string> | null;
    readonly remove?: RemoveFolder;
    readonly mounts?: ReadonlyArray<string>;
  }) =>
    makeFolderClearing({
      notesDir,
      keep: Effect.succeed(options?.keep === undefined ? [] : options.keep),
      remove: options?.remove ?? removeHere,
      ...(options?.mounts ? { readMounts: async () => options.mounts! } : {}),
    });
  const notes = () => (NodeFs.existsSync(notesDir) ? NodeFs.readdirSync(notesDir) : []);
  const mine = () => NodeFs.readFileSync(NodePath.join(outside, "mine.txt"), "utf8");
  return { base, root, outside, make, notes, mine };
});

describe("clearing a folder", () => {
  it.effect("deletes the folder, and only the links in it", () =>
    Effect.gen(function* () {
      const { root, outside, make, notes, mine } = yield* setUp;
      put(NodePath.join(root, "data", "a", "b", "file"));
      put(NodePath.join(root, "settings.json"), "keep");
      link(outside, NodePath.join(root, "data", "a", "link"));
      link(NodePath.join(root, "gone"), NodePath.join(root, "data", "broken"));

      assert.strictEqual(yield* make().clear({ root, name: "data" }), "cleared");
      assert.deepStrictEqual(NodeFs.readdirSync(root), ["settings.json"]);
      assert.strictEqual(mine(), "keep");
      assert.deepStrictEqual(notes(), []);
    }),
  );

  it.effect("clears a cache that was moved elsewhere, but not a linked folder inside it", () =>
    Effect.gen(function* () {
      const { base, root, outside, make, mine } = yield* setUp;
      put(NodePath.join(root, "data", "file"));
      const moved = NodePath.join(base, "moved");
      link(root, moved);
      link(outside, NodePath.join(root, "linked"));

      const clearing = make();
      assert.strictEqual(yield* clearing.clear({ root: moved, name: "data" }), "cleared");
      assert.strictEqual(yield* clearing.clear({ root: moved, name: "linked" }), "not-safe");
      assert.strictEqual(
        yield* clearing.clear({ root: moved, name: "linked/mine.txt" }),
        "not-safe",
      );
      assert.strictEqual(mine(), "keep");
    }),
  );

  it.effect("refuses folders that hold something to keep, and names that lead out", () =>
    Effect.gen(function* () {
      const { base, root, make, notes } = yield* setUp;
      const project = NodePath.join(root, "data", "project");
      put(NodePath.join(project, "file"));

      assert.strictEqual(
        yield* make({ keep: [project] }).clear({ root, name: "data" }),
        "not-safe",
      );
      assert.strictEqual(
        yield* make({ keep: [NodePath.join(root, "data")] }).clear({ root, name: "data" }),
        "not-safe",
      );
      assert.strictEqual(yield* make({ keep: null }).clear({ root, name: "data" }), "not-safe");
      for (const name of ["..", "", ".", "data/../..", "../cache"]) {
        assert.strictEqual(yield* make().clear({ root, name }), "not-safe", name);
      }
      assert.strictEqual(yield* make().clear({ root, name: "nothing" }), "missing");
      assert.isTrue(NodeFs.existsSync(NodePath.join(project, "file")));
      assert.isTrue(NodeFs.existsSync(base));
      assert.deepStrictEqual(notes(), []);
    }),
  );

  it.effect("leaves a folder whole when another one is mounted inside", () =>
    Effect.gen(function* () {
      const { root, make, notes } = yield* setUp;
      const mounted = NodePath.join(root, "data", "mounted");
      put(NodePath.join(mounted, "file"));
      assert.strictEqual(
        yield* make({ mounts: [mounted] }).clear({ root, name: "data" }),
        "not-safe",
      );
      assert.isTrue(NodeFs.existsSync(NodePath.join(mounted, "file")));
      assert.deepStrictEqual(notes(), []);
    }),
  );

  it.effect("deletes read-only files and folders", () =>
    Effect.gen(function* () {
      const { root, make } = yield* setUp;
      const folder = NodePath.join(root, "data", "module");
      put(NodePath.join(folder, "file"));
      NodeFs.chmodSync(NodePath.join(folder, "file"), 0o444);
      NodeFs.chmodSync(folder, 0o555);

      assert.strictEqual(yield* make().clear({ root, name: "data" }), "cleared");
      assert.deepStrictEqual(NodeFs.readdirSync(root), []);
    }),
  );

  it.effect("leaves a folder of links whole when it holds a file after all", () =>
    Effect.gen(function* () {
      const { root, outside, make, notes, mine } = yield* setUp;
      put(NodePath.join(root, "stray", "deep", "work.txt"), "mine too");
      link(outside, NodePath.join(root, "stray", "link"));
      NodeFs.mkdirSync(NodePath.join(root, "empty", "deep"), { recursive: true });
      link(outside, NodePath.join(root, "empty", "deep", "link"));

      const clearing = make();
      assert.strictEqual(
        yield* clearing.clear({ root, name: "stray", onlyLinks: true }),
        "not-safe",
      );
      assert.strictEqual(
        NodeFs.readFileSync(NodePath.join(root, "stray", "deep", "work.txt"), "utf8"),
        "mine too",
      );
      assert.isTrue(NodeFs.existsSync(NodePath.join(root, "stray", "link", "mine.txt")));

      assert.strictEqual(
        yield* clearing.clear({ root, name: "empty", onlyLinks: true }),
        "cleared",
      );
      assert.deepStrictEqual(NodeFs.readdirSync(root), ["stray"]);
      assert.strictEqual(mine(), "keep");
      assert.deepStrictEqual(notes(), []);
    }),
  );
});

describe("after a restart", () => {
  /** Stands in for a server that stopped before anything was deleted. */
  const stopped: RemoveFolder = () => Effect.succeed({ left: 1 });

  it.effect("finishes a folder that was half deleted", () =>
    Effect.gen(function* () {
      const { root, make, notes } = yield* setUp;
      put(NodePath.join(root, "data", "file"));

      assert.strictEqual(yield* make({ remove: stopped }).clear({ root, name: "data" }), "partly");
      const [holding] = NodeFs.readdirSync(root);
      assert.isTrue(holding?.startsWith(HOLDING_PREFIX));
      assert.strictEqual(notes().length, 1);
      // The tool has started a new one since.
      put(NodePath.join(root, "data", "new"));

      yield* make().recover;
      assert.deepStrictEqual(NodeFs.readdirSync(root), ["data"]);
      assert.isTrue(NodeFs.existsSync(NodePath.join(root, "data", "new")));
      assert.deepStrictEqual(notes(), []);
    }),
  );

  it.effect("remembers a folder it could not put back, until it can", () =>
    Effect.gen(function* () {
      const { root, make, notes } = yield* setUp;
      put(NodePath.join(root, "stray", "work.txt"), "mine");
      const taken: RemoveFolder = () =>
        Effect.sync(() => {
          put(NodePath.join(root, "stray", "new"));
          return { left: 1 };
        });
      const clear = make({ remove: taken }).clear({ root, name: "stray", onlyLinks: true });
      assert.strictEqual(yield* clear, "not-safe");
      assert.strictEqual(notes().length, 1);

      yield* make().recover;
      assert.strictEqual(notes().length, 1);
      NodeFs.renameSync(NodePath.join(root, "stray"), NodePath.join(root, "moved"));
      yield* make().recover;
      assert.deepStrictEqual(notes(), []);
      const work = NodePath.join(root, "stray", "work.txt");
      assert.strictEqual(NodeFs.readFileSync(work, "utf8"), "mine");
    }),
  );

  it.effect("leaves a folder alone that took the place of the one in the note", () =>
    Effect.gen(function* () {
      const { root, make, notes } = yield* setUp;
      put(NodePath.join(root, "data", "file"));
      yield* make({ remove: stopped }).clear({ root, name: "data" });
      const holding = NodePath.join(root, NodeFs.readdirSync(root)[0]!);
      // Moved, not deleted: a file system may hand a deleted folder's number out again.
      NodeFs.renameSync(holding, NodePath.join(root, "elsewhere"));
      put(NodePath.join(holding, "work.txt"));

      yield* make().recover;
      assert.isTrue(NodeFs.existsSync(NodePath.join(holding, "work.txt")));
      assert.isTrue(NodeFs.existsSync(NodePath.join(root, "elsewhere", "file")));
      assert.strictEqual(notes().length, 1);
    }),
  );

  it.effect("ignores notes it did not write", () =>
    Effect.gen(function* () {
      const { base, root, make, notes } = yield* setUp;
      put(NodePath.join(root, "data", "file"));
      const stat = NodeFs.lstatSync(NodePath.join(root, "data"), { bigint: true });
      put(NodePath.join(base, "notes", "broken.json"), "{");
      put(
        NodePath.join(base, "notes", "other.json"),
        JSON.stringify({
          version: 1,
          original: NodePath.join(root, "data"),
          holding: NodePath.join(root, "data"),
          dev: String(stat.dev),
          ino: String(stat.ino),
          onlyLinks: false,
        }),
      );

      yield* make().recover;
      assert.isTrue(NodeFs.existsSync(NodePath.join(root, "data", "file")));
      assert.deepStrictEqual(notes(), []);
    }),
  );
});
