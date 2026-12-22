// @effect-diagnostics nodeBuiltinImport:off
/** Offers a roomier drive for new worktrees, on Windows. */
import { randomUUID } from "node:crypto";
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import type { StorageDrive, StorageDriveOffer } from "@threadlines/contracts";
import * as Effect from "effect/Effect";

import type { AskPowerShell } from "./catalog/recycleBin.ts";

const LOW = 0.15;
const FOLDER = "Threadlines worktrees";

/** The drives that could be offered, going by room alone. The roomiest is first. */
export function roomierDrives(
  drives: ReadonlyArray<StorageDrive>,
  worktreesDir: string,
): ReadonlyArray<StorageDrive> {
  const driveOf = (path: string) => NodePath.win32.parse(path).root.slice(0, 1).toUpperCase();
  const current = drives.find((drive) => driveOf(drive.id) === driveOf(worktreesDir));
  if (!current || current.totalBytes === 0 || current.freeBytes / current.totalBytes >= LOW) {
    return [];
  }
  return drives
    .filter((drive) => drive !== current && drive.freeBytes >= current.freeBytes * 2)
    .sort((left, right) => right.freeBytes - left.freeBytes);
}

export const offerFor = (drive: StorageDrive): StorageDriveOffer => ({
  driveId: drive.id,
  driveName: drive.name,
  freeBytes: drive.freeBytes,
  directory: NodePath.win32.join(NodePath.win32.parse(drive.id).root || `${drive.id}\\`, FOLDER),
});

/** Fixed, and with a file system that has the links pnpm and Git need. */
export const isFitForWorktrees = (ask: AskPowerShell, driveId: string) => {
  const letter = driveId.slice(0, 1).toUpperCase();
  if (!/^[A-Z]$/u.test(letter)) return Effect.succeed(false);
  return ask(
    `$d = [System.IO.DriveInfo]::new('${letter}'); "$($d.DriveType) $($d.DriveFormat)"`,
    10_000,
  ).pipe(Effect.map((answer) => /^Fixed (?:NTFS|ReFS)$/u.test(answer?.trim() ?? "")));
};

/** Makes the folder, and proves that Threadlines can write there. */
export const prepareFolder = (directory: string) =>
  Effect.promise(async () => {
    try {
      await NodeFs.mkdir(directory, { recursive: true });
      const probe = NodePath.join(directory, `.threadlines-test-${randomUUID()}`);
      await NodeFs.mkdir(probe);
      await NodeFs.rmdir(probe);
      return true;
    } catch {
      return false;
    }
  });
