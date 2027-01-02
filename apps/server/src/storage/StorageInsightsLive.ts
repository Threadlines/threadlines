// @effect-diagnostics nodeBuiltinImport:off
/** Wires the Storage page to this computer: its folders, tools, threads and settings. */
import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { StorageError } from "@threadlines/contracts";
import { normalizeFilesystemPathForComparison } from "@threadlines/shared/path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ChildProcessSpawner } from "effect/process";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import { DeviceService } from "../device/DeviceService.ts";
import { readAllProcessRows } from "../diagnostics/ProcessDiagnostics.ts";
import { PictureMove, PictureMoveLive } from "../pictures/PictureMove.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { runWindowsPowerShellQuery } from "../preview/windowsPowerShellWorker.ts";
import * as ProcessRunner from "../processRunner.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { AnalyticsService } from "../telemetry/Services/AnalyticsService.ts";
import { WorktreeAutoCleanupSweeper } from "../vcs/WorktreeAutoCleanupSweeper.ts";
import { WorktreeBuildFiles } from "../vcs/WorktreeBuildFiles.ts";
import { resolveActiveWorktreesDir } from "../vcs/worktreeRoots.ts";
import { androidSource, deviceKey } from "./catalog/android.ts";
import {
  cacheFolderSource,
  DOWNLOAD_CACHES,
  TEST_BROWSERS,
  XCODE_DEVICE_FILES,
} from "./catalog/cacheFolders.ts";
import { dockerSource } from "./catalog/docker.ts";
import { placesSource } from "./catalog/places.ts";
import { pnpmStoreSource } from "./catalog/pnpmStore.ts";
import { type AskPowerShell, recycleBinSource } from "./catalog/recycleBin.ts";
import { simulatorSource } from "./catalog/simulators.ts";
import type { StorageHost } from "./catalog/source.ts";
import { makeRunTool } from "./catalog/tools.ts";
import { worktreeSource } from "./catalog/worktrees.ts";
import { isFitForWorktrees, offerFor, prepareFolder, roomierDrives } from "./driveOffer.ts";
import { makeFolderClearing } from "./folderClearing.ts";
import { LowSpaceWatch } from "./LowSpaceWatch.ts";
import { onBattery } from "./onBattery.ts";
import { makeRemoveWorker } from "./removeWorker.ts";
import { makeSavedState } from "./savedState.ts";
import { StorageInsights } from "./StorageInsights.ts";
import { makeStorageJobs } from "./storageJobs.ts";
import { StorageMeasure } from "./StorageMeasure.ts";

const make = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const settings = yield* ServerSettingsService;
  const snapshots = yield* ProjectionSnapshotQuery;
  const measure = yield* StorageMeasure;
  const lowSpace = yield* LowSpaceWatch;
  const buildFiles = yield* WorktreeBuildFiles;
  const sweeper = yield* WorktreeAutoCleanupSweeper;
  const devices = yield* DeviceService;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const host: StorageHost = {
    platform: process.platform,
    home: NodeOs.homedir(),
    env: process.env,
  };
  const folder = NodePath.join(config.stateDir, "storage");
  const run = makeRunTool(yield* ProcessRunner.make());
  const ask: AskPowerShell = (script, timeoutMs) =>
    Effect.promise(() => runWindowsPowerShellQuery(script, timeoutMs).catch(() => null));
  // Started from anywhere, such as an emulator opened from Android Studio.
  const processes = readAllProcessRows().pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.orElseSucceed(() => null),
  );

  const threads = Effect.gen(function* () {
    const [live, archived] = yield* Effect.all([
      snapshots.getShellSnapshot({ includeRepositoryIdentities: false }),
      snapshots.getArchivedShellSnapshot({ includeRepositoryIdentities: false }),
    ]);
    return { live, archived };
  });
  const activeWorktreesDir = settings.getSettings.pipe(
    Effect.map(({ worktreesDirectory }) =>
      resolveActiveWorktreesDir(config.worktreesDir, worktreesDirectory),
    ),
    Effect.orElseSucceed(() => config.worktreesDir),
  );
  const worktreeRoots = activeWorktreesDir.pipe(
    Effect.map((active) => ({
      standard: config.worktreesDir,
      all: [...new Set([config.worktreesDir, active])],
    })),
  );
  const clearing = makeFolderClearing({
    notesDir: NodePath.join(folder, "clearing"),
    remove: yield* makeRemoveWorker,
    keep: Effect.all([threads, activeWorktreesDir]).pipe(
      Effect.map(([{ live, archived }, worktrees]) => [
        host.home,
        config.baseDir,
        config.stateDir,
        config.worktreesDir,
        worktrees,
        ...[...live.projects, ...archived.projects].map((project) => project.workspaceRoot),
        ...live.threads.flatMap((thread) => thread.worktreePath ?? []),
      ]),
      Effect.orElseSucceed(() => null),
    ),
  });

  /** Paths only archived threads have. A path any live thread has is not among them. */
  const archivedOnlyPaths = threads.pipe(
    Effect.map(({ live, archived }) => {
      const used = new Set(
        live.threads
          .flatMap((thread) => [thread.worktreePath, thread.effectiveCwd])
          .flatMap((path) => (path ? [normalizeFilesystemPathForComparison(path)] : [])),
      );
      return archived.threads.flatMap((thread) =>
        thread.worktreePath && !used.has(normalizeFilesystemPathForComparison(thread.worktreePath))
          ? [thread.worktreePath]
          : [],
      );
    }),
  );

  const claimedDevices = devices.state.pipe(
    Effect.map((state) => {
      const ids = new Set([
        ...state.sessions.map((session) => session.deviceId.toUpperCase()),
        ...state.bootingDevices.map((device) => device.id.toUpperCase()),
      ]);
      const names = [...state.devices, ...state.bootingDevices]
        .filter((device) => ids.has(device.id.toUpperCase()))
        .map((device) => deviceKey(device.name));
      return new Set([...ids, ...[...ids].map(deviceKey), ...names]);
    }),
  );

  const volumeOf = (path: string) =>
    host.platform === "win32"
      ? Promise.resolve(NodePath.win32.parse(path).root.slice(0, 1).toUpperCase())
      : NodeFs.stat(path).then(
          (stat) => String(stat.dev),
          () => null,
        );
  const onMainDrive = (path: string) =>
    Effect.promise(async () => {
      const [main, own] = await Promise.all([volumeOf(host.home), volumeOf(path)]);
      return own === null || own === main;
    });

  const cacheDeps = { host, clearing, processes };
  const analytics = yield* Effect.serviceOption(AnalyticsService);
  const jobs = yield* makeStorageJobs({
    cleared: ({ freedBytes, ...summary }) =>
      Option.isNone(analytics)
        ? Effect.void
        : analytics.value.record("storage.cleared", {
            ...summary,
            freedMegabytes: Math.round(freedBytes / 1_000_000),
          }),
    platform: host.platform,
    // Every reading of the free space also says whether a drive runs low.
    measure: { ...measure, drives: measure.drives.pipe(Effect.flatMap(lowSpace.take)) },
    saved: makeSavedState(folder),
    recover: clearing.recover,
    onBattery: onBattery({ platform: host.platform, run, ask }),
    onMainDrive,
    sweptAtMs: sweeper.sweptAtMs,
    offerDrive: (drives) =>
      Effect.gen(function* () {
        if (host.platform !== "win32") return null;
        for (const drive of roomierDrives(drives, yield* activeWorktreesDir)) {
          if (yield* isFitForWorktrees(ask, drive.id)) return offerFor(drive);
        }
        return null;
      }),
    useDrive: (offer) =>
      Effect.gen(function* () {
        // The offer can be hours old, and the letter another drive's by now.
        if (!(yield* isFitForWorktrees(ask, offer.driveId))) {
          return yield* new StorageError({
            code: "failed",
            message: `${offer.driveName} can no longer hold worktrees. Scan again to see which drive has room.`,
          });
        }
        if (!(yield* prepareFolder(offer.directory))) {
          return yield* new StorageError({
            code: "failed",
            message: `Threadlines can't write to ${offer.directory}. Pick another folder in Worktrees settings.`,
          });
        }
        yield* settings.updateSettings({ worktreesDirectory: offer.directory }).pipe(
          Effect.mapError(
            () =>
              new StorageError({
                code: "failed",
                message: "Could not save the new worktrees folder. Try again.",
              }),
          ),
        );
      }),
    sources: [
      worktreeSource({
        buildFiles,
        previewIdle: sweeper.previewIdle,
        storeIdle: sweeper.storeIdle,
        roots: worktreeRoots,
        archivedOnlyPaths,
        clearing,
        onMainDrive,
      }),
      cacheFolderSource(cacheDeps, DOWNLOAD_CACHES, {
        itemId: "download-caches",
        group: "safe",
        category: "caches",
        title: "Download caches",
        detail: "Each tool downloads these again when it needs them.",
        ownRowBytes: 10_000_000_000,
      }),
      pnpmStoreSource({ host, run, processes }),
      cacheFolderSource(cacheDeps, XCODE_DEVICE_FILES, {
        itemId: "xcode-device-files",
        group: "safe",
        category: "virtual",
        title: "Xcode device files",
        detail: "Xcode copies them again the next time you connect a device.",
      }),
      cacheFolderSource(cacheDeps, TEST_BROWSERS, {
        itemId: "test-browsers",
        group: "check",
        category: "caches",
        title: "Test browsers",
        detail: "Tests that use these browsers fail until you install them again.",
        action: {
          label: "Delete",
          destructive: true,
          confirm: {
            title: "Delete test browsers?",
            text: "Tests that use these browsers fail until you install them again.",
          },
        },
      }),
      dockerSource({ host, ask, run }),
      androidSource({ host, clearing, processes, claimed: claimedDevices }),
      simulatorSource({ host, run, claimed: claimedDevices }),
      recycleBinSource({ host, ask, run }),
      placesSource({
        host,
        ask,
        folders: activeWorktreesDir.pipe(
          Effect.map((active) => ({
            baseDir: config.baseDir,
            stateDir: config.stateDir,
            worktrees: [config.worktreesDir, active],
          })),
        ),
      }),
    ],
  });
  const pictures = yield* PictureMove;
  return StorageInsights.of({
    ...jobs,
    // Its own row: it goes on through a restart, which a clear doesn't.
    subscribe: (input) =>
      Stream.unwrap(
        pictures.refresh.pipe(
          Effect.as(
            jobs
              .subscribe(input)
              .pipe(
                Stream.zipLatestWith(pictures.changes, (snapshot, pictureMove) =>
                  pictureMove === null ? snapshot : { ...snapshot, pictureMove },
                ),
              ),
          ),
        ),
      ),
    movePictures: pictures.request,
    lowSpace: lowSpace.changes,
    markLowSpaceSeen: lowSpace.markSeen,
  });
});

export const StorageInsightsLive = Layer.effect(StorageInsights, make).pipe(
  Layer.provide(PictureMoveLive),
);
