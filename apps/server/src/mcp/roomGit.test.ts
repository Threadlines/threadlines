import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { ServerConfig } from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { makeRoomGit, ROOM_DIFF_CHAR_LIMIT } from "./roomGit.ts";

const GitLayer = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "room-git-test-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(NodeServices.layer),
);

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/**
 * A checkout whose own config would run commands if asked to: a text
 * conversion and an external diff, each leaving a marker when it runs.
 */
function hostileCheckout() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "room-git-")));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const markers = {
    textconv: path.join(root, "textconv-ran"),
    external: path.join(root, "external-ran"),
  };
  const script = (name: string, marker: string) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, `#!/bin/sh\ntouch "${marker}"\ncat "$1"\n`, { mode: 0o755 });
    return file;
  };
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "commit.gpgsign", "false");
  git(repo, "config", "diff.conv.textconv", script("conv.sh", markers.textconv));
  git(repo, "config", "diff.external", script("ext.sh", markers.external));
  fs.writeFileSync(path.join(repo, ".gitattributes"), "*.txt diff=conv\n");
  fs.writeFileSync(path.join(repo, "notes.txt"), "first\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "first");
  fs.writeFileSync(path.join(repo, "notes.txt"), "first\nsecond\n");
  git(repo, "commit", "-q", "-am", "second");
  return { root, repo, markers };
}

describe("room_diff", () => {
  it.layer(GitLayer)((it) => {
    it.effect("gives its fixed views without running the checkout's conversions", () =>
      Effect.gen(function* () {
        const checkout = hostileCheckout();
        const roomGit = makeRoomGit(yield* GitVcsDriver.GitVcsDriver);
        fs.writeFileSync(path.join(checkout.repo, "fresh.ts"), "export const x = 1;\n");

        const range = yield* roomGit.view({ cwd: checkout.repo, view: "diff", base: "HEAD~1" });
        expect(range.output).toContain("+second");
        expect(range.base).toMatch(/^[0-9a-f]{40}$/);
        const show = yield* roomGit.view({ cwd: checkout.repo, view: "show" });
        expect(show.output).toContain("second");
        const stat = yield* roomGit.view({ cwd: checkout.repo, view: "diff_stat", base: "main~1" });
        expect(stat.output).toContain("notes.txt");
        const log = yield* roomGit.view({ cwd: checkout.repo, view: "log" });
        expect(log.output).toContain("    first");
        const pickaxe = yield* roomGit.view({ cwd: checkout.repo, view: "log", search: "second" });
        expect(pickaxe.output).toContain("    second");
        expect(pickaxe.output).not.toContain("    first");
        const regexLog = yield* roomGit.view({
          cwd: checkout.repo,
          view: "log",
          search: "^sec.*d$",
          regex: true,
        });
        expect(regexLog.output).toContain("    second");
        expect(regexLog.output).not.toContain("    first");
        const blamed = yield* roomGit.view({
          cwd: checkout.repo,
          view: "blame",
          path: "notes.txt",
        });
        expect(blamed.head).toMatch(/^[0-9a-f]{40}$/);
        expect(blamed.output).toContain("1) first");
        expect(blamed.output).toContain("2) second");
        const blamedLine = yield* roomGit.view({
          cwd: checkout.repo,
          view: "blame",
          path: "notes.txt",
          startLine: 2,
          endLine: 2,
        });
        expect(blamedLine.output).not.toContain("1) first");
        expect(blamedLine.output).toContain("2) second");
        const blamedOlder = yield* roomGit.view({
          cwd: checkout.repo,
          view: "blame",
          base: "HEAD~1",
          path: "notes.txt",
        });
        expect(blamedOlder.output).toContain("1) first");
        expect(blamedOlder.output).not.toContain("second");
        // Ranges and `rev:path`, written the way git takes them.
        git(checkout.repo, "tag", "v1", "HEAD~1");
        for (const base of ["v1..main", "v1...main", "v1.."]) {
          const between = yield* roomGit.view({ cwd: checkout.repo, view: "diff", base });
          expect(between.output).toContain("+second");
          const logged = yield* roomGit.view({ cwd: checkout.repo, view: "log", base });
          expect(logged.output).toContain("    second");
          expect(logged.output).not.toContain("    first");
        }
        const backwards = yield* roomGit.view({
          cwd: checkout.repo,
          view: "diff",
          base: "main..v1",
        });
        expect(backwards.output).toContain("-second");
        const older = yield* roomGit.view({
          cwd: checkout.repo,
          view: "show",
          base: "v1:notes.txt",
        });
        expect(older.output).toBe("first\n");
        // The whole folder, at a revision whose name has a colon in it.
        const folder = yield* roomGit.view({
          cwd: checkout.repo,
          view: "show",
          base: "main@{2100-01-01T10:00:00Z}:",
        });
        expect(folder.output).toContain("notes.txt");
        const status = yield* roomGit.view({ cwd: checkout.repo, view: "status" });
        expect(status.output).toContain("?? fresh.ts");
        const pending = yield* roomGit.view({ cwd: checkout.repo, view: "diff_stat" });
        expect(pending.output).toContain("fresh.ts");
        // The uncommitted view goes through the temp index, converted file included.
        fs.writeFileSync(path.join(checkout.repo, "notes.txt"), "first\nsecond\nthird\n");
        const uncommitted = yield* roomGit.view({ cwd: checkout.repo, view: "diff" });
        expect(uncommitted.output).toContain("+third");

        expect(fs.existsSync(checkout.markers.textconv)).toBe(false);
        expect(fs.existsSync(checkout.markers.external)).toBe(false);
      }),
    );

    it.effect("searches log literally even for option-like queries and scopes blame ranges", () =>
      Effect.gen(function* () {
        const checkout = hostileCheckout();
        const roomGit = makeRoomGit(yield* GitVcsDriver.GitVcsDriver);
        const written = path.join(checkout.root, "log-search-written");
        const optionLike = `--output=${written}`;
        fs.writeFileSync(
          path.join(checkout.repo, "flags.ts"),
          `export const flag = "${optionLike}";\n`,
        );
        git(checkout.repo, "add", "flags.ts");
        git(checkout.repo, "commit", "-q", "-m", "add flag literal");

        const found = yield* roomGit.view({
          cwd: checkout.repo,
          view: "log",
          search: optionLike,
          path: "flags.ts",
        });
        expect(found.output).toContain("    add flag literal");
        expect(fs.existsSync(written)).toBe(false);

        const missed = yield* roomGit.view({
          cwd: checkout.repo,
          view: "log",
          search: "no-such-symbol-anywhere",
        });
        expect(missed.output).toBe("(nothing)");

        const fromStart = yield* roomGit.view({
          cwd: checkout.repo,
          view: "blame",
          path: "notes.txt",
          startLine: 2,
        });
        expect(fromStart.output).not.toContain("1) first");
        expect(fromStart.output).toContain("2) second");

        const toEnd = yield* roomGit.view({
          cwd: checkout.repo,
          view: "blame",
          path: "notes.txt",
          endLine: 1,
        });
        expect(toEnd.output).toContain("1) first");
        expect(toEnd.output).not.toContain("2) second");

        const badRegex = yield* roomGit
          .view({ cwd: checkout.repo, view: "log", search: "[unclosed", regex: true })
          .pipe(
            Effect.map(() => "ran"),
            Effect.catch((error) => Effect.succeed(error.outcome)),
          );
        expect(badRegex).toBe("failed");

        expect(fs.existsSync(checkout.markers.textconv)).toBe(false);
        expect(fs.existsSync(checkout.markers.external)).toBe(false);
      }),
    );

    it.effect("finds text in the files as they are now, but not in ignored ones", () =>
      Effect.gen(function* () {
        const checkout = hostileCheckout();
        const roomGit = makeRoomGit(yield* GitVcsDriver.GitVcsDriver);
        const grep = (input: { search: string; regex?: boolean; path?: string }) =>
          roomGit.view({ cwd: checkout.repo, view: "grep", ...input });
        // Git refuses to search new files while this is on.
        git(checkout.repo, "config", "submodule.recurse", "true");
        fs.writeFileSync(path.join(checkout.repo, ".gitignore"), ".env\n");
        fs.writeFileSync(path.join(checkout.repo, ".env"), "TOKEN=second\n");
        fs.writeFileSync(path.join(checkout.repo, "notes.txt"), "first\nsecond\nsecond edit\n");
        fs.mkdirSync(path.join(checkout.repo, "src"));
        fs.writeFileSync(path.join(checkout.repo, "src", "fresh.ts"), "run(--second);\n");

        expect((yield* grep({ search: "second" })).output).toBe(
          "notes.txt\n2:second\n3:second edit\n\nsrc/fresh.ts\n1:run(--second);\n",
        );
        expect((yield* grep({ search: "second", path: "src" })).output).not.toContain("notes.txt");
        expect((yield* grep({ search: "^\\w+d\\b$", regex: true })).output).toBe(
          "notes.txt\n2:second\n",
        );
        expect((yield* grep({ search: "--second" })).output).toContain("src/fresh.ts");
        expect((yield* grep({ search: "^sec.*d$" })).output).toContain("set `regex: true`");
        expect((yield* grep({ search: "^third", regex: true })).output).toBe("(nothing)");
        const badRegex = yield* grep({ search: "[unclosed", regex: true }).pipe(
          Effect.map(() => "ran"),
          Effect.catch((error) => Effect.succeed(error.outcome)),
        );
        expect(badRegex).toBe("failed");
        expect(fs.existsSync(checkout.markers.textconv)).toBe(false);
      }),
    );

    it.effect("never lets a revision or path act as an option or leave the checkout", () =>
      Effect.gen(function* () {
        const checkout = hostileCheckout();
        const roomGit = makeRoomGit(yield* GitVcsDriver.GitVcsDriver);
        const written = path.join(checkout.root, "written");
        const attempts = [
          { view: "diff" as const, base: `--output=${written}` },
          { view: "show" as const, base: `--output=${written}` },
          { view: "blame" as const, base: `--output=${written}`, path: "notes.txt" },
          { view: "blame" as const },
          { view: "blame" as const, path: "../outside" },
          { view: "blame" as const, path: "notes.txt", startLine: 0 },
          { view: "blame" as const, path: "notes.txt", startLine: 1.5 },
          { view: "blame" as const, path: "notes.txt", startLine: 3, endLine: 2 },
          { view: "diff" as const, startLine: 1, endLine: 2 },
          { view: "diff" as const, search: "first" },
          { view: "blame" as const, path: "notes.txt", search: "first" },
          { view: "log" as const, regex: true },
          { view: "log" as const, search: "" },
          { view: "log" as const, search: "bad\nline" },
          { view: "grep" as const },
          { view: "grep" as const, search: "bad\nline" },
          { view: "grep" as const, search: "first", base: "HEAD~1" },
          { view: "grep" as const, search: "first", path: "../outside" },
          { view: "log" as const, base: "HEAD --output=x" },
          { view: "show" as const, base: "no-such-branch" },
          { view: "show" as const, base: "HEAD:../outside" },
          { view: "show" as const, base: "HEAD:/etc/passwd" },
          { view: "show" as const, base: `--output=${written}:notes.txt` },
          { view: "show" as const, base: "HEAD~1..HEAD" },
          { view: "diff" as const, base: `--output=${written}..HEAD` },
          { view: "diff" as const, base: `HEAD..--output=${written}` },
          { view: "diff" as const, base: "HEAD~1..HEAD..HEAD" },
          { view: "status" as const, path: "../outside" },
          { view: "diff" as const, path: "/etc/passwd" },
          { view: "diff_stat" as const, path: ":(top)" },
        ];
        for (const attempt of attempts) {
          const outcome = yield* roomGit.view({ cwd: checkout.repo, ...attempt }).pipe(
            Effect.map(() => "ran"),
            Effect.catch((error) => Effect.succeed(error.outcome)),
          );
          expect([attempt, outcome]).toEqual([attempt, "refused"]);
        }
        expect(fs.existsSync(written)).toBe(false);
      }),
    );

    it.effect("bounds what it returns, and says so", () =>
      Effect.gen(function* () {
        const checkout = hostileCheckout();
        const roomGit = makeRoomGit(yield* GitVcsDriver.GitVcsDriver);
        fs.writeFileSync(
          path.join(checkout.repo, "big.ts"),
          Array.from({ length: 5_000 }, (_, index) => `export const line${index} = ${index};`).join(
            "\n",
          ),
        );
        git(checkout.repo, "add", "big.ts");
        git(checkout.repo, "commit", "-q", "-m", "big");

        const shown = yield* roomGit.view({ cwd: checkout.repo, view: "show" });
        expect(shown.truncated).toBe(true);
        expect(shown.output.length).toBeLessThan(ROOM_DIFF_CHAR_LIMIT + 100);

        // One minified line can hold more than git is read for.
        fs.writeFileSync(path.join(checkout.repo, "app.min.js"), `needle${"x".repeat(600_000)}`);
        const found = yield* roomGit.view({ cwd: checkout.repo, view: "grep", search: "needle" });
        expect(found.truncated).toBe(true);
        expect(found.output).toContain("app.min.js\n1:needle");
        expect(found.output.length).toBeLessThan(1_000);

        const review = yield* roomGit.captureReviewBasis(checkout.repo, { base: "HEAD~1" });
        expect(review.basis).toMatchObject({ kind: "range", files: 1, truncated: true });
        expect(review.diff.length).toBeLessThan(ROOM_DIFF_CHAR_LIMIT + 100);
      }),
    );
  });
});
