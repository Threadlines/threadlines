// @effect-diagnostics nodeBuiltinImport:off
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { parseReadOnlyShellCommand, resolveReadOnlyShellPaths } from "./OpenCodeReadOnlyShell.ts";

describe("parseReadOnlyShellCommand", () => {
  it.each([
    "ls -la src",
    "pwd && ls",
    "cat package.json | head -n 20",
    "head -20 README.md; echo '---'; tail -n +5 README.md",
    "sed -n '10,40p' src/index.ts",
    'grep -n "foo\\.bar" src/a.ts',
    "rg -n --glob '!dist' -t ts \"use[A-Z]\\w+\" src",
    "rg todo -g '*.{ts,tsx}' -g 'src/**/*.css'",
    "find . -type f \\( -name '*.ts' -o -name '*.md' \\) -not -path './node_modules/*'",
    "ls missing 2>/dev/null || true",
    "ls>/dev/null; echo a3>/dev/null",
    "git log --format='%h %an %s' -5",
    "tree -L 2 2>&1 | sort | uniq -c",
    "git status --short && git --no-pager log --oneline -5 -- src",
    "git diff HEAD~1 --stat",
    "git branch --show-current\ngit remote -v",
    "git status -uno",
    "git branch -a | cut -d/ -f2 | sort -t / -k 2 | uniq",
    "cd '/work/my app' && git status && echo '===' && git diff --stat | head -5",
  ])("lets %j through", (command) => {
    expect(parseReadOnlyShellCommand(command)).not.toBeNull();
  });

  it.each([
    // Writes, deletes or runs something.
    "rm -rf build",
    "ls > files.txt",
    "ls >> files.txt",
    "cat a 2>errors.txt",
    "ls >/dev/null/../x",
    // The shell takes the 3 away, so grep reads the file.
    "grep -v -e 3>/dev/null -e /etc/a",
    "find . -name '*.log' -delete",
    "find . -exec rm {} +",
    "find . -fprint out.txt",
    "sort -o package.json package.json",
    "uniq a.txt b.txt",
    // macOS takes the option for the file to write to.
    "uniq a.txt -c",
    "sed -i 's/a/b/' a.ts",
    "sed -n 'w out.txt' a.ts",
    "sed -n '1e rm x' a.ts",
    "tree -o out.txt",
    "rg --pre ./run.sh x",
    "xargs rm",
    "awk 'BEGIN{system(\"rm x\")}'",
    "ls && rm x",
    "ls | sh",
    "ls & rm x",
    "ls\nrm x",
    // Reaches the same through git.
    "git log --output=x",
    "git diff --outp=x",
    "git diff --ext-diff",
    // Git reads the word after -U by itself, so it can't pass as its value.
    "git log -1 -U --output=../x --format=hello",
    "git show -U HEAD:.env",
    "git log -S --output=x",
    "git log -n --output=x",
    "git log -1 --format=%h%G?",
    "git log --pretty='%h %-GS'",
    "git branch --format='%(signature:grade)'",
    "tree -Lo 1 out.txt",
    "tree -Ll 2 .",
    "tree -I --output x",
    "sort -k -o x",
    "tree -- -o x",
    "rg --glob --pre=./run.sh x",
    "git -c core.pager=./run.sh log",
    "git -C ../other status",
    "git branch new-name",
    "git branch -D main",
    "git remote add x y",
    "git remote update",
    "git checkout .",
    "git push",
    // Not what it looks like: the shell changes the words before running them.
    "ls $(rm x)",
    "ls `rm x`",
    'echo "$(rm x)"',
    'echo "`rm x`"',
    "cat $HOME/.ssh/id_rsa",
    "cat ~/.ssh/id_rsa",
    "cat .env~0",
    "cat <(rm x)",
    "cat *",
    "ls {a,b}",
    "PATH=. ls",
    "export PATH=.; ls",
    "ls() { rm x; }; ls",
    "echo 'a\\'b' ; rm x '",
    "ls \\\nrm",
    "ls # comment",
    "ls ||",
    "'ls' 'a",
    "cat a\u0007b",
    // Reaches ignored and hidden files, where secrets are.
    "grep -r KEY .",
    "rg --hidden KEY",
    "rg -uu KEY",
    "rg --no-ignore KEY",
    "rg KEY -g '*'",
    "rg KEY -g '.env*'",
    "rg KEY --glob=*.local",
    "rg KEY --glob '*.local'",
    "rg --type-add 'x:.env' -t x KEY",
    "rg -f patterns.txt",
    "git show HEAD:.env",
    // The rest could run in another folder than the one named, or the folder isn't.
    "cd /work/app | ls",
    "cd /work/app || ls",
    "cd /work/app; ls",
    "cd /work/app\nls",
    "cd src && ls",
    "cd - && ls",
    "cd ~ && ls",
    "cd && ls",
    "cd -P /work/app && ls",
    "cd /work /app && ls",
    "cd /work/app && cd /etc && ls",
    "ls && cd /etc && ls",
    "cd /work/app && rm x",
    // Keeps running, or takes orders from elsewhere.
    "tail -f log.txt",
    "tail -20f log.txt",
    "tail +1f log.txt",
    "wc --files0-from=list",
    "",
  ])("asks about %j", (command) => {
    expect(parseReadOnlyShellCommand(command)).toBeNull();
  });

  it("names the files whose contents come out, not the ones only listed", () => {
    expect(parseReadOnlyShellCommand("ls .env")?.reads).toEqual([]);
    expect(parseReadOnlyShellCommand("cat a.ts | grep -n KEY .env")?.reads).toEqual([
      "a.ts",
      ".env",
    ]);
    // A pattern is text, unless another option holds it or there is none.
    expect(parseReadOnlyShellCommand("rg -n '/api/users' src")?.paths).toEqual(["src"]);
    // After the first file, macOS takes every word for one, also an option's value.
    expect(parseReadOnlyShellCommand("cut -c 1- a.ts -d .env")?.reads).toContain(".env");
    expect(parseReadOnlyShellCommand("sort a.ts -t /etc/a")?.paths).toContain("/etc/a");
    expect(parseReadOnlyShellCommand("grep KEY a.ts -e /etc/a")?.paths).toContain("/etc/a");
    expect(parseReadOnlyShellCommand("ls src -la")?.paths).toContain("src");
    // Git and rg read options there everywhere.
    expect(parseReadOnlyShellCommand("rg /etc/a src -n -C 2")?.paths).toEqual(["src"]);
    expect(parseReadOnlyShellCommand("git diff HEAD --stat")?.paths).toEqual(["HEAD"]);
    expect(parseReadOnlyShellCommand("rg --files /etc")?.paths).toEqual(["/etc"]);
    expect(parseReadOnlyShellCommand("git diff -- '.e'nv")).toMatchObject({
      reads: [".env"],
      usesGit: true,
    });
  });
});

describe("resolveReadOnlyShellPaths", () => {
  function project() {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "opencode-read-only-")));
    const root = join(base, "project");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, ".env"), "KEY=1");
    writeFileSync(join(base, "outside.txt"), "x");
    symlinkSync(join(root, ".env"), join(root, "settings"));
    symlinkSync(base, join(root, "out"));
    const resolve = (
      words: ReadonlyArray<string>,
      options: { cwd?: string; folder?: string; git?: boolean } = {},
    ) =>
      resolveReadOnlyShellPaths({
        root,
        cwd: options.cwd ?? root,
        folder: options.folder ?? null,
        words,
        usesGit: options.git ?? false,
      });
    return { base, root, resolve };
  }

  it("follows links, so a file is judged by where it really is", async () => {
    const { root, resolve } = project();
    const paths = await resolve(["settings", join(root, "src"), "missing.ts"]);
    expect(paths?.get("settings")).toEqual(["settings", ".env"]);
    expect(paths?.get(join(root, "src"))).toEqual(["src", "src"]);
    expect(paths?.get("missing.ts")).toEqual(["missing.ts", "missing.ts"]);
  });

  it("follows links to a file that isn't there yet", async () => {
    const { resolve } = project();
    expect(await resolve(["out/new.txt"])).toBeNull();
  });

  it("refuses anything that leads out of the project", async () => {
    const { base, root, resolve } = project();
    expect(await resolve(["../outside.txt"])).toBeNull();
    expect(await resolve(["src/../../outside.txt"])).toBeNull();
    expect(await resolve([join(base, "outside.txt")])).toBeNull();
    expect(await resolve(["out/outside.txt"])).toBeNull();
    expect(await resolve(["src"], { cwd: base })).toBeNull();
    expect(await resolve(["src"], { cwd: join(root, "out") })).toBeNull();
    expect(await resolve(["src"], { cwd: join(root, "gone") })).toBeNull();
  });

  it("follows a cd to the project folder, and to nowhere else", async () => {
    const { base, root, resolve } = project();
    const cwd = join(root, "src");
    // The rest runs in the project folder, so that is where its files are.
    const paths = await resolve(["settings"], { cwd, folder: root });
    expect(paths?.get("settings")).toEqual(["settings", ".env"]);
    symlinkSync(root, join(base, "link"));
    // The file system finds the project here. The shell goes to `base`.
    symlinkSync(cwd, join(base, "deep"));
    expect(await resolve(["src"], { folder: join(base, "link") })).not.toBeNull();
    for (const folder of [base, cwd, join(root, "gone"), `${base}/deep/..`]) {
      expect(await resolve(["src"], { folder })).toBeNull();
    }
    expect(await resolve(["src"], { cwd: base, folder: root })).toBeNull();
  });

  it("runs git only in the project folder, when that is a repository", async () => {
    const { root, resolve } = project();
    expect(await resolve([], { git: true })).toBeNull();
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, ".git", "config"), "[core]\n\tbare = false\n\tfsmonitor = true\n");
    expect(await resolve([], { git: true })).not.toBeNull();
    expect(await resolve([], { git: true, cwd: join(root, "src") })).toBeNull();
    expect(await resolve([], { git: true, cwd: join(root, "src"), folder: root })).not.toBeNull();
    // Submodules have configs of their own.
    mkdirSync(join(root, ".git", "modules"));
    expect(await resolve([], { git: true })).toBeNull();
  });

  it.each([
    "[include]\n\tpath = ../tools/gitconfig",
    "[diff]\n\texternal = ./tools/diff.sh",
    '[diff "db"]\n\ttextconv = ./tools/show.sh',
    "[core] fsmonitor = ./tools/watch.sh",
    "[core]\n\tfsmonitor = true; ./tools/watch.sh",
    '[gpg "ssh"]\n\tprogram = ./tools/sign.sh',
    "[core]\n\tworktree = /",
  ])("asks before git when its config names something else to use: %j", async (config) => {
    const { base, root, resolve } = project();
    // A worktree: .git is a file, and the config is in the main checkout.
    const main = join(base, "main", ".git");
    mkdirSync(join(main, "worktrees", "project"), { recursive: true });
    writeFileSync(join(main, "worktrees", "project", "commondir"), "../..\n");
    writeFileSync(join(root, ".git"), `gitdir: ${join(main, "worktrees", "project")}\n`);
    writeFileSync(join(main, "config"), '[branch "include-external"]\n\tremote = origin\n');
    expect(await resolve([], { git: true })).not.toBeNull();
    writeFileSync(join(main, "worktrees", "project", "commondir"), `${main}\n`);
    expect(await resolve([], { git: true })).not.toBeNull();
    writeFileSync(join(main, "config"), config);
    expect(await resolve([], { git: true })).toBeNull();
  });
});
