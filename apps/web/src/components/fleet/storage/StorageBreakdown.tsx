import type { StorageCategory, StorageDrive } from "@threadlines/contracts";
import { ChevronRightIcon } from "lucide-react";
import { useId, useState } from "react";

import { cn } from "../../../lib/utils";
import { SETTINGS_GROUP_ROW_CLASS, SettingsGroup } from "../../settings/settingsLayout";
import { formatStorageSize, storageCategoryColor } from "./storage.logic";
import { DriveHeadline, DriveMeter, StorageBar } from "./StorageBar";

export const STORAGE_SIZE_CLASS =
  "font-mono text-[12.5px] leading-[18px] tabular-nums whitespace-nowrap";

/** One name and its size, in a list under a row. A size that is missing is never 0. */
export function StorageSizeLine({
  title,
  bytes,
  note,
}: {
  readonly title: string;
  readonly bytes: number | null;
  readonly note?: string | undefined;
}) {
  return (
    <span className="flex min-w-0 flex-1 justify-between gap-3 text-[12.5px] leading-[18px] text-muted-foreground">
      <span className="min-w-0 wrap-anywhere">
        {title}
        {bytes !== null && note ? <span className="block">{note}</span> : null}
      </span>
      {bytes === null ? (
        <span className="max-w-[55%] shrink-0 text-right">{note ?? "Could not read"}</span>
      ) : (
        <span className={cn(STORAGE_SIZE_CLASS, "shrink-0")}>{formatStorageSize(bytes)}</span>
      )}
    </span>
  );
}

function CategoryRow({
  category,
  onHighlight,
}: {
  readonly category: StorageCategory;
  readonly onHighlight: (id: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const detailId = useId();
  const hasDetail = category.lines.length > 0 || !!category.note;
  const summary = (
    <>
      <span
        aria-hidden="true"
        className="size-2.5 shrink-0 rounded-[3px]"
        style={{ backgroundColor: storageCategoryColor(category.id) }}
      />
      <span className="min-w-0 flex-1 text-[13.5px] leading-[19px] text-foreground">
        {category.title}
      </span>
      <span className={cn(STORAGE_SIZE_CLASS, "text-foreground")}>
        {formatStorageSize(category.bytes)}
      </span>
      <ChevronRightIcon
        aria-hidden="true"
        className={cn(
          "size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
          open && "rotate-90",
          !hasDetail && "invisible",
        )}
      />
    </>
  );
  const rowClass = "flex w-full items-center gap-2.5 px-3.5 py-2 text-left select-none";
  return (
    <div
      className={SETTINGS_GROUP_ROW_CLASS}
      data-testid={`storage-category-${category.id}`}
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") onHighlight(category.id);
      }}
      onPointerLeave={() => onHighlight(null)}
    >
      {hasDetail ? (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={detailId}
          className={cn(
            rowClass,
            "cursor-pointer rounded-[inherit] transition-colors hover:bg-foreground/4 focus-ring",
          )}
          onClick={() => setOpen(!open)}
        >
          {summary}
        </button>
      ) : (
        <div className={rowClass}>{summary}</div>
      )}
      <div
        id={detailId}
        hidden={!open}
        className="space-y-1 ps-[34px] pe-[38px] pb-2.5 max-sm:pe-3.5"
      >
        {category.lines.length > 0 ? (
          <ul className="space-y-1">
            {category.lines.map((line) => (
              <li key={line.id} className="flex">
                <StorageSizeLine title={line.title} bytes={line.bytes} note={line.note} />
              </li>
            ))}
          </ul>
        ) : null}
        {category.note ? (
          <p className="text-[12.5px] leading-[18px] text-muted-foreground">{category.note}</p>
        ) : null}
      </div>
    </div>
  );
}

/** The top of the page: free space, the bar, what fills it, and the other drives. */
export function StorageBreakdown({
  drive,
  categories,
  otherDrives,
}: {
  readonly drive: StorageDrive;
  readonly categories: ReadonlyArray<StorageCategory>;
  readonly otherDrives: ReadonlyArray<StorageDrive>;
}) {
  const [highlighted, setHighlighted] = useState<string | null>(null);
  return (
    <section aria-label="Used space" className="flex flex-col gap-3">
      <div className="space-y-2 px-1">
        <DriveHeadline drive={drive} large />
        <StorageBar drive={drive} categories={categories} highlighted={highlighted} />
      </div>
      {categories.length > 0 ? (
        <SettingsGroup data-testid="storage-categories">
          {categories.map((category) => (
            <CategoryRow key={category.id} category={category} onHighlight={setHighlighted} />
          ))}
        </SettingsGroup>
      ) : null}
      {otherDrives.length > 0 ? (
        <ul
          aria-label="Other drives"
          className="grid grid-cols-1 gap-x-6 gap-y-3 px-1 sm:grid-cols-2"
          data-testid="storage-other-drives"
        >
          {otherDrives.map((other) => (
            <li key={other.id} className="space-y-1.5">
              <p className="flex flex-wrap justify-between gap-x-2 text-[12.5px] leading-[18px]">
                <span className="font-medium text-foreground">{other.name}</span>
                <span className="text-muted-foreground">
                  {formatStorageSize(other.freeBytes)} free of {formatStorageSize(other.totalBytes)}
                </span>
              </p>
              <DriveMeter drive={other} className="h-1" />
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
