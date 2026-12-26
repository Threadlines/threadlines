/**
 * What the reader opened in a transcript (a review, a long message, a run of
 * steps), and finding the one that fills the view so it can be closed from
 * there (ShowLessButton).
 *
 * What opens inside one row marks the element around both its toggle and what
 * it opened with `data-open-fold`, whose value says at which end the toggle
 * is. What opens into rows of its own is an OpenSection instead: by the time
 * the reader wants to close it, the list may have dropped the row that does.
 */
import type { SideTurnId } from "@threadlines/contracts";

import { DEFAULT_SCROLL_END_TOLERANCE_PX } from "../ChatView.logic";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";
import { REVEAL_VIEW_POSITION } from "./timelineReveal";

/** Where an open fold's toggle is: above what it opened, or under it. */
export type OpenFoldToggle = "header" | "footer";

/** A run of timeline rows opened by the first one. */
export interface OpenSection {
  readonly headId: string;
  readonly lastId: string;
  /** The one it is in, such as the notes around a review. */
  readonly outer?: OpenSection | undefined;
}

/** What "Show less" would close. */
export type OpenPart =
  | { readonly kind: "fold"; readonly fold: HTMLElement; readonly toggle: HTMLElement }
  | { readonly kind: "section"; readonly section: OpenSection };

export const NO_OPEN_SECTIONS: ReadonlyMap<string, OpenSection> = new Map();

// Menus and popovers say whether they are open too, but move nothing.
const TOGGLE = "[aria-expanded]:not([aria-haspopup])";
const OPEN_TOGGLE = '[aria-expanded="true"]:not([aria-haspopup])';

/** The toggle a click landed on, if it opens or closes something in `container`. */
export function clickedFoldToggle(target: EventTarget, container: Element): HTMLElement | null {
  const toggle = target instanceof Element ? target.closest<HTMLElement>(TOGGLE) : null;
  return toggle !== null && container.contains(toggle) ? toggle : null;
}

function toggleOfFold(fold: HTMLElement): HTMLElement | null {
  const toggles = fold.querySelectorAll<HTMLElement>(OPEN_TOGGLE);
  const footer = fold.dataset.openFold === ("footer" satisfies OpenFoldToggle);
  return toggles[footer ? toggles.length - 1 : 0] ?? null;
}

/**
 * The fold a toggle under its text is about to close, when it starts above the
 * view: closing it would leave the reader somewhere past it.
 */
export function foldClosingFromBelow(
  toggle: HTMLElement,
  scroller: HTMLElement,
): HTMLElement | null {
  const fold = toggle.closest<HTMLElement>("[data-open-fold]");
  return fold !== null &&
    fold.dataset.openFold === ("footer" satisfies OpenFoldToggle) &&
    toggleOfFold(fold) === toggle &&
    fold.getBoundingClientRect().top < scroller.getBoundingClientRect().top
    ? fold
    : null;
}

/** The scroll that shows what a click opened, once that is drawn. */
export interface FoldReveal {
  /** 0 when it is in view as it is, or the click closed something. */
  readonly distance: number;
  readonly animated: boolean;
  /** The end of the transcript is in view after it. */
  readonly showsEnd: boolean;
}

/**
 * Says how to show what a toggle low in the view opens, which would otherwise
 * start out of sight: scroll up to all of it, but never so far that the toggle
 * leaves. Anything higher up opens in place.
 */
export function onceFoldDrawn(
  toggle: HTMLElement,
  scroller: HTMLElement,
  reveal: (reveal: FoldReveal) => void,
): void {
  const opens = toggle.getAttribute("aria-expanded") !== "true";
  const view = scroller.getBoundingClientRect();
  const { top, bottom } = toggle.getBoundingClientRect();
  const isLow = bottom > view.top + (view.height * 2) / 3;
  const heightBefore = scroller.scrollHeight;
  const filledView = heightBefore > scroller.clientHeight;
  // The first frame draws it, and the list has measured it by the second.
  window.requestAnimationFrame(() =>
    window.requestAnimationFrame(() => {
      // Another chat took its place. Whoever waits on this can go on.
      if (!scroller.isConnected) {
        reveal({ distance: 0, animated: false, showsEnd: false });
        return;
      }
      const toEnd = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
      // Text that goes on above its toggle can be read on from where it was.
      const isFooter = toggle.closest('[data-open-fold="footer"]') !== null;
      let distance = 0;
      if (opens && isLow && !isFooter) {
        // A transcript that left room in the view grew by more than its height
        // says, and all of what is past the view now is new.
        const pastView = filledView
          ? bottom + scroller.scrollHeight - heightBefore - view.bottom
          : toEnd;
        const toRevealPosition = top - (view.top + view.height * REVEAL_VIEW_POSITION);
        distance = Math.max(0, Math.min(pastView, toRevealPosition));
      }
      reveal({
        distance,
        animated: !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
        showsEnd: toEnd - distance <= DEFAULT_SCROLL_END_TOLERANCE_PX,
      });
    }),
  );
}

/** Scrolls an ordinary scroller to where a fold starts. */
export function scrollToFoldStart(scroller: HTMLElement, fold: HTMLElement): void {
  const view = scroller.getBoundingClientRect();
  scroller.scrollTop +=
    fold.getBoundingClientRect().top - (view.top + view.height * REVEAL_VIEW_POSITION);
}

/**
 * Keeps what a click opens or closes in view in an ordinary scroller; the chat
 * does the same through its list. Returns whether the click did either, and
 * calls `onEndShown` if that leaves the end in view.
 */
export function keepFoldInView(
  target: EventTarget,
  scroller: HTMLElement,
  onEndShown?: () => void,
): boolean {
  const toggle = clickedFoldToggle(target, scroller);
  if (toggle === null) return false;
  const fold = foldClosingFromBelow(toggle, scroller);
  if (fold !== null) scrollToFoldStart(scroller, fold);
  onceFoldDrawn(toggle, scroller, ({ distance, animated, showsEnd }) => {
    if (distance > 0) {
      scroller.scrollBy({ top: distance, behavior: animated ? "smooth" : "auto" });
    }
    if (showsEnd) onEndShown?.();
  });
  return true;
}

/**
 * The innermost open part the reader is in, when closing it takes scrolling:
 * it is taller than the view and its toggle is out of sight. They are in what
 * lies a third of the way down, so the last lines of a part still count.
 */
export function openPartInView(
  scroller: HTMLElement,
  sections: ReadonlyMap<string, OpenSection>,
): OpenPart | null {
  const view = scroller.getBoundingClientRect();
  const readingLine = view.top + view.height / 3;
  const isInView = (element: Element) => {
    const rect = element.getBoundingClientRect();
    return rect.top >= view.top && rect.bottom <= view.bottom;
  };

  let part: OpenPart | null = null;
  // Outer folds come before the ones inside them.
  for (const fold of scroller.querySelectorAll<HTMLElement>("[data-open-fold]")) {
    const rect = fold.getBoundingClientRect();
    if (rect.height <= view.height || rect.top > readingLine || rect.bottom <= readingLine) {
      continue;
    }
    const toggle = toggleOfFold(fold);
    if (toggle !== null && !isInView(toggle)) part = { kind: "fold", fold, toggle };
  }
  if (part !== null || sections.size === 0) return part;

  // The list reuses its elements, so their order says nothing about the rows'.
  let row: HTMLElement | null = null;
  let rowTop = -Infinity;
  for (const candidate of scroller.querySelectorAll<HTMLElement>("[data-timeline-row-id]")) {
    const { top } = candidate.getBoundingClientRect();
    if (top <= readingLine && top > rowTop) {
      row = candidate;
      rowTop = top;
    }
  }
  const takesScrolling = ({ headId, lastId }: OpenSection) => {
    // A row the list has dropped is far out of sight.
    const head = findTimelineRow(scroller, headId);
    if (head === null) return true;
    const toggle = head.querySelector(OPEN_TOGGLE);
    if (toggle === null || isInView(toggle)) return false;
    const last = findTimelineRow(scroller, lastId);
    return (
      last === null ||
      last.getBoundingClientRect().bottom - head.getBoundingClientRect().top > view.height
    );
  };
  let section = sections.get(row?.dataset.timelineRowId ?? "");
  while (section !== undefined && !takesScrolling(section)) section = section.outer;
  return section === undefined ? null : { kind: "section", section };
}

export function findTimelineRow(container: Element, rowId: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(`[data-timeline-row-id="${CSS.escape(rowId)}"]`);
}

/** The toggle in a section's first row, open or closed. */
export function findSectionToggle(headRow: HTMLElement): HTMLElement | null {
  return headRow.querySelector<HTMLElement>(TOGGLE);
}

/**
 * The sections the reader opened, by the id of every row in them: the notes
 * under a "Progress" row, and a review or a side answer under its own row. An
 * answer that opened by itself is not one: closing it was never on their mind.
 */
export function openTimelineSections(
  rows: ReadonlyArray<MessagesTimelineRow>,
  opened: {
    readonly progress: ReadonlySet<string>;
    readonly sideTurns: ReadonlyMap<SideTurnId, boolean>;
  },
): ReadonlyMap<string, OpenSection> {
  if (opened.progress.size === 0 && opened.sideTurns.size === 0) return NO_OPEN_SECTIONS;
  const sections = new Map<string, OpenSection>();
  rows.forEach((head, start) => {
    let end = start;
    if (head.kind === "progress" && head.open) {
      const newestNote = head.noteIds.at(-1);
      end = rows.findIndex(
        (row, index) => index > start && row.kind === "message" && row.message.id === newestNote,
      );
    } else if (
      head.kind === "review-arrival" &&
      head.expanded &&
      opened.sideTurns.get(head.view.sideTurnId) === true
    ) {
      while (isPartOfSideTurn(rows[end + 1], head.view.sideTurnId)) end += 1;
    }
    if (end <= start) return;
    // A review among the notes comes after their row, and keeps its own rows.
    const section = { headId: head.id, lastId: rows[end]!.id, outer: sections.get(head.id) };
    for (let index = start; index <= end; index += 1) sections.set(rows[index]!.id, section);
  });
  return sections;
}

function isPartOfSideTurn(row: MessagesTimelineRow | undefined, sideTurnId: SideTurnId): boolean {
  return (
    (row?.kind === "work" || row?.kind === "message") && row.sideDetail?.sideTurnId === sideTurnId
  );
}
