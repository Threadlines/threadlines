// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { resolveWindowsSystemExecutable } from "@threadlines/shared/shell";
import * as Effect from "effect/Effect";

import { dockerSource, parseDockerSize, parseDockerUsage, parseReclaimed } from "./docker.ts";
import { pnpmStoreSource } from "./pnpmStore.ts";
import { type AskPowerShell, recycleBinSource } from "./recycleBin.ts";
import {
  clearSource,
  describeSource,
  fakeRun,
  GB,
  hostAt,
  makeHome,
  put,
  size,
} from "./testKit.ts";

const USAGE = [
  '{"Active":"2","Reclaimable":"12.5GB (80%)","Size":"15GB","TotalCount":"9","Type":"Images"}',
  '{"Active":"1","Reclaimable":"1MB (1%)","Size":"100MB","TotalCount":"3","Type":"Containers"}',
  '{"Active":"1","Reclaimable":"4GB (90%)","Size":"5GB","TotalCount":"2","Type":"Local Volumes"}',
  '{"Active":"0","Reclaimable":"3.25GB","Size":"3.25GB","TotalCount":"44","Type":"Build Cache"}',
].join("\n");
const CONTEXT = "docker context inspect";
const noAnswer: AskPowerShell = () => Effect.succeed(null);

describe("Docker", () => {
  it("reads its sizes", () => {
    assert.strictEqual(parseDockerSize("12.5GB (80%)"), 12.5 * GB);
    assert.strictEqual(parseDockerSize("941.2kB"), 941_200);
    assert.strictEqual(parseDockerSize("0B"), 0);
    assert.isNull(parseDockerSize("N/A"));
    assert.deepStrictEqual(parseDockerUsage(USAGE), {
      total: 23.35 * GB,
      images: 12.5 * GB,
      buildCache: 3.25 * GB,
    });
    assert.isNull(parseDockerUsage("Cannot connect to the Docker daemon"));
    assert.strictEqual(
      parseReclaimed("Deleted Images:\nuntagged: a\n\nTotal reclaimed space: 1.2GB\n"),
      1.2 * GB,
    );
    assert.strictEqual(parseReclaimed("ID  RECLAIMABLE\nabc true\nTotal:\t2.5GB\n"), 2.5 * GB);
  });

  it.effect("offers images and build cache, never volumes or containers", () =>
    Effect.gen(function* () {
      const { lines, run } = fakeRun({
        [CONTEXT]: "unix:///Users/me/.docker/run/docker.sock\n",
        "docker system df": USAGE,
        "docker image prune": "Total reclaimed space: 12GB",
        "docker builder prune": "Total:\t3GB",
      });
      const source = dockerSource({ host: hostAt("/Users/me"), run, ask: noAnswer });
      const { items } = yield* describeSource(source);
      assert.deepStrictEqual(
        items.map(({ item }) => [item.id, item.bytes, item.parts.map(({ id }) => id)]),
        [["docker:clear", 15.75 * GB, ["images", "build-cache"]]],
      );

      lines.length = 0;
      const outcome = yield* clearSource(source, "docker:clear", new Map(), ["build-cache"]);
      assert.deepStrictEqual(outcome, {
        status: "done",
        freedBytes: 3 * GB,
        clearedPartIds: ["build-cache"],
      });
      assert.deepStrictEqual(
        lines.filter((line) => line.includes("prune")),
        ["docker builder prune --all --force"],
      );
      yield* clearSource(source, "docker:clear");
      assert.isFalse(lines.some((line) => /volume|container|system prune/u.test(line)));
    }),
  );

  it.effect("never turns Start into a clear", () =>
    Effect.gen(function* () {
      // Docker came up between the scan and the click.
      const { lines, run } = fakeRun({ [CONTEXT]: "unix:///x", "docker system df": USAGE });
      const outcome = yield* clearSource(
        dockerSource({ host: hostAt("/Users/me"), run, ask: noAnswer }),
        "docker:start",
      );
      assert.deepStrictEqual(outcome, { status: "done", freedBytes: 0, refresh: true });
      assert.isFalse(lines.some((line) => line.includes("prune")));
    }),
  );

  it.effect("starts Docker that Windows installed for one user only", () =>
    Effect.gen(function* () {
      const home = yield* makeHome;
      const local = NodePath.join(home, "local");
      const app = put(NodePath.join(local, "Programs", "DockerDesktop", "Docker Desktop.exe"));
      const program = NodePath.join(NodePath.dirname(app), "resources", "bin", "docker.exe");
      // Installed, not on the PATH, and not running.
      const { lines, run } = fakeRun({
        [`${program} context inspect`]: "npipe:////./pipe/dockerDesktopLinuxEngine",
      });
      const source = dockerSource({
        // This computer may have it for all users.
        host: hostAt(home, "win32", {
          LOCALAPPDATA: local,
          ProgramFiles: NodePath.join(home, "programs"),
        }),
        run,
        ask: noAnswer,
      });
      const { items } = yield* describeSource(source);
      assert.deepStrictEqual(
        items.map(({ item }) => [item.id, item.action?.label]),
        [["docker:start", "Start"]],
      );
      yield* clearSource(source, "docker:start");
      assert.include(lines, `cmd.exe /d /s /c start  ${app}`);
    }),
  );

  it.effect("finds its disk where Windows has it, and does not call that file cleared", () =>
    Effect.gen(function* () {
      const home = yield* makeHome;
      const usual = NodePath.join(home, "local", "Docker", "wsl");
      NodeFs.mkdirSync(usual, { recursive: true });
      const { run } = fakeRun({
        [CONTEXT]: "npipe:////./pipe/dockerDesktopLinuxEngine",
        "docker system df": USAGE,
        "docker image prune": "Total reclaimed space: 12GB",
        "docker builder prune": "Total:\t3GB",
      });
      const at = (ask: AskPowerShell) =>
        dockerSource({
          host: hostAt(home, "win32", { LOCALAPPDATA: NodePath.join(home, "local") }),
          run,
          ask,
        });
      const pathOf = (ask: AskPowerShell) =>
        at(ask).collect.pipe(Effect.map(({ requests }) => requests[0]?.path));
      assert.strictEqual(yield* pathOf(noAnswer), usual);
      assert.strictEqual(yield* pathOf(() => Effect.succeed("E:\\gone\\wsl\\main\r\n")), usual);

      const outcome = yield* clearSource(
        at(noAnswer),
        "docker:clear",
        new Map([["docker:disk", size(usual, 107.4)]]),
      );
      assert.strictEqual(outcome?.freedBytes, 0);
      assert.strictEqual(
        outcome?.message,
        "Cleared 15.0 GB inside Docker. Its disk file stays at 107.4 GB, and Docker reuses that space.",
      );
    }),
  );

  it.effect("leaves another computer's Docker alone", () =>
    Effect.gen(function* () {
      const { lines, run } = fakeRun({
        [CONTEXT]: "ssh://me@server",
        "docker system df": USAGE,
      });
      const far = dockerSource({ host: hostAt("/Users/me"), run, ask: noAnswer });
      assert.deepStrictEqual((yield* describeSource(far)).items, []);
      assert.isNull(yield* clearSource(far, "docker:clear"));
      const byVariable = dockerSource({
        host: hostAt("/Users/me", "darwin", { DOCKER_HOST: "tcp://10.0.0.2:2375" }),
        run,
        ask: noAnswer,
      });
      assert.deepStrictEqual((yield* describeSource(byVariable)).items, []);
      assert.isTrue(lines.every((line) => line.includes("context inspect")));
    }),
  );
});

describe("pnpm's store", () => {
  const setUp = (platform: NodeJS.Platform, commands: ReadonlyArray<string> = []) =>
    Effect.gen(function* () {
      const home = yield* makeHome;
      const store = NodePath.join(home, "store-home", "store");
      NodeFs.mkdirSync(NodePath.join(store, "v11"), { recursive: true });
      const { lines, run } = fakeRun({
        "pnpm store path": `${NodePath.join(store, "v11")}\n`,
        "pnpm store prune": "Removed 12 packages",
      });
      const source = pnpmStoreSource({
        host: hostAt(home, platform, { PNPM_HOME: NodePath.join(home, "store-home") }),
        run,
        processes: Effect.succeed(commands.map((command) => ({ pid: 10, ppid: 1, command }))),
      });
      const sizes = new Map([
        ["pnpm-store:held", size(store, 30)],
        ["pnpm-store:unused", size(store, 12)],
      ]);
      return { home, lines, run, source, sizes };
    });

  it.effect("offers what no project links to", () =>
    Effect.gen(function* () {
      const { lines, source, sizes } = yield* setUp("win32");
      const described = yield* describeSource(source, sizes);
      assert.deepStrictEqual(
        described.lines.map(({ title, bytes }) => [title, bytes]),
        [
          ["pnpm packages your projects use", 18 * GB],
          ["pnpm packages nothing uses", 12 * GB],
        ],
      );
      assert.strictEqual(described.items[0]?.item.bytes, 12 * GB);
      assert.deepStrictEqual(yield* clearSource(source, "pnpm-store", sizes), {
        status: "done",
        freedBytes: 12 * GB,
      });
      assert.strictEqual(lines.at(-1), "pnpm store prune");
    }),
  );

  it.effect("only shows it on the Mac, where worktrees are clones of it", () =>
    Effect.gen(function* () {
      const { lines, source, sizes } = yield* setUp("darwin");
      const described = yield* describeSource(source, sizes);
      assert.deepStrictEqual(described.items, []);
      assert.strictEqual(described.lines[0]?.bytes, 30 * GB);
      assert.isNull(yield* clearSource(source, "pnpm-store", sizes));
      assert.deepStrictEqual(lines, []);
    }),
  );

  it.effect("does not prune while pnpm runs, or a store the page did not measure", () =>
    Effect.gen(function* () {
      const busy = yield* setUp("win32", ["pnpm install"]);
      assert.strictEqual(
        (yield* clearSource(busy.source, "pnpm-store", busy.sizes))?.message,
        "pnpm is running. Try again once it stops.",
      );
      const { home, sizes } = yield* setUp("win32");
      const other = NodePath.join(home, "other", "v11");
      NodeFs.mkdirSync(other, { recursive: true });
      const { lines, run } = fakeRun({ "pnpm store path": other, "pnpm store prune": "" });
      const moved = pnpmStoreSource({
        host: hostAt(home, "win32", { PNPM_HOME: NodePath.join(home, "store-home") }),
        run,
        processes: Effect.succeed([]),
      });
      assert.strictEqual((yield* clearSource(moved, "pnpm-store", sizes))?.status, "skipped");
      assert.deepStrictEqual(lines, ["pnpm store path"]);
    }),
  );
});

describe("the Recycle Bin", () => {
  it.effect("is this user's, on the drive of the report", () =>
    Effect.gen(function* () {
      const asked: string[] = [];
      const ask: AskPowerShell = (script) =>
        Effect.sync(() => {
          asked.push(script);
          return "S-1-5-21-1-2-3-1001\r\n";
        });
      const { lines, run } = fakeRun({
        [resolveWindowsSystemExecutable("WindowsPowerShell")]: "OK\r\n",
      });
      const source = recycleBinSource({ host: hostAt("C:\\Users\\me", "win32"), ask, run });
      const { requests } = yield* source.collect;
      assert.deepStrictEqual(
        requests.map(({ path }) => path),
        ["C:\\$Recycle.Bin\\S-1-5-21-1-2-3-1001"],
      );
      const sizes = new Map([["recycle-bin", size("bin", 8)]]);
      assert.strictEqual(
        (yield* describeSource(source, sizes)).items[0]?.item.action?.confirm?.title,
        "Empty the Recycle Bin on C:?",
      );
      assert.deepStrictEqual(yield* clearSource(source, "recycle-bin", sizes), {
        status: "done",
        freedBytes: 8 * GB,
      });
      assert.include(lines[0], "Clear-RecycleBin -DriveLetter C -Force");
      assert.isFalse(asked.some((script) => script.includes("Clear-")));
    }),
  );

  it.effect("is not looked for on the Mac", () =>
    Effect.gen(function* () {
      const source = recycleBinSource({
        host: hostAt("/Users/me"),
        ask: () => assert.fail("asked"),
        run: () => assert.fail("ran"),
      });
      assert.deepStrictEqual((yield* source.collect).requests, []);
    }),
  );
});
