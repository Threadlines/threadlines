// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  listRecentAgentFolders,
  placeRecordedFolder,
  readRecordedFolder,
} from "./RecentAgentFolders.ts";

/** A home folder with Claude's and Codex's history in it. */
const makeHome = Effect.acquireRelease(
  Effect.sync(() => {
    const home = NodeFs.realpathSync(
      NodeFs.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "recent-agent-folders-")),
    );
    const claudeProjectsDir = NodePath.join(home, ".claude", "projects");
    const codexSessionsDir = NodePath.join(home, ".codex", "sessions");
    let count = 0;
    const save = (file: string, folder: string, usedAt: string) => {
      NodeFs.mkdirSync(NodePath.dirname(file), { recursive: true });
      NodeFs.writeFileSync(file, `${JSON.stringify({ type: "start", cwd: folder })}\n`);
      NodeFs.utimesSync(file, new Date(usedAt), new Date(usedAt));
    };
    return {
      home,
      input: {
        claudeProjectsDir,
        codexSessionsDir,
        homeDir: home,
        tempDirs: [NodePath.join(home, "temp")],
        platform: "darwin" as NodeJS.Platform,
      },
      folder: (...parts: ReadonlyArray<string>) => {
        const folder = NodePath.join(home, ...parts);
        NodeFs.mkdirSync(folder, { recursive: true });
        return folder;
      },
      claude: (folder: string, usedAt: string) =>
        save(NodePath.join(claudeProjectsDir, `p${++count}`, "a.jsonl"), folder, usedAt),
      codex: (folder: string, usedAt: string) =>
        save(
          NodePath.join(codexSessionsDir, "2026", "12", "20", `rollout-${++count}.jsonl`),
          folder,
          usedAt,
        ),
    };
  }),
  ({ home }) => Effect.sync(() => NodeFs.rmSync(home, { recursive: true, force: true })),
);

it.layer(NodeServices.layer)("RecentAgentFolders", (it) => {
  it.effect("lists each project once, by its last use and the agent used then", () =>
    Effect.gen(function* () {
      const { claude, codex, folder, input } = yield* makeHome;
      const shop = folder("code", "shop");
      folder("code", "shop", ".git");
      const notes = folder("code", "notes");
      claude(shop, "2026-12-20T10:00:00.000Z");
      // A subfolder and any worktree belong to the project.
      codex(folder("code", "shop", "apps", "web"), "2026-12-20T12:00:00.000Z");
      claude(NodePath.join(shop, ".claude", "worktrees", "fix"), "2026-12-20T09:00:00.000Z");
      const worktree = folder(".threadlines", "worktrees", "shop", "a1");
      NodeFs.writeFileSync(
        NodePath.join(worktree, ".git"),
        `gitdir: ${NodePath.join(shop, ".git", "worktrees", "a1")}\n`,
      );
      codex(worktree, "2026-12-20T13:00:00.000Z");
      claude(notes, "2026-12-20T11:00:00.000Z");
      // Jujutsu's extra workspaces say it in a file of their own.
      const lab = folder("code", "lab");
      folder("code", "lab", ".jj", "repo");
      const workspace = folder("trees", "lab-fix");
      folder("trees", "lab-fix", ".jj");
      NodeFs.writeFileSync(
        NodePath.join(workspace, ".jj", "repo"),
        NodePath.join(lab, ".jj", "repo"),
      );
      claude(workspace, "2026-12-20T08:00:00.000Z");

      assert.deepEqual(yield* listRecentAgentFolders(input), [
        { path: shop, agent: "codex", lastUsedAt: "2026-12-20T13:00:00.000Z" },
        { path: notes, agent: "claudeAgent", lastUsedAt: "2026-12-20T11:00:00.000Z" },
        { path: lab, agent: "claudeAgent", lastUsedAt: "2026-12-20T08:00:00.000Z" },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves out folders that aren't projects or are gone", () =>
    Effect.gen(function* () {
      const { claude, folder, home, input } = yield* makeHome;
      for (const notAProject of [
        home,
        NodePath.dirname(home),
        folder("temp", "probe"),
        folder(".agent", "scratch"),
        folder("Library", "Application Support", "Claude", "session"),
        NodePath.join(home, "Desktop"),
        NodePath.join(home, "code", "deleted"),
      ]) {
        claude(notAProject, "2026-12-20T10:00:00.000Z");
      }

      assert.deepEqual(yield* listRecentAgentFolders(input), []);
    }).pipe(Effect.scoped),
  );

  it.effect("never looks inside a folder macOS asks about", () =>
    Effect.gen(function* () {
      const { claude, folder, home, input } = yield* makeHome;
      folder("Documents", "linked", "blog");
      NodeFs.symlinkSync(NodePath.join(home, "Documents"), NodePath.join(home, "docs"));
      NodeFs.symlinkSync(NodePath.join("docs", "linked"), NodePath.join(home, "code"));
      const guarded = [
        NodePath.join(home, "Documents", "shop"),
        // The same folder to a Mac, however it was written.
        NodePath.join(home, "pictures", "scans"),
        NodePath.join(home, "Library", "Mobile Documents", "com~apple~CloudDocs", "notes"),
        "/Volumes/work/site",
        // Through a link to a link into Documents.
        NodePath.join(home, "code", "blog"),
      ];
      guarded.forEach((folder, index) => claude(folder, `2026-12-20T1${index}:00:00.000Z`));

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
      const folders = yield* listRecentAgentFolders(input).pipe(
        Effect.provideService(FileSystem.FileSystem, watched),
      );

      assert.deepEqual(
        folders.map(({ path }) => path),
        guarded.toReversed(),
      );
      assert.isAbove(touched.length, 0);
      assert.deepEqual(
        touched.filter((path) => guarded.some((folder) => path.startsWith(folder))),
        [],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("leaves history alone that a link keeps where macOS asks", () =>
    Effect.gen(function* () {
      const { claude, codex, folder, home, input } = yield* makeHome;
      const shop = folder("code", "shop");
      const notes = folder("code", "notes");
      claude(shop, "2026-12-20T10:00:00.000Z");
      codex(notes, "2026-12-20T11:00:00.000Z");
      const found = listRecentAgentFolders(input).pipe(
        Effect.map((folders) => folders.map(({ path }) => path)),
      );
      const moveToDocuments = (directory: string) => {
        const moved = NodePath.join(folder("Documents"), NodePath.basename(directory));
        NodeFs.renameSync(directory, moved);
        NodeFs.symlinkSync(moved, directory);
      };
      assert.deepEqual(yield* found, [notes, shop]);
      // A whole home kept in a synced folder, then a single year of sessions.
      moveToDocuments(NodePath.join(home, ".claude"));
      assert.deepEqual(yield* found, [notes]);
      moveToDocuments(NodePath.join(input.codexSessionsDir, "2026"));
      assert.deepEqual(yield* found, []);
    }).pipe(Effect.scoped),
  );
});

describe("readRecordedFolder", () => {
  it("reads the conversation's own folder, not one quoted in a message", () => {
    const quoted = JSON.stringify({ text: `{"cwd":"/somewhere/else"}` });
    const own = JSON.stringify({ cwd: 'C:\\code\\a "b"' });
    assert.equal(readRecordedFolder(`${quoted}\n${own}\n`), 'C:\\code\\a "b"');
    assert.isNull(readRecordedFolder(own.slice(0, -4)));
  });
});

describe("placeRecordedFolder", () => {
  it("reads Windows paths", () => {
    const computer = {
      homeDir: "C:\\Users\\sam",
      tempDirs: ["C:\\Users\\sam\\AppData\\Local\\Temp"],
      platform: "win32" as const,
      path: NodePath.win32,
    };
    const place = (folder: string) => placeRecordedFolder(computer, folder)?.folder ?? null;
    assert.equal(place("\\\\?\\C:\\Users\\sam\\code\\shop"), "C:\\Users\\sam\\code\\shop");
    assert.equal(place("D:\\work\\shop\\.claude\\worktrees\\fix"), "D:\\work\\shop");
    assert.isNull(place("C:\\Users\\sam"));
    assert.isNull(place("C:\\"));
    assert.isNull(place("C:\\Users\\sam\\AppData\\Local\\Temp\\probe"));
  });
});
