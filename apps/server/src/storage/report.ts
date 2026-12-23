/**
 * Puts the sources' lines and rows together so that the bar adds up to the
 * drive's used space.
 */
import type {
  StorageCategory,
  StorageDrive,
  StorageItem,
  StorageLine,
  StorageReport,
} from "@threadlines/contracts";
import { normalizeFilesystemPathForComparison } from "@threadlines/shared/path";

import { type CategoryId, type Described, formatBytes, type SourceLine } from "./catalog/source.ts";
import type { MeasureRequest } from "./StorageMeasure.ts";

const REST = "rest";

const TITLES: Readonly<Record<CategoryId, string>> = {
  worktrees: "Worktrees",
  virtual: "Docker, emulators and virtual machines",
  caches: "Package caches",
  trash: "Recycle Bin",
  agents: "Agents and Threadlines",
  other: "Apps and your files",
};
const ORDER = Object.keys(TITLES) as CategoryId[];

const NOTES: Partial<Record<CategoryId, string>> = {
  agents:
    "Threads need their agent's history to continue, so it is never offered for deletion here.",
};

const REST_WORDS: Readonly<Partial<Record<NodeJS.Platform, { title: string; note: string }>>> = {
  darwin: {
    title: "Not measured",
    note: "macOS, other accounts, and folders like Documents, Photos and Messages. Threadlines doesn't read those.",
  },
  win32: {
    title: "Windows, other apps and files",
    note: "Threadlines shows these but never offers to delete games, apps or personal files.",
  },
};

/**
 * Two requests can cover the same files: a worktree folder inside Documents, a
 * cache inside a tool's folder. The inner one keeps them.
 */
export function withoutOverlaps(
  requests: ReadonlyArray<MeasureRequest>,
): ReadonlyArray<MeasureRequest> {
  const paths = requests.map(
    (request) => `${normalizeFilesystemPathForComparison(request.path).replaceAll("\\", "/")}/`,
  );
  return requests.map((outer, index) => {
    const own = paths[index]!;
    const inner = requests.filter(
      (_, other) => paths[other] !== own && paths[other]!.startsWith(own),
    );
    if (inner.length === 0) return outer;
    return { ...outer, skip: [...(outer.skip ?? []), ...inner.map((request) => request.path)] };
  });
}

/** A line without what only the server needs. */
const publicLine = ({ category: _category, path: _path, ...line }: SourceLine): StorageLine => line;

const total = (lines: ReadonlyArray<StorageLine>) =>
  lines.reduce((sum, line) => sum + (line.bytes ?? 0), 0);

/** Makes the last category hold whatever the others don't explain. */
export function fillRest(
  categories: ReadonlyArray<StorageCategory>,
  drive: StorageDrive,
  platform: NodeJS.Platform,
): ReadonlyArray<StorageCategory> {
  const used = Math.max(0, drive.totalBytes - drive.freeBytes);
  const words = REST_WORDS[platform] ?? { title: "Other files", note: "" };
  const known = categories.map((category) => {
    const lines = category.lines.filter((line) => line.id !== REST);
    return { ...category, lines, bytes: total(lines) };
  });
  // Sizes read minutes apart, or shared between folders, can come to more than is used.
  const rest = Math.max(0, used - known.reduce((sum, category) => sum + category.bytes, 0));
  return known.map((category) =>
    category.id === "other"
      ? {
          ...category,
          lines: [...category.lines, { id: REST, title: words.title, bytes: rest }],
          bytes: category.bytes + rest,
          ...(words.note ? { note: words.note } : {}),
        }
      : category,
  );
}

const buildFilesOf = (...described: ReadonlyArray<Described>) => {
  const found = described.find((source) => source.worktreeBuildFiles)?.worktreeBuildFiles;
  return found ? { worktreeBuildFiles: found } : {};
};

export function composeReport(input: {
  readonly scanId: string;
  readonly scannedAt: string;
  readonly drive: StorageDrive;
  readonly platform: NodeJS.Platform;
  readonly described: ReadonlyArray<Described>;
  /** Lines whose folder is on another drive, by line id. */
  readonly elsewhere: ReadonlySet<string>;
}): StorageReport {
  const lines = input.described.flatMap((source) => source.lines);
  const categories = ORDER.flatMap((id): StorageCategory[] => {
    const own = lines.filter((line) => line.category === id);
    const here = own
      .filter((line) => !input.elsewhere.has(line.id))
      .sort((left, right) => (right.bytes ?? -1) - (left.bytes ?? -1));
    const away = own.filter((line) => input.elsewhere.has(line.id) && line.bytes !== null);
    if (own.length === 0 && id !== "other") return [];
    const notes = [
      ...input.described.flatMap((source) => source.notes?.[id] ?? []),
      ...(away.length > 0
        ? [
            `On another drive and not counted here: ${away
              .map((line) => `${line.title}, ${formatBytes(line.bytes!)}`)
              .join("; ")}.`,
          ]
        : []),
      ...(NOTES[id] ? [NOTES[id]] : []),
    ];
    return [
      {
        id,
        title: TITLES[id],
        bytes: total(here),
        lines: here.map(publicLine),
        ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
      },
    ];
  });
  return {
    scanId: input.scanId,
    scannedAt: input.scannedAt,
    drive: input.drive,
    categories: fillRest(categories, input.drive, input.platform),
    items: input.described
      .flatMap((source) => source.items.map(({ item }) => item))
      .sort((left, right) => (right.bytes ?? 0) - (left.bytes ?? 0)),
    ...buildFilesOf(...input.described),
  };
}

/**
 * The report after one source was looked at again: Docker once it runs, or a
 * source that lost some of its folders. Its lines and rows are the new ones.
 */
export function replaceSource(
  report: StorageReport,
  input: {
    /** What the source had on the report. */
    readonly itemIds: ReadonlySet<string>;
    readonly lineIds: ReadonlySet<string>;
    readonly notes?: Readonly<Record<string, string>> | undefined;
    readonly described: Described;
    /** The row a clear took something from. It stays, as cleared, with nothing left of it. */
    readonly cleared?: { readonly itemId: string; readonly freedBytes: number | null };
  },
): StorageReport {
  const { described, cleared } = input;
  const rows = new Map(described.items.map(({ item }) => [item.id, item]));
  const items = report.items.flatMap((item): StorageItem[] => {
    const now = rows.get(item.id);
    rows.delete(item.id);
    if (now) return [now];
    if (!input.itemIds.has(item.id) || item.cleared) return [item];
    if (item.id !== cleared?.itemId) return [];
    return [{ ...item, cleared: { freedBytes: cleared.freedBytes } }];
  });
  return {
    ...report,
    ...buildFilesOf(described),
    categories: report.categories.flatMap((category): StorageCategory[] => {
      const lines = [
        ...category.lines.filter((line) => line.id !== REST && !input.lineIds.has(line.id)),
        ...described.lines.filter((line) => line.category === category.id).map(publicLine),
      ].sort((left, right) => (right.bytes ?? -1) - (left.bytes ?? -1));
      const all = [...lines, ...category.lines.filter((line) => line.id === REST)];
      if (all.length === 0) return [];
      const { note: _note, ...others } = category;
      const kept = category.note?.replace(input.notes?.[category.id] ?? "", "").trim();
      const note = [described.notes?.[category.id as CategoryId], kept].filter(Boolean).join(" ");
      return [{ ...others, lines: all, bytes: total(all), ...(note ? { note } : {}) }];
    }),
    // A row keeps its place, unless a new one has to find its own.
    items:
      rows.size === 0
        ? items
        : [...items, ...rows.values()].sort(
            (left, right) => (right.bytes ?? 0) - (left.bytes ?? 0),
          ),
  };
}

/** The report after one row was cleared: smaller lines, and what is left of the row. */
export function afterClearing(
  report: StorageReport,
  input: {
    readonly itemId: string;
    readonly freedBytes: number | null;
    readonly clearedPartIds: ReadonlySet<string> | null;
    readonly lineIds: ReadonlyArray<string>;
  },
): StorageReport {
  let left = input.freedBytes ?? 0;
  const shrink = new Map<string, number>();
  const all = report.categories.flatMap((category) => category.lines);
  for (const id of input.lineIds) {
    const bytes = all.find((line) => line.id === id)?.bytes ?? 0;
    const gone = Math.min(bytes, left);
    shrink.set(id, gone);
    left -= gone;
  }
  return {
    ...report,
    categories: report.categories.map((category) => {
      const lines = category.lines.map((line) =>
        line.bytes === null || !shrink.has(line.id)
          ? line
          : { ...line, bytes: line.bytes - shrink.get(line.id)! },
      );
      return { ...category, lines, bytes: total(lines) };
    }),
    items: report.items.map((item) => (item.id === input.itemId ? remaining(item, input) : item)),
  };
}

function remaining(
  item: StorageItem,
  input: {
    readonly freedBytes: number | null;
    readonly clearedPartIds: ReadonlySet<string> | null;
  },
): StorageItem {
  const { clearedPartIds } = input;
  const parts =
    clearedPartIds === null ? [] : item.parts.filter((part) => !clearedPartIds.has(part.id));
  if (item.parts.length > 0 && parts.length > 0) {
    const known = parts.flatMap((part) => part.bytes ?? []);
    return {
      ...item,
      parts,
      bytes: known.length > 0 ? known.reduce((sum, bytes) => sum + bytes, 0) : null,
    };
  }
  return { ...item, cleared: { freedBytes: input.freedBytes } };
}
