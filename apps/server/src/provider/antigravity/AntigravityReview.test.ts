// @effect-diagnostics nodeBuiltinImport:off
import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { it, expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import { antigravityTokenPath } from "./AntigravityProfile.ts";
import {
  makeAntigravityReview,
  reviewSandboxArgs,
  supportsAntigravityReview,
} from "./AntigravityReview.ts";

it("refuses unisolated launches, custom binaries and ambient cloud credentials", () => {
  const oauth = { method: "oauth-personal", project: "", location: "", key: "" } as const;
  expect(supportsAntigravityReview("linux", "", oauth)).toBe(false);
  expect(supportsAntigravityReview("darwin", "/custom", oauth)).toBe(false);
  expect(supportsAntigravityReview("darwin", "", { ...oauth, method: "agent-platform" })).toBe(
    false,
  );
});

it.skipIf(process.platform !== "darwin")(
  "allows a review to read the checkout but denies edits and external commands",
  async () => {
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "review-test-")));
    try {
      const checkout = join(root, "project");
      const temp = join(root, "home");
      await fs.mkdir(checkout);
      await fs.mkdir(temp);
      const file = join(checkout, "test");
      await fs.writeFile(file, "check\n");
      const agent = await fs.realpath("/bin/bash");
      const result = spawnSync(
        "/usr/bin/sandbox-exec",
        [
          ...reviewSandboxArgs({ agent, checkout, temp }),
          "-c",
          `read value < "$1" && test "$value" = check || exit 1
          echo ok > "$2/out" || exit 2
          (echo no > "$1") && exit 3
          /usr/bin/true && exit 4
          (echo no > "$2/../sibling") && exit 5
          exit 0`,
          "test",
          file,
          temp,
        ],
        { cwd: temp, encoding: "utf8", env: { HOME: temp } },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(await fs.readFile(file, "utf8")).toBe("check\n");
      expect(await fs.readFile(join(temp, "out"), "utf8")).toBe("ok\n");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);

it("isolates the reviewer from profile hooks, settings and the working directory", async () => {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "review-profile-")));
  try {
    const token = antigravityTokenPath(root);
    await fs.mkdir(join(token, ".."), { recursive: true });
    await fs.writeFile(token, "dummy-sign-in");
    await fs.writeFile(join(root, "settings.json"), "do not load");
    const executable = join(root, "managed-cli");
    await fs.writeFile(executable, "original", { mode: 0o700 });
    const reviewRoot = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { spawn } = yield* makeAntigravityReview({
            executable,
            checkout: root,
            profileDir: root,
            signIn: { method: "oauth-personal", project: "", location: "", key: "" },
            usage: undefined,
          });
          expect(spawn.inheritEnv).toBe(false);
          expect(spawn.env.HOME).not.toBe(root);
          const staged = join(dirname(spawn.env.HOME!), "antigravity");
          expect(spawn.args).toContain(`TEMP=${spawn.env.HOME}`);
          expect(spawn.args).toContain(`AGENT=${staged}`);
          expect(spawn.args[spawn.args.indexOf("acp") - 1]).toBe(staged);
          yield* Effect.promise(() => fs.access(staged, fs.constants.X_OK));
          yield* Effect.promise(() => fs.writeFile(executable, "updated"));
          expect(yield* Effect.promise(() => fs.readFile(staged, "utf8"))).toBe("original");
          expect(spawn.args).toContain("--include-default-customizations=false");
          expect(spawn.cwd).toBe(join(spawn.env.HOME!, "review"));
          expect(yield* Effect.promise(() => fs.readdir(spawn.cwd))).toEqual([]);
          const profile = spawn.env.GEMINI_HOME!;
          expect(
            yield* Effect.promise(() => fs.readFile(antigravityTokenPath(profile), "utf8")),
          ).toBe("dummy-sign-in");
          expect(yield* Effect.promise(() => fs.readdir(profile))).not.toContain("settings.json");
          return dirname(spawn.env.HOME!);
        }),
      ),
    );
    await expect(fs.stat(reviewRoot)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(token, "utf8")).toBe("dummy-sign-in");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("permits only checkout reads and the room diff in an isolated review", async () => {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "review-permissions-")));
  try {
    const checkout = join(root, "project");
    const outside = join(root, "project-private");
    await fs.mkdir(checkout);
    await fs.mkdir(outside);
    const file = join(checkout, "source.ts");
    const executable = join(outside, "managed-cli");
    await fs.writeFile(file, "source");
    await fs.writeFile(executable, "cli", { mode: 0o700 });
    await fs.symlink(outside, join(checkout, "link"), "junction");
    const alias = join(root, "checkout-alias");
    await fs.symlink(checkout, alias, "junction");
    await fs.symlink(join(outside, "missing"), join(checkout, "dangling"), "junction");
    const token = antigravityTokenPath(root);
    await fs.mkdir(dirname(token), { recursive: true });
    await fs.writeFile(token, "dummy-sign-in");

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { approvals } = yield* makeAntigravityReview({
            executable,
            checkout,
            profileDir: root,
            signIn: { method: "oauth-personal", project: "", location: "", key: "" },
            usage: undefined,
          });
          const read = {
            toolCallId: "call_1",
            kind: "read",
            status: "pending",
            name: "read_file",
            title: "File ../../project/source.ts",
            locations: [{ path: file }],
            rawInput: { Path: file },
          } as const;
          const diff = {
            toolCallId: "call_2",
            kind: "other",
            status: "pending",
            name: "mcp_threadlines_room_room_diff",
            title: "Run mcp_threadlines_room_room_diff",
            rawInput: { view: "status", toolSummary: "Git status check" },
          } as const;
          expect(yield* approvals(read)).toBe(true);
          for (const suffix of ["source.ts", join("DuplicateWarning", "index.tsx")]) {
            const rawInput = { Path: join(alias, suffix) };
            expect(
              yield* approvals({
                ...read,
                rawInput,
                locations: [{ path: join(checkout, suffix) }],
              }),
            ).toBe(true);
            expect(
              yield* approvals({
                ...read,
                rawInput,
                locations: [{ path: join(checkout, "other") }],
              }),
            ).toBe(false);
          }
          expect(
            yield* approvals({ ...read, rawInput: { Path: file, StartLine: 2, EndLine: 4 } }),
          ).toBe(true);
          expect(yield* approvals(diff)).toBe(true);
          const wrapped = {
            toolCallId: "call_3",
            kind: "execute",
            name: "call_mcp_tool",
            title: "MCP Tool room_diff",
            rawInput: {
              ServerName: "threadlines_room",
              ToolName: "room_diff",
              Arguments: { view: "status" },
            },
          } as const;
          expect(yield* approvals(wrapped)).toBe(true);
          expect(
            yield* approvals({
              ...wrapped,
              rawInput: { ...wrapped.rawInput, ServerName: "external" },
            }),
          ).toBe(false);
          expect(
            yield* approvals({
              ...wrapped,
              title: "MCP Tool room_ask",
              rawInput: { ...wrapped.rawInput, ToolName: "room_ask" },
            }),
          ).toBe(false);

          // A guessed component directory can be missing along with the file.
          for (const path of [
            join(checkout, "missing"),
            join(checkout, "DuplicateWarning", "index.tsx"),
            join(alias, "DuplicateWarning", "index.tsx"),
            join(file, "index.tsx"),
          ]) {
            expect(
              yield* approvals({ ...read, locations: [{ path }], rawInput: { Path: path } }),
            ).toBe(true);
          }
          for (const path of [
            executable,
            join(checkout, "link", "managed-cli"),
            join(checkout, "link", "missing"),
            join(alias, "link", "missing"),
            join(checkout, "dangling"),
            join(checkout, "dangling", "missing"),
            join(outside, "missing"),
            [checkout, "missing", "..", "..", "project-private", "managed-cli"].join(sep),
            "source.ts",
          ]) {
            expect(
              yield* approvals({ ...read, locations: [{ path }], rawInput: { Path: path } }),
            ).toBe(false);
          }
          expect(yield* approvals({ ...read, locations: [{ path: executable }] })).toBe(false);
          expect(yield* approvals({ ...read, kind: "edit" })).toBe(false);
          expect(yield* approvals({ ...read, name: "write_file" })).toBe(false);
          expect(yield* approvals({ ...read, rawInput: { Path: file, command: "run" } })).toBe(
            false,
          );
          expect(yield* approvals({ ...diff, kind: "execute" })).toBe(false);
          expect(yield* approvals({ ...diff, name: "invoke_subagent" })).toBe(false);
          expect(yield* approvals({ ...diff, title: "Run mcp_threadlines_room_room_ask" })).toBe(
            false,
          );
        }),
      ),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
