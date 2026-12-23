import type { StorageItem, StorageReport } from "@threadlines/contracts";
import { type ComponentProps, type ReactNode, useId, useState } from "react";

import { useRelativeTimeTick } from "../../../hooks/useRelativeTimeTick";
import { cn } from "../../../lib/utils";
import { SETTINGS_GROUP_ROW_CLASS, SettingsGroup } from "../../settings/settingsLayout";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../ui/alert-dialog";
import { Button } from "../../ui/button";
import { Checkbox } from "../../ui/checkbox";
import { Spinner } from "../../ui/spinner";
import {
  clearButtonLabel,
  countChosenParts,
  describeFreed,
  describeItemSize,
  describeStorageSum,
  EMPTY_STORAGE_SELECTION,
  hasOnlyPart,
  isClearable,
  isPartChosen,
  itemTick,
  jobItemsOnReport,
  nothingChosen,
  runItemFor,
  type StorageRowState,
  type StorageSelection,
  storageRowState,
  sumStorageItems,
  toggleItem,
  togglePart,
  toggleParts,
} from "./storage.logic";
import { RowChevron, STORAGE_SIZE_CLASS, StorageSizeLine } from "./StorageBreakdown";
import { describeUse } from "./storageTime";
import type { StorageActions, StorageNotice } from "./useComputerStorage";

interface Row {
  readonly item: StorageItem;
  readonly state: StorageRowState;
}

/**
 * A button that waits while something else runs. It keeps the keyboard's place,
 * which a `disabled` one would lose the moment its own click starts a job.
 */
export function WaitingButton({
  waiting,
  onClick,
  className,
  ...props
}: ComponentProps<typeof Button> & { readonly waiting: boolean }) {
  return (
    <Button
      {...props}
      aria-disabled={waiting || undefined}
      className={cn(waiting && "pointer-events-none opacity-64", className)}
      onClick={waiting ? undefined : onClick}
    />
  );
}

const UNREAD_SIZE = "Could not read";

/** Numbers are set in mono, and words in the text font. */
function SizeText({ size, className }: { readonly size: string; readonly className: string }) {
  return (
    <span
      className={cn(
        size === UNREAD_SIZE
          ? "text-[12.5px] leading-[18px] whitespace-nowrap"
          : STORAGE_SIZE_CLASS,
        className,
      )}
    >
      {size}
    </span>
  );
}

function itemSize(item: StorageItem, selection: StorageSelection): string {
  return describeItemSize(item, selection) ?? UNREAD_SIZE;
}

/** What stands where the size was: progress, then what came free. */
function RowOutcome({ row, size }: { readonly row: Row; readonly size: string | null }) {
  const { item, state } = row;
  if (state.status === "running") {
    return (
      <span className="flex items-center gap-1.5 text-[12.5px] leading-[18px] text-muted-foreground">
        <Spinner aria-hidden="true" role="presentation" className="size-3.5" />
        {item.group === "safe" ? "Clearing..." : "Working..."}
      </span>
    );
  }
  if (state.status === "waiting") {
    return <span className="text-[12.5px] leading-[18px] text-muted-foreground">Waiting</span>;
  }
  if (state.status === "cleared") {
    return (
      <span className="text-[12.5px] leading-[18px] whitespace-nowrap text-success-foreground">
        {describeFreed(state.freedBytes)}
      </span>
    );
  }
  return size === null ? null : <SizeText size={size} className="text-foreground" />;
}

function RowWords({
  row,
  titleId,
  detailId,
}: {
  readonly row: Row;
  readonly titleId?: string;
  readonly detailId: string;
}) {
  const { item, state } = row;
  return (
    <span className="block min-w-0 space-y-0.5">
      <span
        id={titleId}
        className={cn(
          "block text-[13.5px] leading-[19px] font-medium wrap-anywhere",
          state.status === "cleared" ? "text-muted-foreground" : "text-foreground",
        )}
      >
        {item.title}
      </span>
      <span id={detailId} className="block text-[12.5px] leading-[18px] text-muted-foreground">
        {item.detail}
        {item.blocked !== undefined && state.status !== "cleared" ? (
          <span className="block text-foreground">{item.blocked}</span>
        ) : null}
        {state.message !== null ? (
          <span
            className={cn(
              "block",
              state.failed ? "text-destructive-foreground" : "text-foreground",
            )}
          >
            {state.message}
          </span>
        ) : null}
      </span>
    </span>
  );
}

/** A longer list folds to these, the biggest, and can be ticked as a whole. */
const SHOWN_PARTS = 10;

/** What is inside a row: a checkbox on each part when there is a choice to make. */
function RowParts({
  item,
  selection,
  onSelect,
  locked,
  button = null,
}: {
  readonly item: StorageItem;
  readonly selection: StorageSelection;
  readonly onSelect: ((next: StorageSelection) => void) | null;
  readonly locked: boolean;
  /** What acts on the parts, under them. */
  readonly button?: ReactNode;
}) {
  const [showsAll, setShowsAll] = useState(false);
  const nowMs = useRelativeTimeTick(30_000);
  if (item.parts.length === 0) return null;
  if (hasOnlyPart(item)) {
    return (
      <p className="min-w-0 text-[12.5px] leading-[18px] wrap-anywhere text-muted-foreground">
        {item.parts[0]!.title}
      </p>
    );
  }
  const rowOff = selection.unticked.has(item.id);
  const folds = item.parts.length > SHOWN_PARTS;
  const shown = folds && !showsAll ? item.parts.slice(0, SHOWN_PARTS) : item.parts;
  const tick = itemTick(item, selection);
  const labelClass = cn("flex items-start gap-2.5 py-1", !locked && "cursor-pointer");
  return (
    <>
      <div className="min-w-0 pe-6">
        {folds && onSelect !== null ? (
          <label className={labelClass}>
            <Checkbox
              aria-label={`All in ${item.title}`}
              checked={tick === "on"}
              indeterminate={tick === "some"}
              disabled={locked}
              onCheckedChange={() => onSelect(toggleParts(selection, item))}
            />
            <span className="flex min-w-0 flex-1 justify-between gap-3 text-[12.5px] leading-[18px] text-foreground">
              Select all
              <span className={cn(STORAGE_SIZE_CLASS, "text-muted-foreground")}>
                {rowOff ? 0 : countChosenParts(item, selection)} of {item.parts.length}
              </span>
            </span>
          </label>
        ) : null}
        <ul>
          {shown.map((part) => {
            const line = (
              <StorageSizeLine
                title={part.title}
                bytes={part.bytes}
                use={describeUse(part, nowMs)}
              />
            );
            return (
              <li key={part.id}>
                {part.selectable === true && onSelect !== null ? (
                  <label className={labelClass}>
                    <Checkbox
                      aria-label={part.title}
                      checked={!rowOff && isPartChosen(item, part, selection)}
                      disabled={locked}
                      onCheckedChange={() => onSelect(togglePart(selection, item, part.id))}
                    />
                    {line}
                  </label>
                ) : (
                  <span className="flex py-1">{line}</span>
                )}
              </li>
            );
          })}
        </ul>
      </div>
      {folds || button !== null ? (
        <div className="flex items-center justify-between gap-3">
          {folds ? (
            <Button
              size="xs"
              variant="ghost"
              className="-ms-2 text-muted-foreground"
              aria-expanded={showsAll}
              onClick={() => setShowsAll(!showsAll)}
            >
              {showsAll ? "Show fewer" : `Show all ${item.parts.length}`}
            </Button>
          ) : null}
          {button === null ? null : <span className="ms-auto flex">{button}</span>}
        </div>
      ) : null}
    </>
  );
}

/** Tapping the row ticks it, and its chevron opens the list. */
function SafeRow({
  row,
  selection,
  onSelect,
  actionable,
  waiting,
  chevrons,
}: {
  readonly row: Row;
  readonly selection: StorageSelection;
  readonly onSelect: (next: StorageSelection) => void;
  readonly actionable: boolean;
  readonly waiting: boolean;
  /** A row in this group opens, so the others leave room to keep the sizes in line. */
  readonly chevrons: boolean;
}) {
  const { item, state } = row;
  const [open, setOpen] = useState(false);
  const detailId = useId();
  const listId = useId();
  const clearable = isClearable(item, state);
  const tick = clearable ? itemTick(item, selection) : "off";
  const hasCheckbox = actionable && state.status === "idle";
  const locked = !clearable || waiting;
  const opens = item.parts.length > 0 && state.status !== "cleared";
  return (
    <div className={SETTINGS_GROUP_ROW_CLASS} data-testid={`storage-item-${item.id}`}>
      <div className="flex">
        <label
          className={cn(
            "grid min-w-0 flex-1 items-center gap-x-2.5 py-2.5 ps-3.5",
            actionable
              ? "grid-cols-[1.125rem_minmax(0,1fr)_auto] sm:grid-cols-[1rem_minmax(0,1fr)_auto]"
              : "grid-cols-[minmax(0,1fr)_auto]",
            // Up to the edge, under where the other rows have a chevron.
            !opens && (chevrons ? "pe-9.5" : "pe-3.5"),
            hasCheckbox && !locked && "cursor-pointer",
          )}
        >
          {hasCheckbox ? (
            <Checkbox
              aria-label={item.title}
              aria-describedby={detailId}
              checked={tick === "on"}
              indeterminate={tick === "some"}
              disabled={locked}
              onCheckedChange={() => onSelect(toggleItem(selection, item))}
            />
          ) : actionable ? (
            <span />
          ) : null}
          <RowWords row={row} detailId={detailId} />
          <RowOutcome row={row} size={itemSize(item, selection)} />
        </label>
        {opens ? (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={listId}
            aria-label={`Details for ${item.title}`}
            className="group/fold flex shrink-0 cursor-pointer items-center rounded-md ps-2.5 pe-3.5 focus-ring"
            onClick={() => setOpen(!open)}
          >
            <RowChevron open={open} />
          </button>
        ) : null}
      </div>
      {opens ? (
        <div
          id={listId}
          hidden={!open}
          className={cn("pe-3.5 pb-2.5", actionable ? "ps-10.5 sm:ps-10" : "ps-3.5")}
        >
          <RowParts
            item={item}
            selection={selection}
            onSelect={actionable ? onSelect : null}
            locked={locked || state.status !== "idle"}
          />
        </div>
      ) : null}
    </div>
  );
}

/**
 * The row says what is lost, and opens to what is inside and its button. One
 * that loses nothing, like starting Docker, has its button in plain sight.
 */
function CheckRow({
  row,
  selection,
  onSelect,
  onAct,
  actionable,
  waiting,
  chevrons,
}: {
  readonly row: Row;
  readonly selection: StorageSelection;
  readonly onSelect: (next: StorageSelection) => void;
  readonly onAct: () => void;
  readonly actionable: boolean;
  readonly waiting: boolean;
  readonly chevrons: boolean;
}) {
  const { item, state } = row;
  const [open, setOpen] = useState(false);
  const titleId = useId();
  const detailId = useId();
  const sizeId = useId();
  const bodyId = useId();
  const empty = nothingChosen(item, selection);
  const hasList = item.parts.length > 0 && !hasOnlyPart(item);
  const action = actionable && state.status === "idle" ? item.action : undefined;
  const opens = checkRowOpens(row, actionable);
  const button =
    action === undefined ? null : (
      <WaitingButton
        size="xs"
        variant={action.destructive ? "destructive-outline" : "outline"}
        className="min-w-16 shrink-0"
        aria-label={`${action.label} ${item.title}`}
        aria-describedby={detailId}
        disabled={item.blocked !== undefined || empty}
        waiting={waiting}
        onClick={onAct}
      >
        {action.label}
      </WaitingButton>
    );
  // Docker while it is stopped: the row says to start it, not that a read failed.
  const waitsForStart = item.bytes === null && item.action?.destructive === false;
  const outcome = (
    <span id={sizeId} className="flex shrink-0">
      <RowOutcome row={row} size={waitsForStart ? null : itemSize(item, selection)} />
    </span>
  );
  const rowClass = "flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left";
  const words = (
    <span className="min-w-0 flex-1">
      <RowWords row={row} titleId={titleId} detailId={detailId} />
    </span>
  );
  return (
    <div className={SETTINGS_GROUP_ROW_CLASS} data-testid={`storage-item-${item.id}`}>
      {opens ? (
        <>
          <button
            type="button"
            aria-expanded={open}
            aria-controls={bodyId}
            aria-labelledby={`${titleId} ${sizeId}`}
            aria-describedby={detailId}
            className={cn(rowClass, "group/fold cursor-pointer rounded-md focus-ring")}
            onClick={() => setOpen(!open)}
          >
            {words}
            {outcome}
            <RowChevron open={open} />
          </button>
          <div
            id={bodyId}
            hidden={!open}
            className={cn(
              "gap-x-3 gap-y-1.5 px-3.5 pb-3",
              open && "flex",
              hasList ? "flex-col" : "items-center justify-between",
            )}
          >
            <RowParts
              item={item}
              selection={selection}
              onSelect={actionable ? onSelect : null}
              locked={waiting || item.blocked !== undefined}
              button={hasList ? button : null}
            />
            {hasList || button === null ? null : <span className="ms-auto flex">{button}</span>}
          </div>
        </>
      ) : (
        <div className={rowClass}>
          {words}
          {outcome}
          {button ?? (chevrons ? <span className="w-3.5 shrink-0" /> : null)}
        </div>
      )}
    </div>
  );
}

/** Whether a "Check first" row has something to open: parts, or a button that can be pressed. */
function checkRowOpens({ item, state }: Row, actionable: boolean): boolean {
  return (
    state.status !== "cleared" &&
    (item.parts.length > 0 ||
      (actionable && state.status === "idle" && item.action?.destructive === true))
  );
}

function RequestNotice({
  notice,
  actions,
}: {
  readonly notice: StorageNotice;
  readonly actions: StorageActions;
}) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-1"
      data-testid={`storage-notice-${notice.kind}`}
    >
      <p className="min-w-0 flex-1 basis-60 text-[12.5px] leading-[18px] text-foreground">
        {notice.message}
      </p>
      {notice.kind === "stale" ? (
        <Button size="xs" variant="outline" onClick={actions.scan}>
          Scan again
        </Button>
      ) : notice.kind === "unsure" ? (
        <Button size="xs" variant="outline" onClick={() => actions.resend(notice)}>
          Send again
        </Button>
      ) : null}
    </div>
  );
}

function SectionHeader({
  title,
  description,
  action,
}: {
  readonly title: string;
  readonly description: string;
  readonly action?: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-3 px-1">
      <div className="min-w-0 space-y-0.5">
        <h2 className="text-[15px] leading-5 font-semibold text-foreground">{title}</h2>
        <p className="text-[12.5px] leading-[18px] text-muted-foreground">{description}</p>
      </div>
      {action}
    </div>
  );
}

type Confirming =
  | { readonly kind: "safe"; readonly scanId: string }
  | { readonly kind: "check"; readonly scanId: string; readonly itemId: string };

/** The names and sizes a dialog is about to clear. A list that scrolls says how many there are. */
function ConfirmList({
  lines,
  total,
}: {
  readonly lines: ReadonlyArray<{ id: string; title: string; size: string }>;
  readonly total: string;
}) {
  if (lines.length === 0) return null;
  return (
    <div className="px-6 pb-4 text-[13px] leading-[18px]">
      <ul className="-mx-6 max-h-60 space-y-1.5 overflow-y-auto px-6">
        {lines.map((line) => (
          <li key={line.id} className="flex justify-between gap-3">
            <span className="min-w-0 wrap-anywhere text-foreground">{line.title}</span>
            <SizeText size={line.size} className="text-muted-foreground" />
          </li>
        ))}
      </ul>
      {lines.length > SHOWN_PARTS ? (
        <p className="flex justify-between gap-3 pt-3 font-medium text-foreground">
          {lines.length} in total
          <SizeText size={total} className="text-foreground" />
        </p>
      ) : null}
    </div>
  );
}

/**
 * "Safe to clear" and "Check first". Without `actions` (the computer is away)
 * the rows and their sizes stay, with nothing to press.
 */
export function StorageItems({
  label,
  report,
  job,
  actions,
  ready,
  checkRow: ownRow = null,
}: {
  readonly label: string;
  readonly report: StorageReport;
  readonly job: Parameters<typeof jobItemsOnReport>[0];
  readonly actions: StorageActions | null;
  /** The report is current. Until it is, the controls show and wait. */
  readonly ready: boolean;
  /** A row of its own that "Check first" starts with. */
  readonly checkRow?: ReactNode;
}) {
  const [selection, setSelection] = useState(EMPTY_STORAGE_SELECTION);
  // Kept while the dialog closes, so its words don't vanish before it does.
  const [confirming, setConfirming] = useState<Confirming | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const actionable = actions !== null;
  const waiting = !ready || actions === null || actions.clearing || actions.scanning;

  const jobItems = jobItemsOnReport(job, report);
  const rows = report.items.map((item) => ({
    item,
    state: storageRowState(item, jobItems.get(item.id), job),
  }));
  const safe = rows.filter(({ item }) => item.group === "safe");
  const check = rows.filter(({ item }) => item.group === "check");
  const chosen = safe.filter(
    ({ item, state }) => isClearable(item, state) && itemTick(item, selection) !== "off",
  );
  const chosenItems = chosen.map(({ item }) => item);
  const chosenSum = sumStorageItems(chosenItems, selection);
  const clearingSafe =
    actions?.sendingGroup === "safe" ||
    safe.some(({ state }) => state.status === "running" || state.status === "waiting");

  // A new scan, or a clear from another device, closes the question: its rows
  // are not the ones on the page any more.
  const open = confirmOpen && confirming?.scanId === report.scanId && !waiting;
  const checkRow =
    confirming?.kind === "check"
      ? (check.find(({ item }) => item.id === confirming.itemId) ?? null)
      : null;
  const ask = (question: Confirming) => {
    setConfirming(question);
    setConfirmOpen(true);
  };
  const close = () => setConfirmOpen(false);

  const act = (item: StorageItem) => {
    if (item.action?.confirm !== undefined) {
      ask({ kind: "check", scanId: report.scanId, itemId: item.id });
    } else {
      actions?.run("check", [runItemFor(item, selection)]);
    }
  };

  return (
    <>
      <section className="flex flex-col gap-2" data-testid="storage-safe">
        <SectionHeader
          title="Safe to clear"
          description="Your tools download or build this again when they need it."
          action={
            actionable && safe.length > 0 ? (
              <WaitingButton
                size="sm"
                className="shrink-0"
                data-testid="storage-clear"
                disabled={!waiting && chosen.length === 0}
                waiting={waiting}
                onClick={() => ask({ kind: "safe", scanId: report.scanId })}
              >
                {clearButtonLabel({
                  running: clearingSafe,
                  chosen: chosenSum,
                  allCleared: safe.every(({ state }) => state.status === "cleared"),
                })}
              </WaitingButton>
            ) : null
          }
        />
        {actions?.notice?.group === "safe" ? (
          <RequestNotice notice={actions.notice} actions={actions} />
        ) : null}
        <SettingsGroup>
          {safe.length > 0 ? (
            safe.map((row) => (
              <SafeRow
                key={row.item.id}
                row={row}
                selection={selection}
                onSelect={setSelection}
                actionable={actionable}
                waiting={waiting}
                chevrons={safe.some((other) => other.item.parts.length > 0)}
              />
            ))
          ) : (
            <p className="px-3.5 py-3 text-[13px] leading-[18px] text-muted-foreground">
              Nothing here needs clearing.
            </p>
          )}
        </SettingsGroup>
      </section>

      {check.length > 0 || ownRow !== null ? (
        <section className="flex flex-col gap-2" data-testid="storage-check">
          <SectionHeader
            title="Check first"
            description={`Open a row to see what's inside${actionable ? " or clear it" : ""}.`}
          />
          {actions?.notice?.group === "check" ? (
            <RequestNotice notice={actions.notice} actions={actions} />
          ) : null}
          <SettingsGroup>
            {ownRow}
            {check.map((row) => (
              <CheckRow
                key={row.item.id}
                row={row}
                selection={selection}
                onSelect={setSelection}
                onAct={() => act(row.item)}
                actionable={actionable}
                waiting={waiting}
                chevrons={check.some((other) => checkRowOpens(other, actionable))}
              />
            ))}
          </SettingsGroup>
        </section>
      ) : null}

      <AlertDialog open={open} onOpenChange={(next) => !next && close()}>
        <AlertDialogPopup data-testid="storage-confirm">
          {confirming?.kind === "safe" ? (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {clearButtonLabel({ running: false, chosen: chosenSum, allCleared: false })}?
                </AlertDialogTitle>
                <AlertDialogDescription>
                  On {label}. No code, branches or chats are deleted.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <ConfirmList
                lines={chosenItems.map((item) => ({
                  id: item.id,
                  title: item.title,
                  size: itemSize(item, selection),
                }))}
                total={describeStorageSum(chosenSum) ?? UNREAD_SIZE}
              />
              <AlertDialogFooter>
                <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
                <Button
                  onClick={() => {
                    close();
                    actions?.run(
                      "safe",
                      chosenItems.map((item) => runItemFor(item, selection)),
                    );
                  }}
                >
                  Clear
                </Button>
              </AlertDialogFooter>
            </>
          ) : checkRow?.item.action?.confirm !== undefined ? (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>{checkRow.item.action.confirm.title}</AlertDialogTitle>
                <AlertDialogDescription>
                  On {label}. {checkRow.item.action.confirm.text}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <ConfirmList
                lines={checkRow.item.parts
                  .filter(
                    (part) =>
                      part.selectable !== true || isPartChosen(checkRow.item, part, selection),
                  )
                  .map((part) => ({
                    id: part.id,
                    title: part.title,
                    size: itemSize({ ...checkRow.item, bytes: part.bytes, parts: [] }, selection),
                  }))}
                total={itemSize(checkRow.item, selection)}
              />
              <AlertDialogFooter>
                <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
                <Button
                  variant={checkRow.item.action.destructive ? "destructive" : "default"}
                  onClick={() => {
                    close();
                    actions?.run("check", [runItemFor(checkRow.item, selection)]);
                  }}
                >
                  {checkRow.item.action.label}
                </Button>
              </AlertDialogFooter>
            </>
          ) : null}
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
