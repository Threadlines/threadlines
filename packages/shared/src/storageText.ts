/** Words about disk space that the app and the phone alerts share. */
import type { StorageLowSpace } from "@threadlines/contracts";

/**
 * A size on a disk, in the decimal units drives are sold in and Finder shows:
 * "34.5 GB", "1.87 TB". Each unit starts where the one below would round up to
 * 1000.
 */
export function formatStorageSize(bytes: number): string {
  if (bytes >= 999.95e9) return `${(bytes / 1e12).toFixed(2)} TB`;
  if (bytes >= 999.5e6) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 999.5e3) return `${Math.round(bytes / 1e6)} MB`;
  if (bytes >= 1000) return `${Math.round(bytes / 1e3)} KB`;
  return `${bytes} B`;
}

/** Free space in a list, where the decimals say nothing: "204 GB". */
export function formatFreeSpace(bytes: number): string {
  return bytes >= 9.95e9 && bytes < 999.5e9
    ? `${Math.round(bytes / 1e9)} GB`
    : formatStorageSize(bytes);
}

/** One notice for all drives of a computer that ran low. The fullest comes first. */
export function describeLowSpace(
  computer: string,
  warnings: ReadonlyArray<Pick<StorageLowSpace, "level" | "drive">>,
): { readonly title: string; readonly body: string } {
  const almostFull = warnings.some(({ level }) => level === "full");
  const free = warnings
    .map(({ drive }) => drive)
    .toSorted((left, right) => left.freeBytes - right.freeBytes)
    .map((drive) => `${formatFreeSpace(drive.freeBytes)} free on ${drive.name}`)
    .join(", ");
  return {
    title: `${computer} is ${almostFull ? "almost out of" : "low on"} space`,
    body: almostFull ? `${free}. Agents and builds fail when space runs out.` : `${free}.`,
  };
}
