// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { readerCount, type ScanPoolOptions } from "./measure/pool.ts";
import type { FolderReader } from "./measure/reader.ts";
import type { MeasureRequest } from "./StorageMeasure.ts";
import { makeStorageMeasure } from "./StorageMeasureLive.ts";

const workerEntry = NodePath.resolve(import.meta.dirname, "../bin.ts");
const isWindows = process.platform === "win32";

let root = "";
let pids: number[] = [];

beforeEach(() => {
  root = NodeFs.realpathSync(
    NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "threadlines-measure-live-")),
  );
  pids = [];
});

afterEach(() => {
  NodeFs.rmSync(root, { recursive: true, force: true });
});

const request = (name: string): MeasureRequest => ({
  key: name,
  path: NodePath.join(root, name),
  count: "allocated",
});

function folderWith(name: string, files: number): MeasureRequest {
  NodeFs.mkdirSync(NodePath.join(root, name));
  for (let index = 0; index < files; index += 1) {
    NodeFs.writeFileSync(NodePath.join(root, name, `${index}`), "x".repeat(5_000));
  }
  return request(name);
}

function script(name: string, source: string): string {
  const path = NodePath.join(root, name);
  NodeFs.writeFileSync(path, source, { mode: 0o755 });
  return path;
}

const measureWith = (options: Partial<ScanPoolOptions>) =>
  makeStorageMeasure({
    workerEntry,
    onReader: (reader: FolderReader) => {
      if (reader.pid !== undefined) pids.push(reader.pid);
    },
    ...options,
  });

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 400 && !condition(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(condition()).toBe(true);
}

/** Answers like the real worker, except in folders named for what goes wrong. */
const oddWorker = () =>
  script(
    "odd-worker.mjs",
    `process.on("message", ({ id, path }) => {
      if (path.endsWith("crash")) process.exit(9);
      if (path.endsWith("hang")) { process.send({ type: "progress", id, files: 7 }); return; }
      const measured = { path, bytes: 1, files: 1, unreadable: 0, exact: true, missing: false, children: [], folders: [] };
      process.send({ type: "progress", id, files: 1 });
      process.send({ type: "measured", id, measured });
    });
    process.on("disconnect", () => process.exit(0));
    process.send({ type: "ready" });`,
  );

describe("StorageMeasureLive", () => {
  it("reads folders in the server's own worker process", async () => {
    const requests = [folderWith("a", 3), folderWith("b", 5), request("missing")];
    const seen: number[] = [];
    const measured = await Effect.runPromise(
      measureWith({}).measure(requests, (files) => Effect.sync(() => seen.push(files))),
    );
    expect([...measured.keys()].toSorted()).toEqual(["a", "b", "missing"]);
    expect(measured.get("a")).toMatchObject({ key: "a", files: 3, unreadable: 0, missing: false });
    expect(measured.get("a")?.bytes).toBeGreaterThan(0);
    expect(measured.get("b")?.files).toBe(5);
    expect(measured.get("missing")?.missing).toBe(true);
    expect(seen.at(-1)).toBe(8);
    expect(pids.length).toBeGreaterThan(0);
    expect(pids.filter(isAlive)).toEqual([]);
  }, 60_000);

  it("loses only the folder a worker crashed on", async () => {
    const names = ["a", "crash", "b", "c"];
    const measured = await Effect.runPromise(
      measureWith({ workerEntry: oddWorker(), readers: 1 }).measure(
        names.map(request),
        () => Effect.void,
      ),
    );
    expect(names.map((name) => measured.get(name)?.bytes)).toEqual([1, null, 1, 1]);
    expect(measured.get("crash")?.missing).toBe(false);
    expect(pids).toHaveLength(2);
  }, 30_000);

  it("gives up on a worker that stops answering", async () => {
    const measured = await Effect.runPromise(
      measureWith({ workerEntry: oddWorker(), readers: 1, limits: { silenceMs: 1_500 } }).measure(
        ["hang", "a"].map(request),
        () => Effect.void,
      ),
    );
    expect(measured.get("hang")?.bytes).toBeNull();
    expect(measured.get("a")?.bytes).toBe(1);
  }, 30_000);

  it("leaves no process behind when it is interrupted, and reports progress until then", async () => {
    const seen: number[] = [];
    const fiber = Effect.runFork(
      measureWith({ workerEntry: oddWorker(), readers: 2 }).measure(
        [
          { ...request("hang"), key: "one" },
          { ...request("hang"), key: "two" },
          { ...request("hang"), key: "three" },
        ],
        (files) => Effect.sync(() => seen.push(files)),
      ),
    );
    await until(() => seen.at(-1) === 14);
    expect(pids).toHaveLength(2);
    expect(pids.every(isAlive)).toBe(true);
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(pids.filter(isAlive)).toEqual([]);
    // Nothing starts after it either.
    expect(pids).toHaveLength(2);
  }, 30_000);

  it("fails when no worker can start", async () => {
    const outcome = await Effect.runPromise(
      measureWith({ workerEntry: NodePath.join(root, "not-there.mjs") })
        .measure([request("a")], () => Effect.void)
        .pipe(Effect.flip),
    );
    expect(outcome.message).toBe("Could not start reading folders.");
  }, 30_000);

  it("ends the worker when the server dies", async () => {
    const parent = NodeChildProcess.spawn(
      process.execPath,
      [
        "-e",
        `const worker = require("node:child_process").fork(${JSON.stringify(workerEntry)}, ["storage-scan-worker"], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
         worker.on("message", () => console.log(worker.pid));`,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    const pid = await new Promise<number>((resolve) => {
      parent.stdout.once("data", (chunk: Buffer) => resolve(Number(chunk.toString())));
    });
    expect(isAlive(pid)).toBe(true);
    parent.kill("SIGKILL");
    await until(() => !isAlive(pid));
  }, 60_000);

  // The helper is a Mac program, but what the server does about a bad one is not.
  describe.skipIf(isWindows)("with a helper that does not work", () => {
    const helpers: ReadonlyArray<readonly [string, () => string]> = [
      ["is missing", () => NodePath.join(root, "no-helper")],
      ["exits at once", () => script("helper", "#!/bin/sh\nexit 3\n")],
      ["prints rubbish", () => script("helper", "#!/bin/sh\necho 'hello there'\nexec sleep 60\n")],
      [
        "crashes on every folder",
        () => script("helper", '#!/bin/sh\necho \'{"type":"ready"}\'\nread line\nkill -SEGV $$\n'),
      ],
      [
        "answers with the wrong shape",
        () =>
          script(
            "helper",
            '#!/bin/sh\necho \'{"type":"ready"}\'\nread line\necho \'{"type":"measured","id":0,"measured":{"bytes":-5}}\'\nexec sleep 60\n',
          ),
      ],
      ["never says anything", () => script("helper", "#!/bin/sh\nexec sleep 60\n")],
    ];
    it.each(helpers)(
      "reads the folders itself when it %s",
      async (_, helper) => {
        const measured = await Effect.runPromise(
          measureWith({
            helperPath: helper(),
            workerEntry: oddWorker(),
            readers: 1,
            limits: { startMs: 3_000 },
          }).measure(["a", "b"].map(request), () => Effect.void),
        );
        expect(["a", "b"].map((name) => measured.get(name)?.bytes)).toEqual([1, 1]);
        expect(pids.filter(isAlive)).toEqual([]);
      },
      30_000,
    );
  });

  it("uses fewer workers on a small computer", () => {
    const gigabyte = 1024 ** 3;
    expect(readerCount(16, 64 * gigabyte)).toBe(4);
    expect(readerCount(4, 16 * gigabyte)).toBe(2);
    expect(readerCount(8, 4 * gigabyte)).toBe(2);
    expect(readerCount(1, gigabyte)).toBe(1);
  });

  it("finds the drive with the home folder", async () => {
    const drives = await Effect.runPromise(measureWith({}).drives);
    const main = drives.filter((drive) => drive.main);
    expect(main).toHaveLength(1);
    expect(main[0]!.totalBytes).toBeGreaterThan(main[0]!.freeBytes);
    expect(new Set(drives.map((drive) => drive.id)).size).toBe(drives.length);
  }, 30_000);
});
