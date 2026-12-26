/**
 * Keeps the chat still while the reader follows an agent at work.
 *
 * A Feed gets shorter when an update shortens and an older one leaves. A chat
 * held at its end would drop by as much, then climb back with the next lines.
 * That room stays empty under the last row instead, and new lines fill it: the
 * agent's name and bars keep their place, and the rows below them slide up.
 */
/** Marks the element in the list's footer that holds the room. */
export const END_ROOM_ATTRIBUTE = "data-chat-end-room";

/** A long note that shortens must not leave the chat half empty. */
const MAX_ROOM_PX = 240;
const MAX_ROOM_OF_VIEW = 0.4;
const SLIDE_MS = 220;
/** Further than this, a row went somewhere else rather than moved up. */
const MAX_SLIDE_PX = 400;
/** The turn's end swaps the working line for the answer's own last line, and
 *  the list measures every row again. */
const TURN_END_MS = 1_000;

/**
 * The room to leave under `height` px of chat that was `held` px at its last
 * paint, its own room included. None while all of it fits the `view`.
 */
export function roomUnderChat({
  height,
  held,
  view,
}: {
  readonly height: number;
  readonly held: number;
  readonly view: number;
}): number {
  if (held <= view) return 0;
  return Math.min(MAX_ROOM_PX, view * MAX_ROOM_OF_VIEW, Math.max(0, held - height));
}

export interface StillEnd {
  /** Puts the chat at its end, right after the list moved its rows and before
   *  that paints. Room opens only for an agent at work. */
  readonly follow: (working: boolean) => void;
  /** The reader took over: what is there now is what to hold next. */
  readonly release: () => void;
  /** The list has yet to measure the room as it is now. Until it does, its own
   *  scrolls go to where the chat ended before, which is not the reader leaving. */
  readonly listIsBehind: () => boolean;
  /** Takes the room away once it is out of sight, or always when `now`. */
  readonly drop: (options?: { readonly now: boolean }) => void;
  readonly dispose: () => void;
}

interface Painted {
  readonly height: number;
  readonly tops: ReadonlyMap<string, number>;
}

export function createStillEnd(scroller: HTMLElement, content: HTMLElement): StillEnd {
  let painted: Painted | null = null;
  let workedAt = Number.NEGATIVE_INFINITY;
  let frame = 0;
  let timer = 0;

  const roomElement = () => content.querySelector<HTMLElement>(`[${END_ROOM_ATTRIBUTE}]`);
  const roomIn = (element: HTMLElement) => Number.parseFloat(element.style.height) || 0;

  const toEnd = () => {
    const end = scroller.scrollHeight - scroller.clientHeight;
    if (Math.abs(end - scroller.scrollTop) > 1) scroller.scrollTop = end;
  };
  // The list can scroll to its end in the same frame, going by the footer it
  // measured before the room changed. This runs after that and before paint.
  let measured: HTMLElement | null = null;
  let measuredRoom = 0;
  const resized = new ResizeObserver(() => {
    if (measured !== null) measuredRoom = roomIn(measured);
    if (painted !== null) toEnd();
  });

  const forget = () => {
    painted = null;
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    frame = 0;
    timer = 0;
  };
  // Heights on the way to a paint are guesses the list corrects before it.
  const rememberPaint = () => {
    if (frame !== 0 || timer !== 0) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      timer = window.setTimeout(() => {
        timer = 0;
        painted = { height: content.getBoundingClientRect().height, tops: rowTops(content) };
      });
    });
  };

  return {
    follow: (working) => {
      const element = roomElement();
      if (element === null) return;
      const now = performance.now();
      if (working) workedAt = now;
      const room = roomIn(element);
      const height = content.getBoundingClientRect().height - room;
      const held = painted?.height ?? height + room;
      const needed = roomUnderChat({ height, held, view: scroller.clientHeight });
      const next = now - workedAt < TURN_END_MS ? needed : Math.min(room, needed);
      if (next !== room) element.style.height = `${next}px`;
      if (element !== measured) {
        if (measured !== null) resized.unobserve(measured);
        resized.observe(element);
        measured = element;
      }
      toEnd();
      if (painted !== null && next > room) slideRows(content, painted.tops);
      if (working || next > 0) rememberPaint();
    },
    release: forget,
    listIsBehind: () => measured !== null && roomIn(measured) !== measuredRoom,
    drop: (options) => {
      // The end it was painted at is not where the reader is any more.
      forget();
      const element = roomElement();
      const room = element === null ? 0 : roomIn(element);
      if (room === 0) return;
      const below = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
      if (options?.now !== true && below < room) return;
      element!.style.height = "";
    },
    dispose: () => {
      forget();
      resized.disconnect();
    },
  };
}

/** Where each drawn row is, by what it shows: an update that shortens is a
 *  row of its own in the place of its note. */
function rowTops(content: HTMLElement): ReadonlyMap<string, number> {
  return new Map(
    [...content.querySelectorAll<HTMLElement>("[data-timeline-row-id]")].map((row) => [
      rowKey(row),
      rowTop(row),
    ]),
  );
}

function rowKey(row: HTMLElement): string {
  const updateId = row.querySelector<HTMLElement>("[data-feed-update-of]")?.dataset.feedUpdateOf;
  return updateId ?? row.dataset.timelineRowId!;
}

/** Of the element the list places, which a slide does not move. */
function rowTop(row: HTMLElement): number {
  return (row.parentElement ?? row).getBoundingClientRect().top;
}

function slideRows(content: HTMLElement, from: ReadonlyMap<string, number>): void {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const rows = [...content.querySelectorAll<HTMLElement>("[data-timeline-row-id]")];
  const moves = rows.map((row) => ({
    row,
    by: (from.get(rowKey(row)) ?? Number.NaN) - rowTop(row),
  }));
  for (const { row, by } of moves) {
    if (!(Math.abs(by) >= 1) || Math.abs(by) > MAX_SLIDE_PX) continue;
    row.animate([{ transform: `translateY(${by}px)` }, { transform: "none" }], {
      duration: SLIDE_MS,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
    });
  }
}
