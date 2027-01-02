// @effect-diagnostics nodeBuiltinImport:off
/**
 * Keeps the packages and build files of all worktrees together under the size
 * the user set (docs/design/storage-page.md, "Kept worktrees and a size limit").
 * The hourly sweep asks it to.
 *
 * @module storage/BuildFilesLimit
 */
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import type { GitCommandError } from "@threadlines/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ServerConfig } from "../config.ts";
import { runWindowsPowerShellQuery } from "../preview/windowsPowerShellWorker.ts";
import * as ProcessRunner from "../processRunner.ts";
import { AnalyticsService } from "../telemetry/Services/AnalyticsService.ts";
import { writeDurableFile } from "../vcs/clearedWorktrees.ts";
import {
  WorktreeBuildFiles,
  type WorktreeBuildFilesShape,
  type WorktreeBuildFilesSurvey,
} from "../vcs/WorktreeBuildFiles.ts";
import { makeRunTool } from "./catalog/tools.ts";
import { onBattery } from "./onBattery.ts";
import {
  StorageMeasure,
  type StorageMeasureError,
  type StorageMeasureShape,
} from "./StorageMeasure.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Never one used today, however far over the limit it is. */
const IDLE_DAYS = 1;
/**
 * One that was set up again keeps its files for a week, as without a limit.
 * Else a thread used every other day would install its packages each time.
 */
const REST_AFTER_CLEAR_MS = 7 * DAY_MS;
/** One that could not be cleared must not hold up the others every hour. */
const REST_AFTER_SKIP_MS = DAY_MS;
/** A size from longer ago is read again, although nobody used the worktree since. */
const SIZE_LASTS_MS = DAY_MS;
/** Before anything goes, no size may be older than this. */
const SIZE_LASTS_TO_CLEAR_MS = 6 * HOUR_MS;

export interface BuildFilesLimitShape {
  /** Clears the ones used longest ago until the rest fits. Returns how many it cleared. */
  readonly apply: (input: {
    /** Every worktree, from `WorktreeBuildFiles.survey` without `kept`. */
    readonly listed: ReadonlyArray<WorktreeBuildFilesSurvey>;
    /** Those that lost files since they were listed. */
    readonly cleared: ReadonlySet<string>;
    /** Asked again before each one. Null: there is no limit, or it is no time to work. */
    readonly limitBytes: Effect.Effect<number | null>;
  }) => Effect.Effect<number, GitCommandError | StorageMeasureError>;
}

export class BuildFilesLimit extends Context.Service<BuildFilesLimit, BuildFilesLimitShape>()(
  "threadlines/storage/BuildFilesLimit",
) {}

/** Worktrees to leave alone, by path, until this time in epoch ms. */
const Resting = Schema.Record(Schema.String, Schema.Number);
const decodeResting = Schema.decodeUnknownSync(Schema.fromJsonString(Resting));

interface Known {
  readonly tree: WorktreeBuildFilesSurvey;
  /** `lastUsedMs` as listed, which tells whether it was used since. */
  readonly listedUseMs: number;
  readonly atMs: number;
  readonly bytes: number;
  readonly exact: boolean;
}

export const makeBuildFilesLimit = (deps: {
  readonly buildFiles: Pick<WorktreeBuildFilesShape, "survey" | "clear">;
  readonly measure: StorageMeasureShape["measure"];
  readonly onBattery: Effect.Effect<boolean>;
  readonly exists: (path: string) => Effect.Effect<boolean>;
  /** Keeps `Resting` over a restart. */
  readonly restingFile: string;
  /** Hears what one run cleared, for the anonymous counts. */
  readonly onCleared?: (cleared: {
    readonly worktreeCount: number;
    readonly freedBytes: number;
  }) => Effect.Effect<void>;
}): BuildFilesLimitShape => {
  const known = new Map<string, Known>();

  const readResting = Effect.promise(async () => {
    try {
      return new Map(
        Object.entries(decodeResting(await NodeFs.readFile(deps.restingFile, "utf8"))),
      );
    } catch {
      return new Map<string, number>();
    }
  });
  /** False when it could not be saved: the same worktree might go again tomorrow. */
  const rest = (resting: Map<string, number>, path: string, untilMs: number, nowMs: number) =>
    Effect.suspend(() => {
      resting.set(path, untilMs);
      const current = Object.fromEntries([...resting].filter(([, until]) => until > nowMs));
      return Effect.tryPromise(() => writeDurableFile(deps.restingFile, JSON.stringify(current)));
    }).pipe(
      Effect.as(true),
      Effect.catch((cause) =>
        Effect.logWarning("storage.build-files-limit.not-saved", { cause }).pipe(Effect.as(false)),
      ),
    );

  /** Looks inside these worktrees and measures what could go, kept ones included. */
  const look = (listed: ReadonlyArray<WorktreeBuildFilesSurvey>) =>
    Effect.gen(function* () {
      if (listed.length === 0) return;
      const atMs = yield* Clock.currentTimeMillis;
      const trees = yield* deps.buildFiles.survey({
        kept: true,
        only: new Set(listed.map((tree) => tree.path)),
      });
      const sizes = yield* deps.measure(
        trees.flatMap((tree) =>
          tree.folders.map(({ path }) => ({ key: path, path, count: "freed" as const })),
        ),
        () => Effect.void,
      );
      const found = new Map(trees.map((tree) => [tree.path, tree]));
      for (const { path, lastUsedMs } of listed) {
        const tree = found.get(path);
        if (tree === undefined) {
          known.delete(path);
          continue;
        }
        const folders = tree.folders.map((folder) => sizes.get(folder.path));
        known.set(path, {
          tree,
          listedUseMs: lastUsedMs,
          atMs,
          bytes: folders.reduce((sum, size) => sum + (size?.bytes ?? 0), 0),
          exact: folders.every((size) => size?.exact !== false),
        });
      }
    });

  const apply: BuildFilesLimitShape["apply"] = ({ listed, cleared, limitBytes }) =>
    Effect.gen(function* () {
      const limit = yield* limitBytes;
      if (limit === null || (yield* deps.onBattery)) return 0;
      const nowMs = yield* Clock.currentTimeMillis;
      const paths = new Set(listed.map((tree) => tree.path));
      for (const path of known.keys())
        if (!paths.has(path) || cleared.has(path)) known.delete(path);
      const olderThan = (ageMs: number) =>
        listed.filter((tree) => {
          const before = known.get(tree.path);
          return (
            before === undefined ||
            before.listedUseMs !== tree.lastUsedMs ||
            nowMs - before.atMs >= ageMs
          );
        });
      const total = () => [...known.values()].reduce((sum, { bytes }) => sum + bytes, 0);
      const resting = yield* readResting;
      const candidates = () =>
        [...known.values()]
          .filter(
            ({ tree, bytes }) =>
              bytes > 0 &&
              (tree.blocked === null || tree.keptFor === "recent") &&
              nowMs - tree.lastUsedMs >= IDLE_DAYS * DAY_MS &&
              (resting.get(tree.path) ?? 0) <= nowMs,
          )
          .toSorted((left, right) => left.tree.lastUsedMs - right.tree.lastUsedMs);

      yield* look(olderThan(SIZE_LASTS_MS));
      if (total() <= limit || candidates().length === 0) return 0;
      // Nobody tells when the user or a tool deleted some of them.
      for (const [path, { tree }] of known) {
        const there = yield* Effect.forEach(tree.folders, (folder) => deps.exists(folder.path));
        if (there.includes(false)) known.delete(path);
      }
      yield* look(olderThan(SIZE_LASTS_TO_CLEAR_MS));
      if ([...known.values()].some(({ exact }) => !exact)) {
        // They share space with other files, so there may be far less than it seems.
        yield* Effect.logInfo("storage.build-files-limit.not-exact");
        return 0;
      }

      let count = 0;
      let freedBytes = 0;
      for (const { tree } of candidates()) {
        // Read again each time, because one clear can take a while.
        const current = yield* limitBytes;
        if (current === null || total() <= current || (yield* deps.onBattery)) break;
        // Noted first, or a restart partway would let the same one go again tomorrow.
        const at = yield* Clock.currentTimeMillis;
        if (!(yield* rest(resting, tree.path, at + REST_AFTER_CLEAR_MS, at))) break;
        const before = known.get(tree.path)?.bytes ?? 0;
        const result = yield* deps.buildFiles.clear({
          path: tree.path,
          kinds: ["packages", "build"],
          idleDays: IDLE_DAYS,
        });
        if (result.status === "cleared") known.delete(tree.path);
        // Part of it can be gone, or none.
        if (result.status === "failed")
          yield* look(listed.filter(({ path }) => path === tree.path));
        const left = known.get(tree.path)?.bytes ?? 0;
        if (left < before) {
          count += 1;
          freedBytes += before - left;
          yield* Effect.logInfo("storage.build-files-limit.cleared", result);
          continue;
        }
        const until = (yield* Clock.currentTimeMillis) + REST_AFTER_SKIP_MS;
        if (!(yield* rest(resting, tree.path, until, at))) break;
      }
      if (count > 0 && deps.onCleared) yield* deps.onCleared({ worktreeCount: count, freedBytes });
      return count;
    }).pipe(Effect.withSpan("BuildFilesLimit.apply"));

  return { apply };
};

export const BuildFilesLimitLive = Layer.effect(
  BuildFilesLimit,
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig;
    const { measure } = yield* StorageMeasure;
    const analytics = yield* Effect.serviceOption(AnalyticsService);
    return makeBuildFilesLimit({
      buildFiles: yield* WorktreeBuildFiles,
      measure,
      onBattery: onBattery({
        platform: process.platform,
        run: makeRunTool(yield* ProcessRunner.make()),
        ask: (script, timeoutMs) =>
          Effect.promise(() => runWindowsPowerShellQuery(script, timeoutMs).catch(() => null)),
      }),
      exists: (path) =>
        Effect.promise(() =>
          NodeFs.lstat(path).then(
            () => true,
            () => false,
          ),
        ),
      restingFile: NodePath.join(stateDir, "storage", "limit.json"),
      onCleared: ({ worktreeCount, freedBytes }) =>
        Option.isNone(analytics)
          ? Effect.void
          : analytics.value.record("storage.limit.cleared", {
              worktreeCount,
              freedMegabytes: Math.round(freedBytes / 1_000_000),
            }),
    });
  }),
);
