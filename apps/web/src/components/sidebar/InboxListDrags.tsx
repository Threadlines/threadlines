import { parseScopedThreadKey } from "@threadlines/client-runtime";
import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";

import { usePointerDrag, type PointerDragPoint } from "../../hooks/usePointerDrag";
import { dragReorderVisual, usePointerDragReorder } from "../../hooks/usePointerDragReorder";
import { dragBringsFiles, readDroppedFiles } from "../../lib/pictureDrag";
import { cn } from "../../lib/utils";
import { filesOverRow } from "./InboxLiveList";
import type {
  InboxDragHandle,
  InboxDragStore,
  InboxGroupDragView,
  InboxGroupReorder,
  InboxThreadDrag,
  InboxThreadDragView,
} from "./InboxLiveList";
import { useThreadHoverCardHandle } from "./ThreadHoverCard";
import { type InboxDropLine, type InboxDropSpot, resolveInboxDrop } from "./threadDrag.logic";
import { useDropOnThread } from "./useDropOnThread";

interface MeasuredRow {
  readonly key: string;
  readonly familyKey: string;
  readonly box: DOMRect;
}

/** The thread rows as they are drawn, top to bottom, each with the top-level row it sits under. */
function measureThreadRows(list: HTMLElement): MeasuredRow[] {
  let familyKey: string | null = null;
  return Array.from(list.querySelectorAll<HTMLElement>("[data-inbox-row-key]")).flatMap((row) => {
    const key = row.getAttribute("data-inbox-row-key")!;
    if (row.hasAttribute("data-inbox-live-row")) familyKey = key;
    return familyKey === null ? [] : [{ key, familyKey, box: row.getBoundingClientRect() }];
  });
}

const holds = (box: DOMRect, point: PointerDragPoint) =>
  point.x >= box.left && point.x < box.right && point.y >= box.top && point.y < box.bottom;

/** Where the insertion line goes, in the list's own coordinates. */
function lineTopOf(line: InboxDropLine, rows: readonly MeasuredRow[], list: HTMLElement) {
  const box = rows.find((row) => row.key === line.rowKey)?.box;
  if (box === undefined) return null;
  return (line.edge === "top" ? box.top : box.bottom) - list.getBoundingClientRect().top;
}

/** Where each item sits, in the scroller's own coordinates, which scrolling doesn't change. */
function measureItems(
  order: readonly string[],
  elementByKey: ReadonlyMap<string | null, HTMLElement>,
  scroller: HTMLElement | null,
) {
  const origin = scroller === null ? 0 : scroller.getBoundingClientRect().top;
  const scrolled = scroller === null ? 0 : scroller.scrollTop;
  return {
    order,
    bounds: order.map((key) => {
      const box = elementByKey.get(key)!.getBoundingClientRect();
      return { start: box.top - origin + scrolled, size: box.height };
    }),
  };
}

function listItems(list: HTMLElement, attribute: string) {
  return new Map(
    Array.from(list.querySelectorAll<HTMLElement>(`[${attribute}]`)).map(
      (element) => [element.getAttribute(attribute), element] as const,
    ),
  );
}

// A drag owns the row, not its controls: a press on a button, a link or the
// rename box stays theirs.
const NOT_A_DRAG_HANDLE = "button, a, input, textarea";
/** The rows a drag can start on: a thread here, at the top level or under another. */
const DRAG_ROW = "[data-inbox-live-row], [data-inbox-child-row='local']";

/** The rows files can be dropped on: every thread with its own chat in this window. */
const FILE_DROP_ROW = "[data-inbox-live-row], [data-inbox-child-row='local']";

/**
 * Pictures and files held over a thread's row go into that thread's draft,
 * from a chat, another window or another app. The browser's own drag brings
 * them, so the list hears of it through that drag's events alone.
 */
function useFileDropsOnRows(listRef: React.RefObject<HTMLUListElement | null>) {
  const dropOnThread = useDropOnThread();
  useEffect(() => {
    const list = listRef.current;
    if (list === null) return;
    const rowOf = (event: DragEvent) =>
      event.target instanceof Element ? event.target.closest<HTMLElement>(FILE_DROP_ROW) : null;
    const onDragOver = (event: DragEvent) => {
      if (event.dataTransfer === null || !dragBringsFiles(event.dataTransfer)) return;
      const row = rowOf(event);
      // Taken all over the list, so a drop between two rows doesn't open the file here.
      event.preventDefault();
      event.dataTransfer.dropEffect = row === null ? "none" : "copy";
      filesOverRow.set(row?.getAttribute("data-inbox-row-key") ?? null);
    };
    const onDragLeave = (event: DragEvent) => {
      if (event.relatedTarget instanceof Node && list.contains(event.relatedTarget)) return;
      filesOverRow.set(null);
    };
    const onDrop = (event: DragEvent) => {
      if (event.dataTransfer === null || !dragBringsFiles(event.dataTransfer)) return;
      event.preventDefault();
      filesOverRow.set(null);
      const row = rowOf(event);
      const threadRef = parseScopedThreadKey(row?.getAttribute("data-inbox-row-key") ?? "");
      if (row === null || threadRef === null) return;
      const isOpen = row.querySelector("[data-active='true']") !== null;
      void dropOnThread(threadRef, readDroppedFiles(event.dataTransfer), isOpen);
    };
    list.addEventListener("dragover", onDragOver);
    list.addEventListener("dragleave", onDragLeave);
    list.addEventListener("drop", onDrop);
    return () => {
      list.removeEventListener("dragover", onDragOver);
      list.removeEventListener("dragleave", onDragLeave);
      list.removeEventListener("drop", onDrop);
      filesOverRow.set(null);
    };
  }, [dropOnThread, listRef]);
}

/** The relative box around the scrolling list, where the way out floats over its foot. */
const LIST_FRAME = "[data-inbox-list-frame]";

/**
 * The live list's drags, of threads and of groups: what a press on a row or a
 * header starts, and what floats over the list while it lasts. The rows follow
 * it through the two stores. Loaded once the list has drawn (InboxLiveList.tsx).
 */
export function InboxListDrags(props: {
  readonly handleRef: React.Ref<InboxDragHandle>;
  readonly listRef: React.RefObject<HTMLUListElement | null>;
  readonly store: InboxDragStore<InboxThreadDragView>;
  readonly groupStore: InboxDragStore<InboxGroupDragView>;
  readonly threadDrag: InboxThreadDrag | null;
  readonly groupReorder: InboxGroupReorder | null;
  readonly layoutKey: string;
}) {
  const { handleRef, listRef, store, groupStore, threadDrag, groupReorder, layoutKey } = props;
  useFileDropsOnRows(listRef);
  const scrollContainer = () =>
    listRef.current?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? null;
  const view = useSyncExternalStore(store.subscribe, store.get);
  const outRef = useRef<HTMLDivElement | null>(null);
  /** Works out what letting go at `point` would do, from the rows as they are drawn now. */
  const follow = (point: PointerDragPoint) => {
    const list = listRef.current;
    const current = store.get();
    if (threadDrag === null || list === null || current === null) return;
    const rows = measureThreadRows(list);
    const out = outRef.current?.getBoundingClientRect();
    const seen = list.closest(LIST_FRAME)?.getBoundingClientRect();
    let spot: InboxDropSpot | null = null;
    if (out !== undefined && holds(out, point)) {
      spot = { kind: "out" };
    } else if (seen === undefined || holds(seen, point)) {
      const row = rows.find(({ box }) => holds(box, point));
      if (row !== undefined) {
        spot = {
          kind: "row",
          rowKey: row.key,
          familyKey: row.familyKey,
          fraction: (point.y - row.box.top) / row.box.height,
        };
      } else {
        const above = rows.findLast(({ box }) => box.bottom <= point.y);
        if (above !== undefined) spot = { kind: "after", familyKey: above.familyKey };
      }
    }
    const rules = threadDrag.rulesOf(current.threadKey);
    const drop =
      spot === null || rules === null ? null : resolveInboxDrop(current.threadKey, spot, rules);
    const line = drop?.kind === "under" || drop?.kind === "reorder" ? drop.line : null;
    store.set({
      ...current,
      point,
      drop,
      lineTop: line === null ? null : lineTopOf(line, rows, list),
    });
  };
  const { beginDrag, suppressDragClick } = usePointerDrag<string>({
    onStart: (threadKey, point) => {
      const list = listRef.current;
      if (threadDrag === null || list === null || store.get() !== null) return false;
      if (!threadDrag.canDrag(threadKey)) return false;
      const rows = measureThreadRows(list);
      store.set({
        threadKey,
        title: threadDrag.titleOf(threadKey),
        sourceKeys: new Set([
          threadKey,
          ...rows.flatMap((row) => (row.familyKey === threadKey ? [row.key] : [])),
        ]),
        point,
        outFrame: threadDrag.isUnderAnother(threadKey) ? list.closest(LIST_FRAME) : null,
        drop: null,
        lineTop: null,
        landing: false,
      });
      return true;
    },
    onMove: follow,
    onDrop: () => {
      const current = store.get();
      const drop = current?.drop ?? null;
      if (threadDrag === null || current === null || drop === null || drop.kind === "refused") {
        store.set(null);
        return;
      }
      const landing = { ...current, landing: true };
      store.set(landing);
      void Promise.resolve(threadDrag.onDrop(current.threadKey, drop)).finally(() => {
        if (store.get() === landing) store.set(null);
      });
    },
    onCancel: () => store.set(null),
    scrollContainer,
  });
  const groupDragListHeightRef = useRef(0);
  const groupDrag = usePointerDragReorder<string>({
    axis: "y",
    measure: (groupKey) => {
      const list = listRef.current;
      if (list === null) return null;
      groupDragListHeightRef.current = list.offsetHeight;
      const elementByKey = listItems(list, "data-inbox-reorder-group");
      const measured = measureItems(
        [...elementByKey.keys()].flatMap((key) => (key === null ? [] : [key])),
        elementByKey,
        scrollContainer(),
      );
      // The held group rides as just its header, so a long one doesn't cover the
      // list. Everything after it moves up by what that takes away.
      const from = measured.order.indexOf(groupKey);
      const own = measured.bounds[from];
      const header = elementByKey
        .get(groupKey)
        ?.querySelector("[data-inbox-group-header]")
        ?.getBoundingClientRect().height;
      if (own === undefined || header === undefined) return measured;
      return {
        order: measured.order,
        bounds: measured.bounds.map((box, index) =>
          index === from
            ? { start: box.start, size: header }
            : index > from
              ? { start: box.start - (own.size - header), size: box.size }
              : box,
        ),
      };
    },
    onReorder: groupReorder?.onMove,
    layoutKey,
    scrollContainer,
  });

  // Rows that came, went or moved under a still pointer: what it is over now is
  // what letting go does.
  const followRef = useRef(follow);
  followRef.current = follow;
  useLayoutEffect(() => {
    const current = store.get();
    if (current !== null && !current.landing) followRef.current(current.point);
  }, [layoutKey, store]);

  // In the frame the drag changed, so the groups never draw a step behind it.
  const heldGroup = groupDrag.drag;
  useLayoutEffect(() => {
    groupStore.set(
      heldGroup === null
        ? null
        : {
            visualOf: (groupKey) => dragReorderVisual(heldGroup, groupKey),
            listHeight: groupDragListHeightRef.current,
          },
    );
  }, [groupStore, heldGroup]);
  useEffect(
    () => () => {
      store.set(null);
      groupStore.set(null);
    },
    [groupStore, store],
  );

  // A card already open would sit over the row being moved.
  const hoverCard = useThreadHoverCardHandle();
  const draggingThread = view !== null && !view.landing;
  const dragging = draggingThread || heldGroup !== null;
  useEffect(() => {
    if (dragging) hoverCard?.close();
  }, [dragging, hoverCard]);

  const { beginDrag: beginGroupDrag, suppressDragClick: suppressGroupClick } = groupDrag;
  useImperativeHandle(
    handleRef,
    () => ({
      pressRow: (event) => {
        const target = event.target as Element;
        if (target.closest(NOT_A_DRAG_HANDLE)) return;
        const threadKey = target.closest(DRAG_ROW)?.getAttribute("data-inbox-row-key");
        if (threadKey != null) beginDrag(threadKey, event);
      },
      pressGroup: beginGroupDrag,
      suppressClick: (event) => {
        suppressDragClick(event);
        suppressGroupClick(event);
      },
    }),
    [beginDrag, beginGroupDrag, suppressDragClick, suppressGroupClick],
  );

  if (!draggingThread) return null;
  return (
    <>
      {view.lineTop !== null ? (
        <li
          aria-hidden="true"
          data-testid="inbox-drop-line"
          className={cn(
            "pointer-events-none absolute right-3 z-10 h-0.5 -translate-y-1/2 list-none rounded-full bg-info-foreground",
            view.drop?.kind === "reorder" ? "left-3" : "left-[30px]",
          )}
          style={{ top: view.lineTop }}
        />
      ) : null}
      <ThreadDragOverlay view={view} outRef={outRef} />
    </>
  );
}

/** The widest the label at the pointer gets, so it can be kept inside the window. */
const DRAG_LABEL_MAX_PX = 240;

/** What floats over the list during a thread drag: the label at the pointer, and the way out. */
function ThreadDragOverlay({
  view,
  outRef,
}: {
  readonly view: InboxThreadDragView;
  readonly outRef: React.RefObject<HTMLDivElement | null>;
}) {
  const { point, drop } = view;
  const left = Math.max(4, Math.min(point.x + 12, window.innerWidth - DRAG_LABEL_MAX_PX - 4));
  return (
    <>
      {createPortal(
        <div
          role="status"
          data-testid="inbox-drag-label"
          className="pointer-events-none fixed top-0 left-0 z-50 flex w-max flex-col rounded-lg border border-border/75 bg-popover px-2.5 py-1.5 text-xs text-popover-foreground select-none elevate-popover"
          style={{
            maxWidth: DRAG_LABEL_MAX_PX,
            transform: `translate(${left}px, ${point.y + 14}px)`,
          }}
        >
          <span className="truncate font-medium">{view.title}</span>
          {drop?.kind === "refused" ? (
            <span className="text-[11px] leading-4 text-muted-foreground">{drop.reason}</span>
          ) : null}
        </div>,
        document.body,
      )}
      {view.outFrame !== null
        ? createPortal(
            <div className="pointer-events-none absolute inset-x-2 bottom-2 z-30 rounded-lg bg-popover elevate-popover">
              <div
                ref={outRef}
                data-testid="inbox-drop-out"
                className={cn(
                  "rounded-lg border border-dashed px-3 py-2 text-center text-xs select-none",
                  drop?.kind === "out"
                    ? "border-info-foreground/60 bg-info-foreground/13 text-info-foreground"
                    : "border-border text-muted-foreground",
                )}
              >
                Drop here to make it its own thread
              </div>
            </div>,
            view.outFrame,
          )
        : null}
    </>
  );
}
