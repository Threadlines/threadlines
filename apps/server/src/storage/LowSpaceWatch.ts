// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
/**
 * Warns when a drive that Threadlines or its agents write to runs low
 * (docs/design/storage-page.md, "Low disk warning"). Every reading of the free
 * space passes through `take`, and a loop reads it when nobody else does.
 *
 * @module storage/LowSpaceWatch
 */
import { randomUUID } from "node:crypto";
import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import type { StorageDrive, StorageLowSpace, StorageLowSpaceState } from "@threadlines/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { ServerConfig } from "../config.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ProcessRunner from "../processRunner.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { writeDurableFile } from "../vcs/clearedWorktrees.ts";
import { resolveActiveWorktreesDir } from "../vcs/worktreeRoots.ts";
import { makeRunTool, type RunTool } from "./catalog/tools.ts";
import {
  changeAlarm,
  LowSpaceAlarm,
  lowLevelOf,
  openAlarms,
  type Reading,
  takeReadings,
} from "./lowSpace.ts";
import { readDrives } from "./measure/drives.ts";
import { StorageMeasureError, type StorageMeasureShape } from "./StorageMeasure.ts";

/** After the start, when there is more urgent work. */
const FIRST_LOOK = "30 seconds";
const LOOK_EVERY = "5 minutes";
/** Which drives there are changes rarely, and asking Windows starts PowerShell. */
const DRIVE_LIST_KEPT_MS = 60 * 60_000;

/** Tells the phones that were not told yet. Returns those that need not be asked again. */
export type TellPhones = (
  warnings: ReadonlyArray<StorageLowSpace>,
  told: ReadonlySet<string>,
) => Effect.Effect<ReadonlyArray<string>>;

export interface LowSpaceWatchShape {
  /** Takes a reading of the free space, and marks the drives that are low. */
  readonly take: (
    drives: ReadonlyArray<StorageDrive>,
  ) => Effect.Effect<ReadonlyArray<StorageDrive>>;
  /** The warnings nobody has seen, now and after each change. */
  readonly changes: Stream.Stream<StorageLowSpaceState>;
  readonly markSeen: (ids: ReadonlyArray<string>) => Effect.Effect<void>;
  /** Looks every few minutes until the scope closes. */
  readonly start: (tellPhones: TellPhones) => Effect.Effect<void, never, Scope.Scope>;
}

export class LowSpaceWatch extends Context.Service<LowSpaceWatch, LowSpaceWatchShape>()(
  "threadlines/storage/LowSpaceWatch",
) {}

export interface LowSpaceWatchDeps {
  readonly platform: NodeJS.Platform;
  readonly drives: StorageMeasureShape["drives"];
  /** Where Threadlines and its agents write, besides the home folder. */
  readonly folders: Effect.Effect<ReadonlyArray<string>>;
  /** What the system would make available on a drive that looks low. Null: no better number. */
  readonly available: (drive: StorageDrive) => Effect.Effect<number | null>;
  /** Keeps the alarms over a restart. */
  readonly file: string;
}

const Saved = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(1), alarms: Schema.Array(LowSpaceAlarm) }),
);

/** Goes by the path alone: a network drive that is gone would never answer. */
function driveOf(
  path: string,
  drives: ReadonlyArray<StorageDrive>,
  platform: NodeJS.Platform,
): StorageDrive | undefined {
  if (platform === "win32") {
    const root = NodePath.win32.parse(path).root.toUpperCase();
    return drives.find((drive) => drive.id.toUpperCase() === root);
  }
  return drives
    .filter(({ id }) => id === "/" || path === id || path.startsWith(`${id}/`))
    .toSorted((left, right) => right.id.length - left.id.length)[0];
}

export const makeLowSpaceWatch = (deps: LowSpaceWatchDeps) =>
  Effect.gen(function* () {
    const lock = yield* Semaphore.make(1);
    const bell = yield* Queue.sliding<void>(1);
    const state = yield* SubscriptionRef.make<StorageLowSpaceState>({ warnings: [] });
    let alarms: ReadonlyArray<LowSpaceAlarm> | null = null;
    let drives: ReadonlyArray<StorageDrive> = [];
    let readings: ReadonlyArray<Reading> = [];
    /** A full drive may refuse to save them. Then every reading tries again. */
    let saved = true;

    const load = Effect.suspend(() =>
      alarms !== null
        ? Effect.succeed(alarms)
        : Effect.tryPromise(() => NodeFs.readFile(deps.file, "utf8")).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Saved)),
            Effect.map((contents) => contents.alarms),
            Effect.orElseSucceed((): ReadonlyArray<LowSpaceAlarm> => []),
            Effect.tap((loaded) => Effect.sync(() => (alarms = loaded))),
          ),
    );

    const open = () =>
      openAlarms(alarms ?? [], readings).flatMap(({ id, driveId, level }): StorageLowSpace[] => {
        const drive = drives.find((entry) => entry.id === driveId);
        return drive === undefined ? [] : [{ id, level, drive }];
      });

    const keep = (next: ReadonlyArray<LowSpaceAlarm>) =>
      Effect.gen(function* () {
        if (next !== alarms || !saved) {
          alarms = next;
          saved = yield* Effect.tryPromise(() =>
            writeDurableFile(deps.file, JSON.stringify({ version: 1, alarms: next })),
          ).pipe(
            Effect.as(true),
            Effect.catch((cause) =>
              Effect.logWarning("storage.low-space.not-saved", { cause }).pipe(Effect.as(false)),
            ),
          );
        }
        const before = yield* SubscriptionRef.get(state);
        const warnings = open();
        if (JSON.stringify(before.warnings) === JSON.stringify(warnings)) return;
        yield* SubscriptionRef.set(state, { warnings });
        const known = new Set(before.warnings.map(({ id }) => id));
        if (warnings.some(({ id }) => !known.has(id))) yield* Queue.offer(bell, undefined);
      });

    const take: LowSpaceWatchShape["take"] = (read) =>
      Effect.gen(function* () {
        const before = yield* load;
        const folders = yield* deps.folders;
        const watched = new Set(
          folders.flatMap((folder) => driveOf(folder, read, deps.platform)?.id ?? []),
        );
        const next: Reading[] = [];
        for (const drive of read) {
          if (!drive.main && drive.id !== "/" && !watched.has(drive.id)) continue;
          const looksLow =
            lowLevelOf(drive) !== null || before.some(({ driveId }) => driveId === drive.id);
          const available = looksLow ? yield* deps.available(drive) : null;
          next.push({ ...drive, freeBytes: Math.max(drive.freeBytes, available ?? 0) });
        }
        const levels = new Map(next.map((drive) => [drive.id, lowLevelOf(drive)]));
        readings = next;
        drives = read.map((drive) => {
          const low = levels.get(drive.id);
          return low ? { ...drive, low } : drive;
        });
        const marked = drives;
        yield* keep(takeReadings(before, next, randomUUID));
        return marked;
      }).pipe(lock.withPermits(1));

    const change = (ids: ReadonlyArray<string>, update: (alarm: LowSpaceAlarm) => LowSpaceAlarm) =>
      load.pipe(
        Effect.flatMap((before) =>
          keep(ids.reduce((current, id) => changeAlarm(current, id, update), before)),
        ),
        lock.withPermits(1),
      );

    const look = (tellPhones: TellPhones) =>
      Effect.gen(function* () {
        yield* deps.drives.pipe(Effect.flatMap(take));
        // Under the lock: while a change is being saved, only half of it is made.
        const { warnings, toldOfEach } = yield* Effect.gen(function* () {
          // What rang until now is in this look.
          yield* Queue.poll(bell);
          const { warnings } = yield* SubscriptionRef.get(state);
          const toldOfEach = (alarms ?? []).flatMap(({ id, told }) =>
            warnings.some((warning) => warning.id === id) ? [told] : [],
          );
          return { warnings, toldOfEach };
        }).pipe(lock.withPermits(1));
        if (warnings.length === 0) return;
        const ids = warnings.map(({ id }) => id);
        // One alert names every drive that is low, so it goes to a phone that misses any.
        const told = new Set(
          toldOfEach[0]?.filter((phone) => toldOfEach.every((phones) => phones.includes(phone))),
        );
        const more = yield* tellPhones(warnings, told);
        if (more.length === 0) return;
        yield* change(ids, (alarm) => ({
          ...alarm,
          told: [...new Set([...alarm.told, ...more])],
        }));
      }).pipe(
        Effect.catchCause((cause) => Effect.logWarning("storage.low-space.look-failed", { cause })),
      );

    return LowSpaceWatch.of({
      take,
      changes: SubscriptionRef.changes(state),
      markSeen: (ids) => change(ids, (alarm) => (alarm.seen ? alarm : { ...alarm, seen: true })),
      start: (tellPhones) =>
        Effect.sleep(FIRST_LOOK).pipe(
          Effect.andThen(
            look(tellPhones).pipe(
              Effect.andThen(Queue.take(bell).pipe(Effect.timeoutOption(LOOK_EVERY))),
              Effect.forever,
            ),
          ),
          Effect.forkScoped,
          Effect.asVoid,
        ),
    });
  });

/**
 * macOS counts what it can free by itself, such as old snapshots, as used.
 * This asks what it would make available, which Finder shows too. Only of the
 * start-up drive: macOS may ask the user before a program looks at another.
 */
const MAC_AVAILABLE_SCRIPT = `function run([path]) {
  ObjC.import("Foundation");
  const key = "NSURLVolumeAvailableCapacityForImportantUsageKey";
  const values = $.NSURL.fileURLWithPath(path).resourceValuesForKeysError([key], null);
  return String(ObjC.deepUnwrap(values)[key]);
}`;

export const macAvailable =
  (run: RunTool) =>
  (drive: Pick<StorageDrive, "id">): Effect.Effect<number | null> =>
    drive.id !== "/"
      ? Effect.succeed(null)
      : run("/usr/bin/osascript", ["-l", "JavaScript", "-e", MAC_AVAILABLE_SCRIPT, "/"]).pipe(
          Effect.map((output) => {
            const bytes = Number(output?.stdout.trim() || Number.NaN);
            return Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
          }),
        );

/** Folders that never answered, each of which keeps one of Node's few file threads busy. */
const MAX_UNANSWERED = 2;

/**
 * Follows links, so a project reached through one counts for the drive it is
 * really on. Asks once for each path, because a network drive that is gone
 * never answers. Until a path is known, it counts as it is written.
 */
export function makeRealPaths(realpath: (path: string) => Promise<string>, waitMs = 1_000) {
  const known = new Map<string, string>();
  const asked = new Set<string>();
  let unanswered = 0;
  return async (paths: ReadonlyArray<string>): Promise<ReadonlyArray<string>> => {
    for (const path of paths) {
      if (asked.has(path) || unanswered >= MAX_UNANSWERED) continue;
      asked.add(path);
      unanswered += 1;
      const answer = realpath(path)
        .then((real) => void known.set(path, real))
        .catch(() => undefined)
        .finally(() => {
          unanswered -= 1;
        });
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        answer,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitMs);
        }),
      ]);
      clearTimeout(timer);
    }
    return paths.map((path) => known.get(path) ?? path);
  };
}

export const LowSpaceWatchLive = Layer.effect(
  LowSpaceWatch,
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const settings = yield* ServerSettingsService;
    const snapshots = yield* ProjectionSnapshotQuery;
    const run = makeRunTool(yield* ProcessRunner.make());
    const worktrees = settings.getSettings.pipe(
      Effect.map(({ worktreesDirectory }) =>
        resolveActiveWorktreesDir(config.worktreesDir, worktreesDirectory),
      ),
      Effect.orElseSucceed(() => config.worktreesDir),
    );
    const projects = snapshots.getProjectCatalog().pipe(
      Effect.map((catalog) =>
        catalog.projects.flatMap((project) =>
          project.deletedAt === null ? [project.workspaceRoot] : [],
        ),
      ),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
    // Some can be where new ones no longer go.
    const threadFolders = (snapshots.listActiveThreadWorkspacePaths?.() ?? Effect.succeed([])).pipe(
      Effect.map((paths) => [...new Set(paths.map((path) => NodePath.dirname(path)))]),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
    const system = process.platform === "win32" ? (process.env.SystemRoot ?? "C:\\") : "/";
    const realPaths = makeRealPaths((path) => NodeFs.realpath(path));
    return yield* makeLowSpaceWatch({
      platform: process.platform,
      drives: Effect.tryPromise({
        try: () => readDrives(NodeOs.homedir(), DRIVE_LIST_KEPT_MS),
        catch: () => new StorageMeasureError({ message: "Could not read this computer's drives." }),
      }),
      folders: Effect.all([worktrees, projects, threadFolders]).pipe(
        Effect.flatMap(([active, roots, inUse]) =>
          Effect.promise(() =>
            realPaths([system, config.stateDir, config.worktreesDir, active, ...inUse, ...roots]),
          ),
        ),
      ),
      available: process.platform === "darwin" ? macAvailable(run) : () => Effect.succeed(null),
      file: NodePath.join(config.stateDir, "storage", "low-space.json"),
    });
  }),
);
