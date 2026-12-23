import {
  type PointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import type { InboxLiveRow } from "../Sidebar.logic";
import {
  arrangeByTurn,
  type InboxTurn,
  nextOpenTurn,
  NO_OPEN_TURN,
  type OpenTurn,
  type TurnEntry,
  type TurnPlaces,
  turnPlacesOf,
  type TurnRow,
} from "./yourTurn.logic";

/**
 * How long a resting pointer keeps the rows where they are. Longer than it
 * takes to read a row and click it, and short enough that a pointer left over
 * the list can't keep a new question from reaching the top.
 */
const RESTING_POINTER_HOLD_MS = 5_000;

const SLIDE_MS = 220;

/**
 * What the last list drawn held for the open thread. On a phone the sidebar
 * closes, and unmounts, each time a thread is opened from it.
 */
let lastOpenTurn = NO_OPEN_TURN;

/**
 * When the user last had each thread open since the app loaded, so one they
 * have just read is among the few "Idle" shows. No state: a time only matters
 * once its thread is closed, and opening another one renders the list.
 */
const lastOpenMs = new Map<string, number>();

/**
 * The thread open in the chat, and what holds it in "Your turn"
 * (`OpenTurn`). Nothing while the list isn't sorted by turn.
 */
export function useOpenTurn(input: {
  readonly enabled: boolean;
  readonly openThreadKey: string | null;
  readonly entry: TurnEntry | undefined;
}): OpenTurn {
  const [stored, setStored] = useState(() => lastOpenTurn);
  const open = input.enabled
    ? nextOpenTurn(stored, input.openThreadKey, input.entry)
    : NO_OPEN_TURN;
  if (open !== stored) setStored(open);
  useEffect(() => {
    lastOpenTurn = open;
  }, [open]);
  return open;
}

export interface InboxTurns<E extends TurnEntry> {
  /** The live rows in drawn order; null while the list isn't sorted by turn. */
  readonly rows: readonly TurnRow<E>[] | null;
  /** Goes on the list, so its rows hold still under the pointer. */
  readonly holdProps: {
    readonly onPointerMove: (event: PointerEvent) => void;
    readonly onPointerLeave: () => void;
  };
  /** Lets the rows go where they belong now: the user just moved one. */
  readonly release: () => void;
  /** Set while the rows are held, and another one for each hold. */
  readonly hold: object | null;
}

/**
 * The live rows sorted by whose turn it is, for the experimental sidebar. A
 * row moves when its thread stops or starts, and that must not happen under a
 * pointer about to click it: from the first movement over the list the rows
 * stay where they were drawn, until the pointer leaves or rests. Touch holds
 * nothing, since a finger is only there while it taps.
 */
export function useInboxTurns<E extends TurnEntry>(input: {
  readonly enabled: boolean;
  readonly rows: readonly InboxLiveRow<E>[];
  readonly open: OpenTurn;
  /** The thread open in the chat, on another computer too. */
  readonly openKey: string | null;
  /** What the list shows (projects, computer, sort). Another choice ends a hold. */
  readonly scopeKey: string;
}): InboxTurns<E> {
  const { enabled, open, openKey, rows, scopeKey } = input;
  const [held, setHeld] = useState<{
    readonly places: TurnPlaces;
    readonly scopeKey: string;
  } | null>(null);
  const places = held?.scopeKey === scopeKey ? held.places : null;
  const arranged = useMemo(
    () => (enabled ? arrangeByTurn(rows, { open, places, visits: { openKey, lastOpenMs } }) : null),
    [enabled, open, openKey, places, rows],
  );
  const drawnRef = useRef(arranged);
  useLayoutEffect(() => {
    drawnRef.current = arranged;
  }, [arranged]);
  // At every render: what other threads do while this one is open must not
  // count as later than the reading of it.
  useLayoutEffect(() => {
    if (enabled && openKey !== null) lastOpenMs.set(openKey, Date.now());
  });

  const movedAtRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const release = useCallback(() => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
    setHeld(null);
  }, []);
  // Switched off, scoped elsewhere or unmounted under the pointer: no leave
  // event follows.
  useEffect(() => release, [enabled, release, scopeKey]);

  const onPointerMove = useCallback(
    (event: PointerEvent) => {
      if (event.pointerType !== "mouse" || drawnRef.current === null) return;
      movedAtRef.current = performance.now();
      if (timerRef.current !== null) return;
      setHeld({ places: turnPlacesOf(drawnRef.current), scopeKey });
      const check = () => {
        const restedMs = performance.now() - movedAtRef.current;
        if (restedMs >= RESTING_POINTER_HOLD_MS) release();
        else timerRef.current = setTimeout(check, RESTING_POINTER_HOLD_MS - restedMs);
      };
      timerRef.current = setTimeout(check, RESTING_POINTER_HOLD_MS);
    },
    [release, scopeKey],
  );
  const holdProps = useMemo(
    () => ({ onPointerMove, onPointerLeave: release }),
    [onPointerMove, release],
  );
  return { rows: arranged, holdProps, release, hold: places };
}

/** `value` as it was when the rows were held, for as long as they are. */
export function useHeldValue<T>(value: T, hold: object | null): T {
  const [held, setHeld] = useState<{ readonly hold: object; readonly value: T } | null>(null);
  if (hold === null) {
    if (held !== null) setHeld(null);
    return value;
  }
  if (held?.hold !== hold) {
    setHeld({ hold, value });
    return value;
  }
  return held.value;
}

/**
 * The requests above the rows, held as the rows are: a new one waits for the
 * hold to end, since it would put its own Allow where another's just was.
 */
export function useHeldRequests<R>(
  requests: readonly R[],
  keyOf: (request: R) => string,
  hold: object | null,
): readonly R[] {
  const heldKeys = useHeldValue(requests.map(keyOf), hold);
  return hold === null ? requests : requests.filter((request) => heldKeys.includes(keyOf(request)));
}

/**
 * Slides the rows to their new places when one changes section, so the user
 * sees where it went. Goes on the element around the list. Folding, revealing
 * and new rows don't slide: nothing moved but what they made room for.
 * `layoutKey` changes when a row's place or height does.
 */
export function useTurnSlide(
  rows: readonly TurnRow<TurnEntry>[] | null,
  layoutKey: string,
): RefObject<HTMLDivElement | null> {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const drawnRef = useRef<{
    readonly turnByKey: ReadonlyMap<string, InboxTurn>;
    readonly topByItem: ReadonlyMap<Element, number>;
  } | null>(null);
  const rowsRef = useRef(rows);
  useLayoutEffect(() => {
    rowsRef.current = rows;
  }, [rows]);
  useLayoutEffect(() => {
    const list = containerRef.current?.querySelector<HTMLElement>("[data-inbox-live-list]");
    if (!list) {
      drawnRef.current = null;
      return;
    }
    // Offsets, which a slide still running doesn't change. An item keeps its
    // element as it moves, so the element says which one it is.
    const items = Array.from(list.children).filter((item) => item instanceof HTMLElement);
    const before = drawnRef.current;
    const drawn = {
      turnByKey: new Map(
        (rowsRef.current ?? []).map(({ row, turn }) => [row.entry.threadKey, turn] as const),
      ),
      topByItem: new Map(items.map((item) => [item, item.offsetTop - list.offsetTop] as const)),
    };
    drawnRef.current = drawn;
    const changedSection =
      before !== null &&
      [...drawn.turnByKey].some(([threadKey, turn]) => {
        const previous = before.turnByKey.get(threadKey);
        return previous !== undefined && previous !== turn;
      });
    if (!changedSection || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    for (const [item, top] of drawn.topByItem) {
      const previousTop = before.topByItem.get(item);
      if (previousTop === undefined || previousTop === top) continue;
      item.animate([{ transform: `translateY(${previousTop - top}px)` }, { transform: "none" }], {
        duration: SLIDE_MS,
        easing: "cubic-bezier(0.2, 0, 0, 1)",
      });
    }
  }, [layoutKey]);
  return containerRef;
}
