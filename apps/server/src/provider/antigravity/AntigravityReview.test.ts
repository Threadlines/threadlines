// @effect-diagnostics nodeBuiltinImport:off
import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
          'read value < "$1" && test "$value" = check || exit 1; echo ok > "$2/out" || exit 2; (echo no > "$1") && exit 3; /usr/bin/true && exit 4; exit 0',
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
    const home = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const spawn = yield* makeAntigravityReview({
            executable: process.execPath,
            checkout: root,
            profileDir: root,
            signIn: { method: "oauth-personal", project: "", location: "", key: "" },
            usage: undefined,
          });
          expect(spawn.inheritEnv).toBe(false);
          expect(spawn.env.HOME).not.toBe(root);
          expect(spawn.args).toContain("--include-default-customizations=false");
          expect(spawn.cwd).toBe(join(spawn.env.HOME!, "review"));
          expect(yield* Effect.promise(() => fs.readdir(spawn.cwd))).toEqual([]);
          const profile = spawn.env.GEMINI_HOME!;
          expect(
            yield* Effect.promise(() => fs.readFile(antigravityTokenPath(profile), "utf8")),
          ).toBe("dummy-sign-in");
          expect(yield* Effect.promise(() => fs.readdir(profile))).not.toContain("settings.json");
          return spawn.env.HOME!;
        }),
      ),
    );
    await expect(fs.stat(home)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(token, "utf8")).toBe("dummy-sign-in");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
