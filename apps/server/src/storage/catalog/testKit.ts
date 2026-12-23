// @effect-diagnostics nodeBuiltinImport:off
/** Stand-ins for the catalog's tests: a home folder, sizes, programs and a clearing. */
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

import type { FolderCleared, FolderClearing } from "../folderClearing.ts";
import type {
  ClearOutcome,
  Described,
  FolderSize,
  MeasuredSize,
  Sizes,
  StorageHost,
  StorageSource,
} from "./source.ts";
import type { RunTool, ToolOutput } from "./tools.ts";

export const GB = 1e9;

export const makeHome = Effect.acquireRelease(
  Effect.sync(() =>
    NodeFs.realpathSync.native(
      NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "storage-catalog-")),
    ),
  ),
  (home) => Effect.sync(() => NodeFs.rmSync(home, { recursive: true, force: true })),
);

export const hostAt = (
  home: string,
  platform: NodeJS.Platform = "darwin",
  env: StorageHost["env"] = {},
): StorageHost => ({ platform, home, env });

export const put = (file: string, text = "x") => {
  NodeFs.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFs.writeFileSync(file, text);
  return file;
};

export const folderSize = (path: string, gb: number | null): FolderSize => ({
  path,
  bytes: gb === null ? null : gb * GB,
  files: 1,
  unreadable: 0,
  exact: true,
});

export const size = (
  path: string,
  gb: number | null,
  more: Partial<MeasuredSize> = {},
): MeasuredSize => ({
  ...folderSize(path, gb),
  missing: false,
  children: [],
  folders: [],
  ...more,
});

/** Records what it was asked to delete, and deletes nothing. */
export const recordingClearing = (answer: (name: string) => FolderCleared = () => "cleared") => {
  const asked: string[] = [];
  const clearing: FolderClearing = {
    clear: ({ root, name }) =>
      Effect.sync(() => {
        asked.push(NodePath.join(root, name));
        return answer(name);
      }),
    recover: Effect.void,
  };
  return { asked, clearing };
};

/** Answers by the start of the command line. Null for a program that isn't there. */
export const fakeRun = (
  answers: Readonly<Record<string, string | null | ((line: string) => string | null)>>,
) => {
  const lines: string[] = [];
  const run: RunTool = (command, args) =>
    Effect.sync((): ToolOutput | null => {
      const line = [command, ...args].join(" ");
      lines.push(line);
      const known = Object.keys(answers)
        .filter((start) => line.startsWith(start))
        .sort((left, right) => right.length - left.length)[0];
      const answer = known === undefined ? null : answers[known]!;
      const text = typeof answer === "function" ? answer(line) : answer;
      return text === null ? null : { ok: true, stdout: text, stderr: "" };
    });
  return { lines, run };
};

export const describeSource = (
  source: StorageSource,
  sizes: Sizes = new Map(),
): Effect.Effect<Described> =>
  source.collect.pipe(Effect.map((collected) => collected.describe(sizes)));

/** When the scan behind these tests began. */
export const SCANNED_FROM_MS = 1_700_000_000_000;

export const clearSource = (
  source: StorageSource,
  itemId: string,
  sizes: Sizes = new Map(),
  partIds: ReadonlyArray<string> | null = null,
  /** What the row counted at the scan. Without it, what it counts now. */
  counted?: ReadonlyArray<string>,
): Effect.Effect<ClearOutcome | null> =>
  Effect.gen(function* () {
    const collected = yield* source.collect;
    const clear = collected.clear({
      itemId,
      partIds: partIds === null ? null : new Set(partIds),
      paths:
        counted ??
        collected.describe(sizes).items.find(({ item }) => item.id === itemId)?.paths ??
        [],
      sizes,
      scannedFromMs: SCANNED_FROM_MS,
      progress: () => Effect.void,
    });
    return clear === null ? null : yield* clear;
  });
