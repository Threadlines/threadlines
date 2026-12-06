// @effect-diagnostics nodeBuiltinImport:off
import { execFileSync } from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  copyWorktreeIncludeFiles,
  matchWorktreeIncludePath,
  parseWorktreeInclude,
  shouldDescendIgnoredDirectory,
} from "./worktreeInclude.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

function makeRunGit() {
  return (
    _operation: string,
    cwd: string,
    args: readonly string[],
    options?: { readonly stdin?: string; readonly allowNonZeroExit?: boolean },
  ) =>
    Effect.sync(() => {
      try {
        const stdout = execFileSync("git", [...args], {
          cwd,
          input: options?.stdin,
          encoding: "utf8",
          stdio: ["pipe", "pipe", "pipe"],
        });
        return { exitCode: 0, stdout, stderr: "" };
      } catch (error) {
        const execError = error as {
          status?: number | null;
          stdout?: string | Buffer;
          stderr?: string | Buffer;
        };
        if (options?.allowNonZeroExit && typeof execError.status === "number") {
          return {
            exitCode: execError.status,
            stdout: String(execError.stdout ?? ""),
            stderr: String(execError.stderr ?? ""),
          };
        }
        throw error;
      }
    });
}

describe("worktreeInclude pattern matching", () => {
  it("evaluates .gitignore syntax, negation, and directory targeting", () => {
    const rules = parseWorktreeInclude(
      [
        "# Local env files",
        ".env*",
        "!.env.example",
        "secrets/",
        "apps/web/local.json",
        "config/**/*.local.yml",
        "config/dev**.env",
      ].join("\n"),
    );

    assert.equal(matchWorktreeIncludePath(".env", rules), true);
    assert.equal(matchWorktreeIncludePath("apps/api/.env.local", rules), true);
    assert.equal(matchWorktreeIncludePath(".env.example", rules), false);
    assert.equal(matchWorktreeIncludePath("secrets/dev.key", rules), true);
    assert.equal(matchWorktreeIncludePath("apps/web/local.json", rules), true);
    assert.equal(matchWorktreeIncludePath("other/apps/web/local.json", rules), false);
    assert.equal(matchWorktreeIncludePath("config/sub/dev.local.yml", rules), true);
    // Embedded `**` does not cross `/` per gitignore(5).
    assert.equal(matchWorktreeIncludePath("config/dev-local.env", rules), true);
    assert.equal(matchWorktreeIncludePath("config/dev/private.env", rules), false);

    // Wholly-gitignored trees like node_modules stay skipped unless explicitly targeted.
    assert.equal(shouldDescendIgnoredDirectory("node_modules", rules), false);
    assert.equal(shouldDescendIgnoredDirectory("secrets", rules), true);
    assert.equal(shouldDescendIgnoredDirectory("apps", rules), true);
    assert.equal(shouldDescendIgnoredDirectory("apps/web", rules), true);
    assert.equal(shouldDescendIgnoredDirectory("config", rules), true);
    assert.equal(shouldDescendIgnoredDirectory("config/dev", rules), true);
  });
});

describe("copyWorktreeIncludeFiles", () => {
  it.effect(
    "copies gitignored files preserving permissions, skips non-ignored destination files, and rejects symlinks",
    () =>
      Effect.gen(function* () {
        const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "worktree-include-test-"));
        tempDirs.push(root);
        const sourceRoot = NodePath.join(root, "repo");
        const worktreePath = NodePath.join(root, "wt");
        NodeFS.mkdirSync(sourceRoot, { recursive: true });

        const git = (cwd: string, ...args: string[]) =>
          execFileSync("git", args, {
            cwd,
            encoding: "utf8",
            env: {
              ...process.env,
              GIT_AUTHOR_NAME: "Test",
              GIT_AUTHOR_EMAIL: "test@example.com",
              GIT_COMMITTER_NAME: "Test",
              GIT_COMMITTER_EMAIL: "test@example.com",
            },
          });

        git(sourceRoot, "init", "-q", "-b", "main");
        NodeFS.writeFileSync(
          NodePath.join(sourceRoot, ".gitignore"),
          ".env\n.env.local\nsecrets/\nconfig/\nnode_modules/\n",
        );
        NodeFS.writeFileSync(
          NodePath.join(sourceRoot, ".worktreeinclude"),
          ".env*\nsecrets/\nconfig/**/*.local.yml\n",
        );
        NodeFS.writeFileSync(NodePath.join(sourceRoot, "README.md"), "hello\n");
        git(sourceRoot, "add", ".gitignore", ".worktreeinclude", "README.md");
        git(sourceRoot, "commit", "-q", "-m", "Initial commit");

        // Destination branch does NOT ignore `.env.local`, so copying it there must be skipped.
        git(sourceRoot, "checkout", "-q", "-b", "dest");
        NodeFS.writeFileSync(NodePath.join(sourceRoot, ".gitignore"), ".env\nsecrets/\nconfig/\n");
        git(sourceRoot, "add", ".gitignore");
        git(sourceRoot, "commit", "-q", "-m", "Narrow destination ignore rules");
        git(sourceRoot, "checkout", "-q", "main");
        git(sourceRoot, "worktree", "add", "-q", worktreePath, "dest");

        // Seed ignored files on the source checkout, including a nested `.gitignore`
        // inside `secrets/` that must never be copied into the new worktree.
        const envPath = NodePath.join(sourceRoot, ".env");
        NodeFS.writeFileSync(envPath, "SECRET=1\n", { mode: 0o600 });
        NodeFS.chmodSync(envPath, 0o600);
        NodeFS.writeFileSync(NodePath.join(sourceRoot, ".env.local"), "ONLY_MAIN=1\n");
        NodeFS.mkdirSync(NodePath.join(sourceRoot, "secrets"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(sourceRoot, "secrets", "dev.key"), "key-material\n");
        NodeFS.writeFileSync(NodePath.join(sourceRoot, "secrets", ".gitignore"), "!dev.key\n");
        NodeFS.mkdirSync(NodePath.join(sourceRoot, "config", "dev"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(sourceRoot, "config", "dev", "app.local.yml"),
          "debug: true\n",
        );
        NodeFS.mkdirSync(NodePath.join(sourceRoot, "node_modules", "pkg"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(sourceRoot, "node_modules", "pkg", ".env"), "ignore\n");

        if (process.platform !== "win32") {
          NodeFS.symlinkSync(envPath, NodePath.join(sourceRoot, ".env.link"));
        }

        const result = yield* copyWorktreeIncludeFiles({
          sourceRoot,
          worktreePath,
          runGit: makeRunGit(),
        });

        assert.deepStrictEqual(result.copied, [
          ".env",
          "config/dev/app.local.yml",
          "secrets/dev.key",
        ]);
        assert.deepStrictEqual(result.warnings, []);
        assert.equal(
          NodeFS.readFileSync(NodePath.join(worktreePath, ".env"), "utf8"),
          "SECRET=1\n",
        );
        assert.equal(
          NodeFS.readFileSync(NodePath.join(worktreePath, "secrets", "dev.key"), "utf8"),
          "key-material\n",
        );
        assert.equal(
          NodeFS.readFileSync(
            NodePath.join(worktreePath, "config", "dev", "app.local.yml"),
            "utf8",
          ),
          "debug: true\n",
        );
        assert.equal(
          NodeFS.existsSync(NodePath.join(worktreePath, "secrets", ".gitignore")),
          false,
        );
        assert.equal(NodeFS.existsSync(NodePath.join(worktreePath, ".env.local")), false);
        assert.equal(NodeFS.existsSync(NodePath.join(worktreePath, ".env.link")), false);
        assert.equal(
          NodeFS.existsSync(NodePath.join(worktreePath, "node_modules", "pkg", ".env")),
          false,
        );
        if (process.platform !== "win32") {
          const copiedMode = NodeFS.statSync(NodePath.join(worktreePath, ".env")).mode & 0o777;
          assert.equal(copiedMode, 0o600);
        }
      }),
  );
});
