/**
 * What fills a computer's disk, and clearing it (docs/design/storage-page.md).
 *
 * The server owns the catalog. It sends ready-made words for every row, so a
 * newer server can add a row that older clients still show. Clients send back
 * ids from a scan, never paths or commands.
 */
import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** How short of space a drive is. `full`: there is almost none left. */
export const StorageLowLevel = Schema.Literals(["low", "full"]);
export type StorageLowLevel = typeof StorageLowLevel.Type;

export const StorageDrive = Schema.Struct({
  /** Its mount point, such as `/` or `C:\\`. */
  id: TrimmedNonEmptyString,
  /** "Macintosh HD", "C:". */
  name: TrimmedNonEmptyString,
  totalBytes: NonNegativeInt,
  freeBytes: NonNegativeInt,
  /** The drive the report describes: the one the user's home folder is on. */
  main: Schema.Boolean,
  /** Set while it is short of space and Threadlines or its agents write to it. */
  low: Schema.optionalKey(StorageLowLevel),
});
export type StorageDrive = typeof StorageDrive.Type;

/** Free space only: cheap enough to ask of every computer in a list. */
export const StorageSpace = Schema.Struct({
  drives: Schema.Array(StorageDrive),
  readAt: IsoDateTime,
});
export type StorageSpace = typeof StorageSpace.Type;

/** A drive that ran low, which nobody has looked at yet. */
export const StorageLowSpace = Schema.Struct({
  /** The same for as long as the drive stays at this level. */
  id: TrimmedNonEmptyString,
  level: StorageLowLevel,
  drive: StorageDrive,
});
export type StorageLowSpace = typeof StorageLowSpace.Type;

/** `storage.subscribeLowSpace`: every open warning, now and after each change. */
export const StorageLowSpaceState = Schema.Struct({ warnings: Schema.Array(StorageLowSpace) });
export type StorageLowSpaceState = typeof StorageLowSpaceState.Type;

/** `storage.markLowSpaceSeen`: closes these warnings on every device. */
export const StorageMarkLowSpaceSeenInput = Schema.Struct({
  ids: Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(100)),
});
export type StorageMarkLowSpaceSeenInput = typeof StorageMarkLowSpaceSeenInput.Type;

/** One of the things a line counts, such as a worktree. */
export const StorageEntry = Schema.Struct({
  id: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  bytes: Schema.NullOr(NonNegativeInt),
  /** Why it stays, when the line doesn't say. */
  note: Schema.optionalKey(Schema.String),
  usedAt: Schema.optionalKey(IsoDateTime),
});
export type StorageEntry = typeof StorageEntry.Type;

export const StorageLine = Schema.Struct({
  id: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  /** Null when it could not be read, or was left alone on purpose (`note` says which). */
  bytes: Schema.NullOr(NonNegativeInt),
  note: Schema.optionalKey(Schema.String),
  /** The biggest of what it counts, and how many more there are. */
  entries: Schema.optionalKey(Schema.Array(StorageEntry)),
  moreEntries: Schema.optionalKey(NonNegativeInt),
});
export type StorageLine = typeof StorageLine.Type;

/** One color in the bar and one row under it. Together they add up to the used space. */
export const StorageCategory = Schema.Struct({
  /** "worktrees", "virtual", "caches", "trash", "agents", "other", or one a newer server adds. */
  id: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  bytes: NonNegativeInt,
  lines: Schema.Array(StorageLine),
  note: Schema.optionalKey(Schema.String),
});
export type StorageCategory = typeof StorageCategory.Type;

export const StoragePart = Schema.Struct({
  id: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  bytes: Schema.NullOr(NonNegativeInt),
  /** The user can leave this one out (`StorageRunItem.partIds`). */
  selectable: Schema.optionalKey(Schema.Boolean),
  /** Left out until the user ticks it: a worktree used today. */
  startsOff: Schema.optionalKey(Schema.Boolean),
  usedAt: Schema.optionalKey(IsoDateTime),
});
export type StoragePart = typeof StoragePart.Type;

export const StorageItem = Schema.Struct({
  /** Good for the scan it came with. */
  id: TrimmedNonEmptyString,
  /** `safe`: tools make it again, cleared together. `check`: one button per row. */
  group: Schema.Literals(["safe", "check"]),
  title: TrimmedNonEmptyString,
  /** What it is, or for `check` what the user loses. */
  detail: Schema.String,
  bytes: Schema.NullOr(NonNegativeInt),
  /** Files here share space in a way the server can't measure: less may come free. */
  upTo: Schema.optionalKey(Schema.Boolean),
  parts: Schema.Array(StoragePart),
  /** The button on a `check` row, and the dialog it opens. No dialog: it runs at once. */
  action: Schema.optionalKey(
    Schema.Struct({
      label: TrimmedNonEmptyString,
      destructive: Schema.Boolean,
      confirm: Schema.optionalKey(
        Schema.Struct({ title: TrimmedNonEmptyString, text: Schema.String }),
      ),
    }),
  ),
  /** Why it can't run right now, such as "Gradle is running." */
  blocked: Schema.optionalKey(Schema.String),
  /** Set once it was cleared after this scan. The row stays, to say what came free. */
  cleared: Schema.optionalKey(Schema.Struct({ freedBytes: Schema.NullOr(NonNegativeInt) })),
});
export type StorageItem = typeof StorageItem.Type;

export const StorageReport = Schema.Struct({
  scanId: TrimmedNonEmptyString,
  scannedAt: IsoDateTime,
  drive: StorageDrive,
  categories: Schema.Array(StorageCategory),
  items: Schema.Array(StorageItem),
  /** Packages and build files in all worktrees: what `worktreeBuildFilesLimitGb` limits. */
  worktreeBuildFiles: Schema.optionalKey(
    Schema.Struct({
      bytes: NonNegativeInt,
      /** Files here share space in a way the server can't measure, so the limit does nothing. */
      upTo: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});
export type StorageReport = typeof StorageReport.Type;

export const StorageScan = Schema.Struct({
  startedAt: IsoDateTime,
  filesSeen: NonNegativeInt,
});
export type StorageScan = typeof StorageScan.Type;

export const StorageJobItem = Schema.Struct({
  itemId: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  status: Schema.Literals(["waiting", "running", "done", "skipped", "failed"]),
  /** What it freed, once done. Null when that can't be known. */
  freedBytes: Schema.NullOr(NonNegativeInt),
  /** All of that is on another drive than the one the report describes. */
  onOtherDrive: Schema.optionalKey(Schema.Boolean),
  /** Why it was skipped or failed, or what is left ("2 worktrees were in use."). */
  message: Schema.optionalKey(Schema.String),
});
export type StorageJobItem = typeof StorageJobItem.Type;

export const StorageRequestId = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
export type StorageRequestId = typeof StorageRequestId.Type;

export const StorageJob = Schema.Struct({
  requestId: StorageRequestId,
  startedAt: IsoDateTime,
  finishedAt: Schema.NullOr(IsoDateTime),
  /** The server restarted partway. `items` says how far it got. */
  interrupted: Schema.optionalKey(Schema.Boolean),
  items: Schema.Array(StorageJobItem),
});
export type StorageJob = typeof StorageJob.Type;

/** Another drive with much more room, offered for new worktrees. */
export const StorageDriveOffer = Schema.Struct({
  driveId: TrimmedNonEmptyString,
  driveName: TrimmedNonEmptyString,
  freeBytes: NonNegativeInt,
  directory: TrimmedNonEmptyString,
});
export type StorageDriveOffer = typeof StorageDriveOffer.Type;

/**
 * Shrinking Threadlines' own database: the pictures of old chats move out of it
 * into files, and then the next start gives the space back
 * (docs/design/picture-storage.md). It outlives a restart and can be stopped,
 * so it is not one of the report's items. The server writes the words.
 */
export const StoragePictureMove = Schema.Struct({
  phase: Schema.Literals([
    "ready",
    "moving",
    "stopped",
    /** The pictures are out. The database is still as big as it was. */
    "waiting",
    /** The start that should have given the space back was cut short. */
    "interrupted",
    "failed",
    "done",
  ]),
  title: TrimmedNonEmptyString,
  detail: Schema.String,
  /** What should come free, at least. Once done, what did. */
  bytes: Schema.NullOr(NonNegativeInt),
  /** What the button starts. Absent when there is nothing to press. */
  action: Schema.optionalKey(
    Schema.Struct({
      label: TrimmedNonEmptyString,
      confirm: Schema.optionalKey(
        Schema.Struct({ title: TrimmedNonEmptyString, text: Schema.String }),
      ),
    }),
  ),
  /** Why it can't start now. */
  blocked: Schema.optionalKey(Schema.String),
  /** While moving: pictures done, and about how many there are. */
  progress: Schema.optionalKey(Schema.Struct({ done: NonNegativeInt, total: NonNegativeInt })),
  /** What to run on that computer, where a restart alone does not finish it. */
  command: Schema.optionalKey(TrimmedNonEmptyString),
});
export type StoragePictureMove = typeof StoragePictureMove.Type;

export const StorageSnapshot = Schema.Struct({
  space: StorageSpace,
  report: Schema.NullOr(StorageReport),
  /** A scan under way. The last report stays up meanwhile. */
  scan: Schema.NullOr(StorageScan),
  scanError: Schema.NullOr(Schema.String),
  /** The one running, or the last one. */
  job: Schema.NullOr(StorageJob),
  driveOffer: Schema.NullOr(StorageDriveOffer),
  /** Absent when there is little to gain, and from a server that can't do it. */
  pictureMove: Schema.optionalKey(StoragePictureMove),
});
export type StorageSnapshot = typeof StorageSnapshot.Type;

export const StorageMovePicturesInput = Schema.Struct({
  action: Schema.Literals(["start", "stop"]),
  /** Made by the client. Sent again after a lost connection, it counts once. */
  requestId: StorageRequestId,
});
export type StorageMovePicturesInput = typeof StorageMovePicturesInput.Type;

export const StorageReadSpaceInput = Schema.Struct({});
export const StorageSubscribeInput = Schema.Struct({
  /** Scan if the last report is over a day old. Never on battery. */
  scanIfStale: Schema.optionalKey(Schema.Boolean),
});
export type StorageSubscribeInput = typeof StorageSubscribeInput.Type;
export const StorageScanInput = Schema.Struct({});
export const StorageCancelScanInput = Schema.Struct({});

export const StorageRunInput = Schema.Struct({
  /** The report the ids came from. An older one is refused. */
  scanId: TrimmedNonEmptyString,
  /** Made by the client. Sent again after a lost connection, it runs once. */
  requestId: StorageRequestId,
  items: Schema.Array(
    Schema.Struct({
      itemId: TrimmedNonEmptyString,
      /** The selectable parts to clear. A row that has some is refused without this list. */
      partIds: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
});
export type StorageRunInput = typeof StorageRunInput.Type;

/** Puts new worktrees on the drive `StorageSnapshot.driveOffer` named. */
export const StorageUseDriveInput = Schema.Struct({ driveId: TrimmedNonEmptyString });
export type StorageUseDriveInput = typeof StorageUseDriveInput.Type;

export class StorageError extends Schema.TaggedError<StorageError>()("StorageError", {
  /** `stale`: scan again. `busy`: something is being cleared already. */
  code: Schema.Literals(["stale", "busy", "failed"]),
  message: Schema.String,
}) {}
