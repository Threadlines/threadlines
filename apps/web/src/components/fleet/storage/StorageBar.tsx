import type { StorageCategory, StorageDrive } from "@threadlines/contracts";

import { cn } from "../../../lib/utils";
import {
  drivePercentFull,
  formatFreeSpace,
  formatStorageSize,
  storageCategoryColor,
} from "./storage.logic";

/** Used and free as one thin line, for a drive that is not broken down. */
export function DriveMeter({
  drive,
  className,
}: {
  readonly drive: StorageDrive;
  readonly className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn("block h-[3px] overflow-hidden rounded-full bg-foreground/13", className)}
    >
      <span
        className="block h-full bg-muted-foreground"
        style={{ width: `${Math.max(drivePercentFull(drive), 0.6)}%` }}
      />
    </span>
  );
}

/**
 * The drive's used space, one color per category, then what is free. Read out
 * as one picture with every size in its name; the rows under it hold the same
 * numbers.
 */
export function StorageBar({
  drive,
  categories,
  highlighted = null,
}: {
  readonly drive: StorageDrive;
  /** Empty before the first scan: the used space is one grey block. */
  readonly categories: ReadonlyArray<StorageCategory>;
  /** The category whose row is pointed at. The others step back. */
  readonly highlighted?: string | null;
}) {
  const used = Math.max(0, drive.totalBytes - drive.freeBytes);
  const shown = categories.filter((category) => category.bytes > 0);
  const segments =
    shown.length > 0
      ? shown.map((category) => ({
          id: category.id,
          title: category.title,
          bytes: category.bytes,
          color: storageCategoryColor(category.id),
        }))
      : [{ id: "used", title: "Used", bytes: used, color: storageCategoryColor("other") }];
  const label = [
    ...segments.map((segment) => `${segment.title} ${formatStorageSize(segment.bytes)}`),
    `${formatStorageSize(drive.freeBytes)} free of ${formatStorageSize(drive.totalBytes)}`,
  ].join(", ");
  return (
    <div
      role="img"
      aria-label={`Space on ${drive.name}, ${label}`}
      className="flex h-4 gap-0.5 overflow-hidden rounded-[5px]"
      data-testid="storage-bar"
    >
      {segments.map((segment) => (
        <span
          key={segment.id}
          data-category={segment.id}
          className={cn(
            "h-full min-w-0.5 transition-opacity duration-150 motion-reduce:transition-none",
            highlighted !== null && highlighted !== segment.id && "opacity-35",
          )}
          style={{ flex: `${segment.bytes} 0 0px`, backgroundColor: segment.color }}
        />
      ))}
      <span className="h-full bg-foreground/8" style={{ flex: `${drive.freeBytes} 0 0px` }} />
    </div>
  );
}

/** "204.0 GB free", and how full the drive is. */
export function DriveHeadline({
  drive,
  large = false,
}: {
  readonly drive: StorageDrive;
  readonly large?: boolean;
}) {
  return (
    <p className="flex flex-wrap items-baseline justify-between gap-x-2.5 gap-y-0.5">
      <span
        className={cn(
          "font-semibold text-foreground",
          large ? "text-[18px] leading-6 tracking-[-0.01em]" : "text-[15px] leading-5",
        )}
      >
        {formatFreeSpace(drive.freeBytes)} free
      </span>
      <span className="text-[12.5px] leading-[18px] text-muted-foreground">
        {drive.name} is {drivePercentFull(drive)}% full
        {large ? `, ${formatStorageSize(drive.totalBytes)} in all` : null}
      </span>
    </p>
  );
}
