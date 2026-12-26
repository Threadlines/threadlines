// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import {
  CARGO,
  exists,
  git,
  makeFixture,
  makePause,
  OLD,
  PACKAGES,
  put,
  releases,
  SETUP,
  wait,
} from "./WorktreeBuildFiles.test-helper.ts";
import { holdWorktree } from "./worktreeGate.ts";

describe("starting work while a worktree is cleared", () => {
  it("makes a start wait and a manual removal queue, and none of them deadlock", async () => {
    const pause = makePause();
    const f = await makeFixture({ service: { rename: pause.rename } });
    const target = await f.add("topic", [...PACKAGES, ...CARGO]);
    const other = await f.add("other", CARGO, false);
    const events: string[] = [];
    const clear = f.clear(target).then((result) => {
      events.push("cleared");
      return result;
    });
    await pause.atRename;
    // What a turn, typing, a terminal and a check all do.
    const start = f.run(
      holdWorktree(
        NodePath.join(target, "app"),
        Effect.sync(() => events.push("started")),
      ),
    );
    const remove = f
      .run(f.driver.removeWorktree({ cwd: f.repo, path: other, force: true }))
      .then(() => events.push("removed"));
    const sweep = f.run(f.sweeper.sweepNow());
    await wait(200);
    expect(events).toEqual([]);
    pause.go();
    expect(await clear).toMatchObject({ status: "cleared" });
    await Promise.all([start, remove, sweep]);
    expect(events.toSorted()).toEqual(["cleared", "removed", "started"]);
    expect(await f.run(f.packages.missing(target))).not.toBeNull();
  });

  it("skips a worktree something is starting in", async () => {
    const f = await makeFixture();
    const target = await f.add("topic", CARGO);
    await f.run(
      holdWorktree(
        target,
        Effect.promise(async () => {
          expect(await f.clear(target)).toMatchObject({
            status: "skipped",
            reason: "Something is starting there.",
          });
        }),
      ),
    );
    expect(await exists(NodePath.join(target, "target/debug/app"))).toBe(true);
  });

  it.each([
    ["a build from outside", ["target/debug/new"], undefined, "Files changed during the check."],
    ["an edit deep inside", ["app/package.json"], undefined, "Files changed during the check."],
    ["nothing, but took too long", [], 500, "The repository was busy."],
  ] as const)(
    "checks again after waiting for the repository, which brought %s",
    async (_, written, permitWaitMs, reason) => {
      const f = await makeFixture({ service: permitWaitMs ? { permitWaitMs } : {} });
      const target = await f.add("topic", [...PACKAGES, ...CARGO]);
      let release!: () => void;
      let held!: () => void;
      const holding = new Promise<void>((resolve) => (held = resolve));
      const permit = f.run(
        f.driver.withWorktreeMutationPermit!(
          f.repo,
          Effect.promise(() => {
            held();
            return new Promise<void>((resolve) => releases.push((release = resolve)));
          }),
        ),
      );
      let enteredPermit!: () => void;
      const waitingForPermit = new Promise<void>((resolve) => (enteredPermit = resolve));
      f.hooks.onPermitRequest = () => enteredPermit();
      await holding;
      const clear = f.clear(target);
      await waitingForPermit;
      if (permitWaitMs) {
        await wait(permitWaitMs + 150);
      } else {
        for (const file of written) await NodeFs.writeFile(NodePath.join(target, file), "changed");
      }
      release();
      await permit;
      expect(await clear).toMatchObject({ status: "skipped", reason });
      expect(await exists(NodePath.join(target, "target/debug/app"))).toBe(true);
    },
  );

  it("stores a whole worktree before a turn comes in and restores it, without a deadlock", async () => {
    const f = await makeFixture({ settings: { worktreeStorageMode: "save-space" } });
    const target = await f.add("topic", [...PACKAGES, ...CARGO]);
    const other = await f.add("other", CARGO, false);
    const restore = holdWorktree(
      target,
      f.driver.restoreStoredWorktree!({
        cwd: f.repo,
        path: target,
        threadId: "topic",
        branch: "topic",
      }),
    );
    // Starts right after the last look at who uses the worktree.
    let turn: Promise<unknown> | undefined;
    let terminal: Promise<boolean> | undefined;
    f.hooks.whileClosed = () => {
      terminal ??= f.run(
        holdWorktree(
          target,
          Effect.promise(() => exists(NodePath.join(target, "node_modules"))),
        ),
      );
      turn ??= f.run(restore);
    };
    const [stored] = await Promise.all([
      f.run(f.sweeper.storeIdle({ paths: [target] })),
      f.run(f.driver.removeWorktree({ cwd: f.repo, path: other, force: true })),
    ]);
    expect(stored).toMatchObject({ removedCount: 1, skipped: [], failed: [] });
    // Neither started while the folder was on its way out.
    expect(await terminal).toBe(false);
    expect(await turn).toMatchObject({ clearedPackages: true });
    expect(await exists(NodePath.join(target, "README.md"))).toBe(true);
    expect(await exists(other)).toBe(false);
  });

  it("asks Windows before storing whether a program stands in the worktree", async () => {
    let inUse = true;
    const f = await makeFixture({
      service: {
        platform: "win32",
        rename: async (from, to) => {
          if (inUse) throw Object.assign(new Error("in use"), { code: "EPERM" });
          await NodeFs.rename(from, to);
        },
      },
    });
    const target = await f.add("topic", PACKAGES);
    expect(await f.run(f.sweeper.storeIdle({ paths: [target] }))).toMatchObject({
      removedCount: 0,
      skipped: [{ path: target, reason: "Worktree is still in use by a running program." }],
    });
    expect(await exists(NodePath.join(target, "README.md"))).toBe(true);
    expect(await exists(NodePath.join(target, "node_modules/a/index.js"))).toBe(true);
    inUse = false;
    expect(await f.run(f.sweeper.storeIdle({ paths: [target] }))).toMatchObject({
      removedCount: 1,
    });
    expect(await f.leftovers(target)).toEqual([]);
  });

  it("doesn't store a whole worktree something is starting in", async () => {
    const f = await makeFixture();
    const target = await f.add("topic", PACKAGES);
    await f.run(
      holdWorktree(
        NodePath.join(target, "app"),
        Effect.promise(async () => {
          expect(await f.run(f.sweeper.storeIdle({ paths: [target] }))).toMatchObject({
            removedCount: 0,
            skipped: [{ path: target, reason: expect.stringContaining("starting in it") }],
          });
        }),
      ),
    );
    expect(await exists(NodePath.join(target, "node_modules/a/index.js"))).toBe(true);
    expect(await f.run(f.sweeper.storeIdle({ paths: [target] }))).toMatchObject({
      removedCount: 1,
    });
  });
});

describe("clearing a worktree the user picked", () => {
  const MINUTE = 60_000;
  const touch = (target: string, name: string, ageMs: number) => {
    const at = new Date(Date.now() - ageMs);
    return NodeFs.utimes(NodePath.join(target, name), at, at);
  };

  it("needs no wait, and takes only the folders they were shown", async () => {
    const f = await makeFixture();
    const target = await f.add("topic", [...PACKAGES, ...CARGO]);
    Object.assign(f.threads.at(-1)!, { lastSeenAt: new Date().toISOString() });
    expect(await f.survey(target)).toMatchObject({ keptFor: "recent", folders: [] });
    const seen = await f.survey(target, true);
    expect(seen).toMatchObject({ keptFor: "recent", blocked: "Used in the last 7 days." });
    const [packages, build] = seen.folders.map(({ path }) => path) as [string, string];
    expect([packages, build]).toEqual(
      ["node_modules", "target"].map((name) => NodePath.join(target, name)),
    );
    expect(await f.clear(target)).toMatchObject({ status: "skipped" });
    expect(await f.clearPicked(target, Date.now(), [build])).toEqual({
      status: "cleared",
      path: target,
      folders: [build],
    });
    expect(await exists(NodePath.join(packages, "a/index.js"))).toBe(true);
    expect(git(target, "--no-optional-locks", "status", "--porcelain")).toBe("");
  });

  it("still leaves alone what is in use, changed, or not what they saw", async () => {
    const f = await makeFixture();
    const cases: Array<readonly [string, string, string | null]> = [];
    const add = async (
      name: string,
      reason: string,
      keptFor: string | null,
      change: (target: string) => unknown,
    ) => {
      const target = await f.add(name, [...PACKAGES, ...CARGO]);
      Object.assign(f.threads.at(-1)!, { lastSeenAt: new Date().toISOString() });
      await change(target);
      cases.push([target, reason, keptFor]);
    };
    const thread = (overrides: object) => () => void Object.assign(f.threads.at(-1)!, overrides);
    await add("untracked", "Uncommitted or untracked", "changes", (target) =>
      put(target, ["notes.md"]),
    );
    await add("pinned", "Still needed by", "use", thread({ pinnedAt: OLD.toISOString() }));
    await add(
      "running",
      "Still needed by",
      "use",
      thread({ session: { status: "ready", updatedAt: OLD.toISOString() } }),
    );
    // Its folder is elsewhere, and only its command says what it serves.
    await add("served", "In use by a running program.", "use", (target) => {
      f.hooks.commands = [`node ${NodePath.join(target, "node_modules/a/index.js")}`];
    });
    await add("building", "changed in the last 10 minutes", "recent", (target) =>
      touch(target, "target/debug/app", 2 * MINUTE),
    );
    await add("rebuilt", "Used since the scan.", "recent", (target) =>
      touch(target, "target/debug/app", 20 * MINUTE),
    );
    // Another thread took it over, and has not written anything yet.
    await add(
      "taken-over",
      "Used since the scan.",
      "recent",
      thread({ latestUserMessageAt: new Date(Date.now() - 20 * MINUTE).toISOString() }),
    );
    for (const [target, reason, keptFor] of cases) {
      expect((await f.survey(target, true)).keptFor, target).toBe(keptFor);
      expect(await f.clearPicked(target, Date.now() - 30 * MINUTE), target).toMatchObject({
        status: "skipped",
        reason: expect.stringContaining(reason),
      });
      expect(await exists(NodePath.join(target, "target/debug/app")), target).toBe(true);
      expect(await exists(NodePath.join(target, "node_modules/a/index.js")), target).toBe(true);
    }
    // What a kept one holds still counts toward the limit.
    expect((await f.survey(cases[0]![0], true)).folders).toHaveLength(2);
    f.hooks.commands = null;
    expect(await f.clearPicked(cases.at(-1)![0])).toMatchObject({
      status: "skipped",
      reason: "Could not check for running programs.",
    });
  }, 60_000);

  it("stops when a build writes between the check and the move", async () => {
    const f = await makeFixture();
    f.project.scripts = [SETUP];
    const target = await f.add("topic", CARGO);
    f.hooks.beforeMove = () => touch(target, "target/debug/app", 0);
    expect(await f.clearPicked(target)).toMatchObject({
      status: "skipped",
      reason: "Files changed during the check.",
    });
    expect(await exists(NodePath.join(target, "target/debug/app"))).toBe(true);
  });

  it("can wait for one day in place of seven", async () => {
    const f = await makeFixture();
    const target = await f.add("topic", CARGO);
    const use = (hours: number) =>
      Object.assign(f.threads.at(-1)!, {
        lastSeenAt: new Date(Date.now() - hours * 60 * MINUTE).toISOString(),
      });
    use(23);
    expect(await f.clearAfter(target, 1)).toMatchObject({
      status: "skipped",
      reason: "Used in the last 24 hours.",
    });
    use(25);
    expect(await f.clearAfter(target, 1)).toMatchObject({ status: "cleared" });
  });
});
