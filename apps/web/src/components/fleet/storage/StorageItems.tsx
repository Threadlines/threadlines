import type { StorageItem, StorageReport } from "@threadlines/contracts";
import { type ComponentProps, type ReactNode, useId, useState } from "react";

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
  describeFreed,
  describeStorageSum,
  EMPTY_STORAGE_SELECTION,
  isClearable,
  isPartChosen,
  itemTick,
  jobItemsOnReport,
  nothingChosen,
  runItemFor,
  selectableParts,
  type StorageRowState,
  type StorageSelection,
  storageRowState,
  sumStorageItems,
  toggleItem,
  togglePart,
} from "./storage.logic";
import { STORAGE_SIZE_CLASS, StorageSizeLine } from "./StorageBreakdown";
import type { StorageActions, StorageNotice } from "./useComputerStorage";

interface Row {
  readonly item: StorageItem;
  readonly state: StorageRowState;
}

/**
 * A button that waits while something else runs. It keeps the keyboard's place,
 * which a `disabled` one would lose the moment its own click starts a job.
 */
function WaitingButton({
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
  return describeStorageSum(sumStorageItems([item], selection)) ?? UNREAD_SIZE;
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
  detailId,
  dimmed,
}: {
  readonly row: Row;
  readonly detailId: string;
  readonly dimmed: boolean;
}) {
  const { item, state } = row;
  return (
    <span className="block min-w-0 space-y-0.5">
      <span
        className={cn(
          "block text-[13.5px] leading-[19px] font-medium wrap-anywhere",
          dimmed ? "text-muted-foreground" : "text-foreground",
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

/** More than this pushes the rows below out of sight. */
const PARTS_SHOWN = 6;

/** What is inside a row. A few that can be left out show from the start, as they have a checkbox. */
function RowParts({
  item,
  selection,
  onToggle,
  locked,
}: {
  readonly item: StorageItem;
  readonly selection: StorageSelection;
  readonly onToggle: ((partId: string) => void) | null;
  readonly locked: boolean;
}) {
  const [open, setOpen] = useState(() => {
    const count = selectableParts(item).length;
    return count > 0 && count <= PARTS_SHOWN;
  });
  const listId = useId();
  if (item.parts.length === 0) return null;
  const rowOff = selection.unticked.has(item.id);
  return (
    <div className="mt-0.5">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        aria-label={`${open ? "Hide list" : "Show list"}: ${item.title}`}
        className="cursor-pointer rounded-sm text-[12.5px] leading-[18px] text-muted-foreground underline decoration-dotted underline-offset-[3px] transition-colors hover:text-foreground focus-ring"
        onClick={() => setOpen(!open)}
      >
        {open ? "Hide list" : "Show list"}
      </button>
      <ul id={listId} hidden={!open} className="mt-1.5 space-y-1.5">
        {item.parts.map((part) => (
          <li key={part.id}>
            {part.selectable === true && onToggle !== null ? (
              <label className={cn("flex items-start gap-2", !locked && "cursor-pointer")}>
                <Checkbox
                  aria-label={part.title}
                  checked={!rowOff && isPartChosen(item, part, selection)}
                  disabled={locked}
                  onCheckedChange={() => onToggle(part.id)}
                />
                <StorageSizeLine title={part.title} bytes={part.bytes} />
              </label>
            ) : (
              <span className="flex">
                <StorageSizeLine title={part.title} bytes={part.bytes} />
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function SafeRow({
  row,
  selection,
  onSelect,
  actionable,
  waiting,
}: {
  readonly row: Row;
  readonly selection: StorageSelection;
  readonly onSelect: (next: StorageSelection) => void;
  readonly actionable: boolean;
  readonly waiting: boolean;
}) {
  const { item, state } = row;
  const detailId = useId();
  const clearable = isClearable(item, state);
  const tick = clearable ? itemTick(item, selection) : "off";
  const hasCheckbox = actionable && state.status === "idle";
  const locked = !clearable || waiting;
  return (
    <div
      className={cn(SETTINGS_GROUP_ROW_CLASS, "px-3.5 py-2.5")}
      data-testid={`storage-item-${item.id}`}
    >
      <label
        className={cn(
          "grid items-center gap-x-2.5",
          actionable
            ? "grid-cols-[1.125rem_minmax(0,1fr)_auto] sm:grid-cols-[1rem_minmax(0,1fr)_auto]"
            : "grid-cols-[minmax(0,1fr)_auto]",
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
        <RowWords row={row} detailId={detailId} dimmed={state.status === "cleared"} />
        <RowOutcome
          row={row}
          size={itemSize(item, tick === "off" ? EMPTY_STORAGE_SELECTION : selection)}
        />
      </label>
      {state.status === "cleared" ? null : (
        <div className={actionable ? "ps-7 sm:ps-[26px]" : undefined}>
          <RowParts
            item={item}
            selection={selection}
            onToggle={actionable ? (partId) => onSelect(togglePart(selection, item, partId)) : null}
            locked={locked || state.status !== "idle"}
          />
        </div>
      )}
    </div>
  );
}

function CheckRow({
  row,
  selection,
  onSelect,
  onAct,
  actionable,
  waiting,
}: {
  readonly row: Row;
  readonly selection: StorageSelection;
  readonly onSelect: (next: StorageSelection) => void;
  readonly onAct: () => void;
  readonly actionable: boolean;
  readonly waiting: boolean;
}) {
  const { item, state } = row;
  const detailId = useId();
  const empty = nothingChosen(item, selection);
  // Docker while it is stopped: the row says to start it, not that a read failed.
  const waitsForStart = item.bytes === null && item.action?.destructive === false;
  return (
    <div
      className={cn(SETTINGS_GROUP_ROW_CLASS, "px-3.5 py-2.5")}
      data-testid={`storage-item-${item.id}`}
    >
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3.5 sm:items-center">
        <RowWords row={row} detailId={detailId} dimmed={state.status === "cleared"} />
        <div className="flex flex-col items-end gap-2 sm:flex-row sm:items-center sm:gap-3">
          <RowOutcome
            row={row}
            size={
              waitsForStart ? null : itemSize(item, empty ? EMPTY_STORAGE_SELECTION : selection)
            }
          />
          {actionable && item.action !== undefined && state.status === "idle" ? (
            <WaitingButton
              size="xs"
              variant={item.action.destructive ? "destructive-outline" : "outline"}
              className="min-w-16"
              aria-label={`${item.action.label} ${item.title}`}
              aria-describedby={detailId}
              disabled={item.blocked !== undefined || empty}
              waiting={waiting}
              onClick={onAct}
            >
              {item.action.label}
            </WaitingButton>
          ) : null}
        </div>
      </div>
      {state.status === "cleared" ? null : (
        <RowParts
          item={item}
          selection={selection}
          onToggle={actionable ? (partId) => onSelect(togglePart(selection, item, partId)) : null}
          locked={waiting || item.blocked !== undefined}
        />
      )}
    </div>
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
    <div className="flex flex-col gap-2.5 px-1 sm:flex-row sm:items-end sm:justify-between sm:gap-3">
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

/** The names and sizes a dialog is about to clear. */
function ConfirmList({
  lines,
}: {
  readonly lines: ReadonlyArray<{ id: string; title: string; size: string }>;
}) {
  if (lines.length === 0) return null;
  return (
    <ul className="max-h-60 space-y-1.5 overflow-y-auto px-6 pb-4 text-[13px] leading-[18px]">
      {lines.map((line) => (
        <li key={line.id} className="flex justify-between gap-3">
          <span className="min-w-0 wrap-anywhere text-foreground">{line.title}</span>
          <SizeText size={line.size} className="text-muted-foreground" />
        </li>
      ))}
    </ul>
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
}: {
  readonly label: string;
  readonly report: StorageReport;
  readonly job: Parameters<typeof jobItemsOnReport>[0];
  readonly actions: StorageActions | null;
  /** The report is current. Until it is, the controls show and wait. */
  readonly ready: boolean;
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
                className="max-sm:w-full"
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
              />
            ))
          ) : (
            <p className="px-3.5 py-3 text-[13px] leading-[18px] text-muted-foreground">
              Nothing here needs clearing.
            </p>
          )}
        </SettingsGroup>
      </section>

      {check.length > 0 ? (
        <section className="flex flex-col gap-2" data-testid="storage-check">
          <SectionHeader title="Check first" description="Each row says what you lose." />
          {actions?.notice?.group === "check" ? (
            <RequestNotice notice={actions.notice} actions={actions} />
          ) : null}
          <SettingsGroup>
            {check.map((row) => (
              <CheckRow
                key={row.item.id}
                row={row}
                selection={selection}
                onSelect={setSelection}
                onAct={() => act(row.item)}
                actionable={actionable}
                waiting={waiting}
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
