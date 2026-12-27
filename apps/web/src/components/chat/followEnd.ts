/**
 * Keeps the chat resting on the message box while the reader follows it.
 *
 * A Feed gets shorter when an update shortens and an older one leaves. The
 * update the agent is on keeps its place at the end, and the rows above it
 * glide down to it rather than drop there in one frame.
 */
const GLIDE_MS = 220;

export interface EndFollower {
  /** Puts the chat at its end, right after the list moved its rows and before
   *  that paints. With `glide`, rows a shorter chat brings down glide there. */
  readonly follow: (options: { readonly glide: boolean }) => void;
  /** The rows are about to be somewhere else, for a reason of their own. */
  readonly release: () => void;
}

interface Painted {
  readonly height: number;
  readonly view: number;
  readonly tops: ReadonlyMap<string, number>;
}

export function createEndFollower(scroller: HTMLElement, content: HTMLElement): EndFollower {
  let painted: Painted | null = null;
  let glides: ReadonlyArray<Animation> = [];
  let frame = 0;
  let timer = 0;

  const release = () => {
    painted = null;
    glides = [];
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    frame = 0;
    timer = 0;
  };
  const rememberPaint = () => {
    if (frame !== 0 || timer !== 0) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      timer = window.setTimeout(() => {
        timer = 0;
        glides = [];
        painted = {
          height: content.getBoundingClientRect().height,
          view: scroller.clientHeight,
          tops: rowTops(content),
        };
      });
    });
  };

  return {
    follow: ({ glide }) => {
      const end = scroller.scrollHeight - scroller.clientHeight;
      if (end - scroller.scrollTop > 1) scroller.scrollTop = end;
      if (!glide) {
        release();
        return;
      }
      // Heights on the way to a paint are guesses the list corrects before it.
      for (const started of glides) started.cancel();
      glides =
        painted !== null && painted.height - content.getBoundingClientRect().height > 1
          ? glideRows(scroller, content, painted)
          : [];
      rememberPaint();
    },
    release,
  };
}

/** Where each drawn row is, by what it shows: an update that shortens is a
 *  row of its own in the place of its note. */
function rowTops(content: HTMLElement): ReadonlyMap<string, number> {
  return new Map(drawnRows(content).map(({ key, box }) => [key, boxTop(box)]));
}

/** Each with the box the list places it in. A box clips to its edges, so a row
 *  moved inside one would be cut off: the box is what glides. */
function drawnRows(content: HTMLElement) {
  return [...content.querySelectorAll<HTMLElement>("[data-timeline-row-id]")].map((row) => ({
    key: rowKey(row),
    box: placedBox(row, content),
  }));
}

function placedBox(row: HTMLElement, content: HTMLElement): HTMLElement {
  let box = row;
  while (box.parentElement && box.parentElement.parentElement !== content) box = box.parentElement;
  return box;
}

function rowKey(row: HTMLElement): string {
  const updateId = row.querySelector<HTMLElement>("[data-feed-update-of]")?.dataset.feedUpdateOf;
  return updateId ?? row.dataset.timelineRowId!;
}

/** Where the list placed it, a glide under way left out. */
function boxTop(box: HTMLElement): number {
  return (box.offsetParent?.getBoundingClientRect().top ?? 0) + box.offsetTop;
}

function glideRows(
  scroller: HTMLElement,
  content: HTMLElement,
  from: Painted,
): ReadonlyArray<Animation> {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return [];
  const view = scroller.clientHeight;
  // A message box that changed size since has already moved a full chat's end.
  const endMoved = from.height > from.view ? view - from.view : 0;
  const moves = drawnRows(content).map(({ key, box }) => ({
    box,
    by: (from.tops.get(key) ?? Number.NaN) + endMoved - boxTop(box),
  }));
  return (
    moves
      // Further than the view, a row went somewhere else rather than moved.
      .filter(({ by }) => by <= -1 && by >= -view)
      .map(({ box, by }) =>
        box.animate([{ transform: `translateY(${by}px)` }, { transform: "none" }], {
          duration: GLIDE_MS,
          easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        }),
      )
  );
}
