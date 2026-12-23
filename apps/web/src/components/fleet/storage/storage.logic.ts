/**
 * What the storage screens say and count, apart from how they look
 * (docs/design/storage-page.md). The server sends the words for each row;
 * this adds up sizes, keeps track of what is ticked, and matches a clearing
 * job to the rows it works on.
 */
import type {
  StorageDrive,
  StorageItem,
  StorageJob,
  StorageJobItem,
  StoragePart,
  StorageReport,
  StorageRunInput,
  StorageSnapshot,
  StorageSpace,
} from "@threadlines/contracts";

// ----- sizes ---------------------------------------------------------------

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

export function drivePercentFull(drive: Pick<StorageDrive, "totalBytes" | "freeBytes">): number {
  if (drive.totalBytes <= 0) return 0;
  const full = Math.round(100 - (drive.freeBytes / drive.totalBytes) * 100);
  // A drive with room left is never called full.
  return Math.max(0, Math.min(drive.freeBytes > 0 ? 99 : 100, full));
}

/** Sizes added up, and how far the result can be trusted. */
export interface StorageSum {
  readonly bytes: number;
  readonly count: number;
  /** A size could not be read, so there is more than `bytes`. */
  readonly atLeast: boolean;
  /** Some of it shares space with files that stay, so less may come free. */
  readonly upTo: boolean;
  /** Nothing in it has a size. */
  readonly unknown: boolean;
}

/**
 * The sum in words, or null when no size is known: "118.3 GB", "at least
 * 118.3 GB", "up to 118.3 GB". With both an unknown and a shared size it could
 * be off either way, so it says "about".
 */
export function describeStorageSum(sum: StorageSum): string | null {
  if (sum.unknown) return null;
  const size = formatStorageSize(sum.bytes);
  if (sum.atLeast && sum.upTo) return `about ${size}`;
  if (sum.atLeast) return `at least ${size}`;
  if (sum.upTo) return `up to ${size}`;
  return size;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// ----- categories ----------------------------------------------------------

/**
 * The bar's colors, by category id and never by position, so a category keeps
 * its color on every computer. These are the chart colors pages get as
 * --chart-1 to --chart-5 (packages/shared/src/agentPages.ts).
 */
const CATEGORY_COLORS: Readonly<Record<string, string>> = {
  worktrees: "var(--usage-model-2)",
  virtual: "var(--usage-model-1)",
  caches: "var(--usage-model-5)",
  trash: "var(--usage-model-4)",
  agents: "var(--usage-model-6)",
};

/** Also for a category a newer server adds. */
export const STORAGE_OTHER_COLOR = "var(--usage-model-other)";

export function storageCategoryColor(id: string): string {
  return Object.hasOwn(CATEGORY_COLORS, id) ? CATEGORY_COLORS[id]! : STORAGE_OTHER_COLOR;
}

/** The drive the page is about, as fresh as this app has it. */
export function mainDrive(
  space: StorageSpace | null,
  report: StorageReport | null,
): StorageDrive | null {
  return space?.drives.find((drive) => drive.main) ?? report?.drive ?? space?.drives[0] ?? null;
}

// ----- what is ticked ------------------------------------------------------

/**
 * What the user took out, or in. Everything starts in, except the parts the
 * server wants asked for (`startsOff`). By item id, kept over a new scan so a
 * row left out on purpose stays out where its id is the same.
 */
export interface StorageSelection {
  readonly unticked: ReadonlySet<string>;
  /** Selectable parts by item id: whether each is in, where that is not how it starts. */
  readonly picks: Readonly<Record<string, ReadonlyMap<string, boolean>>>;
}

export const EMPTY_STORAGE_SELECTION: StorageSelection = { unticked: new Set(), picks: {} };

export function selectableParts(item: StorageItem): ReadonlyArray<StoragePart> {
  return item.parts.filter((part) => part.selectable === true);
}

/**
 * There is nothing to choose: the row has the size of its only part, and its
 * button and its question name it. One the server wants asked for keeps its checkbox.
 */
export function hasOnlyPart(item: StorageItem): boolean {
  return item.parts.length === 1 && item.parts[0]!.startsOff !== true;
}

export function isPartChosen(
  item: StorageItem,
  part: StoragePart,
  selection: StorageSelection,
): boolean {
  if (item.group === "check" && hasOnlyPart(item)) return true;
  return selection.picks[item.id]?.get(part.id) ?? part.startsOff !== true;
}

function chosenParts(item: StorageItem, selection: StorageSelection): ReadonlyArray<StoragePart> {
  return item.parts.filter(
    (part) => part.selectable !== true || isPartChosen(item, part, selection),
  );
}

export function countChosenParts(item: StorageItem, selection: StorageSelection): number {
  return chosenParts(item, selection).length;
}

/** Every part can be left out, and every one was. */
export function nothingChosen(item: StorageItem, selection: StorageSelection): boolean {
  return item.parts.length > 0 && chosenParts(item, selection).length === 0;
}

export type StorageTick = "on" | "some" | "off";

export function itemTick(item: StorageItem, selection: StorageSelection): StorageTick {
  if (selection.unticked.has(item.id) || nothingChosen(item, selection)) return "off";
  return chosenParts(item, selection).length < item.parts.length ? "some" : "on";
}

/** The row is on, with these of its parts. */
function withParts(
  selection: StorageSelection,
  item: StorageItem,
  isIn: (part: StoragePart) => boolean,
): StorageSelection {
  const unticked = new Set(selection.unticked);
  unticked.delete(item.id);
  const { [item.id]: _previous, ...rest } = selection.picks;
  const picks = new Map(
    selectableParts(item)
      .filter((part) => isIn(part) !== (part.startsOff !== true))
      .map((part) => [part.id, isIn(part)]),
  );
  return { unticked, picks: picks.size === 0 ? rest : { ...rest, [item.id]: picks } };
}

/** A row that is fully on goes off; any other comes fully on. */
export function toggleItem(selection: StorageSelection, item: StorageItem): StorageSelection {
  return itemTick(item, selection) === "on"
    ? { ...selection, unticked: new Set([...selection.unticked, item.id]) }
    : withParts(selection, item, () => true);
}

/** For a long list: all of its parts, or none when they are all in. */
export function toggleParts(selection: StorageSelection, item: StorageItem): StorageSelection {
  const isOn = itemTick(item, selection) === "on";
  return withParts(selection, item, () => !isOn);
}

/** Ticking a part of a row that is off takes that part alone. */
export function togglePart(
  selection: StorageSelection,
  item: StorageItem,
  partId: string,
): StorageSelection {
  const wasOff = selection.unticked.has(item.id);
  return withParts(selection, item, (part) =>
    wasOff ? part.id === partId : isPartChosen(item, part, selection) !== (part.id === partId),
  );
}

/** What clearing these rows frees, without the parts left out. */
export function sumStorageItems(
  items: ReadonlyArray<StorageItem>,
  selection: StorageSelection = EMPTY_STORAGE_SELECTION,
): StorageSum {
  let bytes = 0;
  let known = 0;
  let atLeast = false;
  let upTo = false;
  for (const item of items) {
    const parts = chosenParts(item, selection);
    if (item.upTo === true) upTo = true;
    if (parts.length === item.parts.length) {
      if (item.bytes === null) {
        atLeast = true;
      } else {
        bytes += item.bytes;
        known += 1;
      }
      continue;
    }
    // Some parts stay, so the row's own size no longer applies.
    for (const part of parts) {
      if (part.bytes === null) {
        atLeast = true;
      } else {
        bytes += part.bytes;
        known += 1;
      }
    }
  }
  return { bytes, count: items.length, atLeast, upTo, unknown: known === 0 };
}

/** What the row shows: what is ticked in it, or all of it when nothing is. */
export function describeItemSize(item: StorageItem, selection: StorageSelection): string | null {
  const whole = itemTick(item, selection) === "off";
  return describeStorageSum(sumStorageItems([whole ? { ...item, parts: [] } : item], selection));
}

export function runItemFor(
  item: StorageItem,
  selection: StorageSelection,
): StorageRunInput["items"][number] {
  const all = selectableParts(item);
  if (all.length === 0) return { itemId: item.id };
  // Also when it is all of them: the server may know of one more by now.
  const chosen = all.filter((part) => isPartChosen(item, part, selection));
  return { itemId: item.id, partIds: chosen.map((part) => part.id) };
}

// ----- a job on the rows ---------------------------------------------------

/** One that was cut short is over: the server does not pick it up again. */
export function isStorageJobRunning(job: StorageJob | null): boolean {
  return job !== null && job.finishedAt === null && job.interrupted !== true;
}

/**
 * The job's rows by item id. Ids are good for one scan, so a job from before
 * this report says nothing about its rows.
 */
export function jobItemsOnReport(
  job: StorageJob | null,
  report: StorageReport,
): ReadonlyMap<string, StorageJobItem> {
  if (job === null || Date.parse(job.startedAt) < Date.parse(report.scannedAt)) return new Map();
  return new Map(job.items.map((item) => [item.itemId, item]));
}

export interface StorageRowState {
  readonly status: "idle" | "waiting" | "running" | "cleared";
  /** Once cleared. Null when what it freed can't be known. */
  readonly freedBytes: number | null;
  /** How far it is, why it was left, or what is left of it. */
  readonly message: string | null;
  readonly failed: boolean;
}

export function storageRowState(
  item: StorageItem,
  jobItem: StorageJobItem | undefined,
  job: StorageJob | null,
): StorageRowState {
  const running = isStorageJobRunning(job);
  if (running && (jobItem?.status === "waiting" || jobItem?.status === "running")) {
    const progress = jobItem.message ?? null;
    return { status: jobItem.status, freedBytes: null, message: progress, failed: false };
  }
  const interrupted = !running && (jobItem?.status === "waiting" || jobItem?.status === "running");
  const failed = jobItem?.status === "failed";
  const message = interrupted
    ? "Threadlines restarted before this finished. Scan again to see what is left."
    : (jobItem?.message ??
      (failed ? "Couldn't clear this." : jobItem?.status === "skipped" ? "Left as it was." : null));
  if (item.cleared !== undefined) {
    return { status: "cleared", freedBytes: item.cleared.freedBytes, message, failed };
  }
  // The server marks a row that is done with. This one it cleared in part, and
  // what is left can still be cleared.
  const freed = !running && jobItem?.freedBytes ? `${describeFreed(jobItem.freedBytes)}.` : null;
  return {
    status: "idle",
    freedBytes: null,
    message: [freed, message].filter((words) => words !== null).join(" ") || null,
    failed,
  };
}

export function describeFreed(freedBytes: number | null): string {
  // Zero is true too: empty folders, or files inside Docker's disk file.
  return freedBytes ? `Freed ${formatStorageSize(freedBytes)}` : "Cleared";
}

/** Whether a row can be ticked or run, a running job aside. */
export function isClearable(item: StorageItem, state: StorageRowState): boolean {
  return item.blocked === undefined && state.status !== "cleared";
}

// ----- sentences -----------------------------------------------------------

export function clearButtonLabel(input: {
  readonly running: boolean;
  readonly chosen: StorageSum;
  readonly allCleared: boolean;
}): string {
  if (input.running) return "Clearing...";
  if (input.allCleared) return "All cleared";
  if (input.chosen.count === 0) return "Nothing selected";
  const size = input.chosen.bytes === 0 ? null : describeStorageSum(input.chosen);
  return `Clear ${size ?? "selected"}`;
}

/** The line in the computer page's Storage section: "118.3 GB is safe to clear". */
export function describeSafeToClear(report: StorageReport): string {
  const left = report.items.filter(
    (item) => item.group === "safe" && item.cleared === undefined && item.blocked === undefined,
  );
  if (left.length === 0) return "Nothing to clear right now";
  const sum = sumStorageItems(left);
  const size = sum.bytes === 0 ? null : describeStorageSum(sum);
  return size === null ? "Some files are safe to clear" : `${capitalize(size)} is safe to clear`;
}

export interface StorageJobSummary {
  readonly title: string;
  readonly description: string | null;
  readonly complete: boolean;
}

/** A message as a notice: its first sentence, and the rest under it. */
function messageNotice(message: string, complete: boolean): StorageJobSummary {
  const end = message.search(/\.\s/u);
  return end === -1
    ? { title: message.replace(/\.$/u, ""), description: null, complete }
    : { title: message.slice(0, end), description: message.slice(end + 1).trim(), complete };
}

/** The notice for a finished job, or null when the rows already say it all. */
export function summarizeStorageJob(
  job: StorageJob,
  label: string,
  drive: StorageDrive | null,
): StorageJobSummary | null {
  const done = job.items.filter((item) => item.status === "done");
  const left = job.items.length - done.length;
  const sizes = done.flatMap((item) => (item.freedBytes === null ? [] : [item.freedBytes]));
  const freed = sizes.reduce((total, size) => total + size, 0);
  const leftWords =
    left === 0
      ? null
      : left === 1
        ? "1 item wasn't cleared. Its row says why."
        : `${left} items weren't cleared. Their rows say why.`;
  if (freed > 0) {
    const isHere = done.some((item) => item.freedBytes && item.onOtherDrive !== true);
    const free =
      drive !== null && isHere
        ? `${drive.name} now has ${formatFreeSpace(drive.freeBytes)} free.`
        : null;
    return {
      title: `Freed ${formatStorageSize(freed)} on ${label}`,
      description: [free, leftWords].filter(Boolean).join(" ") || null,
      complete: left === 0,
    };
  }
  const message = job.items.find((item) => item.message !== undefined)?.message;
  if (left > 0) {
    // Also for a program that would not start, which is no clearing.
    if (job.items.length === 1 && message !== undefined) return messageNotice(message, false);
    return {
      title:
        done.length === 0
          ? `Nothing was cleared on ${label}`
          : `Not everything was cleared on ${label}`,
      description: leftWords,
      complete: false,
    };
  }
  return message === undefined ? null : messageNotice(message, true);
}

/** Changes whenever the server's side of things moved on, so an old notice can go. */
export function storageProgressKey(snapshot: StorageSnapshot | null): string {
  return [
    snapshot?.report?.scanId ?? "",
    snapshot?.job?.requestId ?? "",
    snapshot?.job?.finishedAt ?? "",
  ].join("|");
}
