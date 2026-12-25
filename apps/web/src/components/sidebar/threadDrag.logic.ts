/**
 * Where a thread row lands when it is dragged: under another thread, between
 * the threads under one, out on its own, or (in the custom sort) between two
 * top-level rows. Pure, over the rows the list draws; the list measures the
 * pointer and draws what this answers (InboxListDrags.tsx).
 */
import {
  drawnParentKey,
  type InboxFamilyEntry,
  type InboxLiveRow,
  inboxFamilyRows,
} from "../Sidebar.logic";

type Row = InboxLiveRow<InboxFamilyEntry>;

/** Where the pointer is. */
export type InboxDropSpot =
  /** On the bar that takes a thread out. */
  | { readonly kind: "out" }
  /** On no row, below this top-level row and everything under it. */
  | { readonly kind: "after"; readonly familyKey: string }
  | {
      readonly kind: "row";
      readonly rowKey: string;
      /** The top-level row it is, or sits under. */
      readonly familyKey: string;
      /** How far down the row, from 0 to 1. */
      readonly fraction: number;
    };

/** The insertion line: at the top or bottom edge of a drawn row. */
export interface InboxDropLine {
  readonly rowKey: string;
  readonly edge: "top" | "bottom";
}

export type InboxDrop =
  | {
      readonly kind: "under";
      readonly underKey: string;
      /** The thread it goes before; null for last. */
      readonly beforeKey: string | null;
      /** Null when the whole row under the pointer is the target. */
      readonly line: InboxDropLine | null;
    }
  /** Its new index among its custom-order peers. */
  | { readonly kind: "reorder"; readonly toIndex: number; readonly line: InboxDropLine }
  | { readonly kind: "out" }
  /** It can't go there, and why. */
  | { readonly kind: "refused"; readonly reason: string };

/** What decides where a thread can land. */
export interface InboxDropRules {
  readonly rows: readonly Row[];
  /** The rows it can trade places with in the custom sort, itself included; empty in any other. */
  readonly peers: readonly string[];
  /** Why it can't go under a thread it isn't under now, or null. */
  readonly refusalOf: (underKey: string) => string | null;
}

/** How much of a top-level row, at each end, means "next to it" in the custom sort. */
const REORDER_EDGE = 0.25;

/**
 * What letting go of `sourceKey` at `spot` does, or null for nothing: it is
 * over itself, the thread it is already under, or the place it already has.
 */
export function resolveInboxDrop(
  sourceKey: string,
  spot: InboxDropSpot,
  { rows, peers, refusalOf }: InboxDropRules,
): InboxDrop | null {
  const parentKey = drawnParentKey(rows, sourceKey);
  if (spot.kind === "out") return parentKey === null ? null : { kind: "out" };
  const { familyKey } = spot;
  const row = rows.find((candidate) => candidate.entry.threadKey === familyKey);
  if (row === undefined) return null;
  const drawn = inboxFamilyRows(row);
  const from = peers.indexOf(sourceKey);
  const at = peers.indexOf(familyKey);
  const reorder = (edge: InboxDropLine["edge"]): InboxDrop | null => {
    const slot = edge === "top" ? at : at + 1;
    const toIndex = slot > from ? slot - 1 : slot;
    const rowKey = edge === "top" ? familyKey : (drawn.at(-1)?.child.threadKey ?? familyKey);
    return toIndex === from ? null : { kind: "reorder", toIndex, line: { rowKey, edge } };
  };
  if (spot.kind === "after") return from === -1 || at === -1 ? null : reorder("bottom");
  const { rowKey, fraction } = spot;
  if (rowKey === sourceKey) return null;

  const under = (
    underKey: string,
    beforeKey: string | null,
    line: InboxDropLine | null,
  ): InboxDrop => {
    const reason = underKey === parentKey ? null : refusalOf(underKey);
    return reason === null
      ? { kind: "under", underKey, beforeKey, line }
      : { kind: "refused", reason };
  };

  if (rowKey === familyKey) {
    const edge =
      from === -1 || at === -1
        ? null
        : fraction < REORDER_EDGE
          ? "top"
          : // Its threads come between it and the next row: "after" is below those.
            fraction > 1 - REORDER_EDGE && drawn.length === 0
            ? "bottom"
            : null;
    if (edge !== null) return reorder(edge);
    return parentKey === rowKey ? null : under(rowKey, null, null);
  }

  const starterOf = (key: string) => row.placement?.starterKeyByKey.get(key) ?? null;
  const localKeysUnder = (starter: string | null) =>
    row.children.flatMap((child) =>
      starterOf(child.threadKey) === starter ? [child.threadKey] : [],
    );
  const starter = starterOf(rowKey);
  // Threads an agent started trade places among themselves. Anything else
  // dropped on one goes after the thread they came along with.
  const amongTheirs = starter !== null && starter === parentKey;
  const underKey = amongTheirs ? starter : familyKey;
  const siblings = localKeysUnder(amongTheirs ? starter : null);
  const anchorKey = starter !== null && !amongTheirs ? starter : rowKey;
  const anchor = siblings.indexOf(anchorKey);
  let beforeKey: string | null;
  let line: InboxDropLine;
  if (anchor === -1) {
    // A child on a computer this app can't see: those come after the rest.
    const first = drawn.find((item) => item.kind === "remote" && item.starterLine === null);
    beforeKey = null;
    line = { rowKey: first?.child.threadKey ?? rowKey, edge: "top" };
  } else if (anchorKey === rowKey && fraction < 0.5) {
    beforeKey = anchorKey;
    line = { rowKey, edge: "top" };
  } else {
    beforeKey = siblings[anchor + 1] ?? null;
    // Under everything that came along with it.
    const last = drawn.findLast(
      ({ child }) => child.threadKey === anchorKey || starterOf(child.threadKey) === anchorKey,
    );
    line = { rowKey: last?.child.threadKey ?? rowKey, edge: "bottom" };
  }
  if (underKey === parentKey) {
    const place = siblings.indexOf(sourceKey);
    if (beforeKey === sourceKey || beforeKey === (siblings[place + 1] ?? null)) return null;
  }
  return under(underKey, beforeKey, line);
}
