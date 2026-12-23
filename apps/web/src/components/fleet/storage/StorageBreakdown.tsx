import type { StorageCategory, StorageDrive, StorageLine } from "@threadlines/contracts";
import { ChevronRightIcon } from "lucide-react";
import { useId, useState } from "react";

import { useRelativeTimeTick } from "../../../hooks/useRelativeTimeTick";
import { cn } from "../../../lib/utils";
import { formatStorageSize, storageCategoryColor } from "./storage.logic";
import { DriveHeadline, DriveMeter, StorageBar } from "./StorageBar";
import { describeUse } from "./storageTime";

export const STORAGE_SIZE_CLASS =
  "font-mono text-[12.5px] leading-[18px] tabular-nums whitespace-nowrap";

/** One name and its size, in a list under a row. A size that is missing is never 0. */
export function StorageSizeLine({
  title,
  bytes,
  note,
  use,
}: {
  readonly title: string;
  readonly bytes: number | null;
  readonly note?: string | undefined;
  /** When it was last used, under a name that stands out from it. */
  readonly use?: string | undefined;
}) {
  return (
    <span className="flex min-w-0 flex-1 justify-between gap-3 text-[12.5px] leading-[18px] text-muted-foreground">
      <span className="min-w-0 wrap-anywhere">
        {use ? <span className="text-foreground">{title}</span> : title}
        {use ? <span className="block">{use}</span> : null}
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

/** Points right on a closed row and down on an open one. */
export function RowChevron({ open }: { readonly open: boolean }) {
  return (
    <ChevronRightIcon
      aria-hidden="true"
      className={cn(
        "size-3.5 shrink-0 text-muted-foreground transition-[rotate,color] duration-150 group-hover/fold:text-foreground motion-reduce:transition-none",
        open && "rotate-90",
      )}
    />
  );
}

/** A line of a category. One that counts several things opens to the biggest of them. */
function CategoryLine({ line, nowMs }: { readonly line: StorageLine; readonly nowMs: number }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const size = <StorageSizeLine title={line.title} bytes={line.bytes} note={line.note} />;
  if (!line.entries?.length) return <li className="flex">{size}</li>;
  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        // Its chevron goes under the category's, so all sizes stay in line.
        className="group/fold flex w-[calc(100%+1.5rem)] cursor-pointer items-center gap-2.5 rounded-md text-left focus-ring pointer-coarse:py-1.5"
        onClick={() => setOpen(!open)}
      >
        {size}
        <RowChevron open={open} />
      </button>
      <ul id={listId} hidden={!open} className="space-y-1.5 ps-3.5 pt-1.5 pb-2">
        {line.entries.map((entry) => (
          <li key={entry.id} className="flex">
            <StorageSizeLine
              title={entry.title}
              bytes={entry.bytes}
              use={describeUse(entry, nowMs)}
            />
          </li>
        ))}
        {line.moreEntries ? (
          <li className="text-[12.5px] leading-[18px] text-muted-foreground">
            And {line.moreEntries.toLocaleString()} smaller
          </li>
        ) : null}
      </ul>
    </li>
  );
}

function CategoryRow({
  category,
  onHighlight,
  nowMs,
}: {
  readonly category: StorageCategory;
  readonly onHighlight: (id: string | null) => void;
  readonly nowMs: number;
}) {
  const [open, setOpen] = useState(false);
  const detailId = useId();
  const hasDetail = category.lines.length > 0 || !!category.note;
  const summary = (
    <>
      <span
        aria-hidden="true"
        className="size-2 shrink-0 rounded-full"
        style={{ backgroundColor: storageCategoryColor(category.id) }}
      />
      <span className="min-w-0 flex-1 text-[13.5px] leading-[19px] text-foreground">
        {category.title}
      </span>
      <span className={cn(STORAGE_SIZE_CLASS, "text-muted-foreground")}>
        {formatStorageSize(category.bytes)}
      </span>
      {hasDetail ? <RowChevron open={open} /> : <span className="w-3.5 shrink-0" />}
    </>
  );
  const rowClass = "flex w-full items-center gap-2.5 px-1 py-1.5 text-left select-none";
  return (
    <div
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
          className={cn(rowClass, "group/fold cursor-pointer rounded-md focus-ring")}
          onClick={() => setOpen(!open)}
        >
          {summary}
        </button>
      ) : (
        <div className={rowClass}>{summary}</div>
      )}
      <div id={detailId} hidden={!open} className="space-y-1 ps-5.5 pe-7 pt-0.5 pb-2">
        {category.lines.length > 0 ? (
          <ul className="space-y-1">
            {category.lines.map((line) => (
              <CategoryLine key={line.id} line={line} nowMs={nowMs} />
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
  const nowMs = useRelativeTimeTick(30_000);
  return (
    <section aria-label="Used space" className="flex flex-col gap-3">
      <div className="space-y-2 px-1">
        <DriveHeadline drive={drive} large />
        <StorageBar drive={drive} categories={categories} highlighted={highlighted} />
      </div>
      {categories.length > 0 ? (
        <div data-testid="storage-categories">
          {categories.map((category) => (
            <CategoryRow
              key={category.id}
              category={category}
              onHighlight={setHighlighted}
              nowMs={nowMs}
            />
          ))}
        </div>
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
