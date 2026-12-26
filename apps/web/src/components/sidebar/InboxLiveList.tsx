import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import type { PointerDragPoint } from "../../hooks/usePointerDrag";
import type { DragReorderVisual } from "../../hooks/usePointerDragReorder";
import { lazyWithPreload } from "../../lib/lazyWithPreload";
import { OptionalChunk } from "../../lib/OptionalChunk";
import { cn } from "../../lib/utils";
import type { InboxDrop, InboxDropRules } from "./threadDrag.logic";

/** What the list needs to let thread rows be dragged onto and between one another. */
export interface InboxThreadDrag {
  /** Whether it can go anywhere at all. */
  readonly canDrag: (threadKey: string) => boolean;
  readonly titleOf: (threadKey: string) => string;
  /** Whether it sits under another thread, so the list offers a way out. */
  readonly isUnderAnother: (threadKey: string) => boolean;
  /** What decides where it can land now; null for one that is gone. */
  readonly rulesOf: (threadKey: string) => InboxDropRules | null;
  /** Does it. The row stays dimmed until this settles. */
  readonly onDrop: (threadKey: string, drop: InboxDrop) => Promise<void> | void;
}

/** What the list needs to let group headers be dragged, in any sort. */
export interface InboxGroupReorder {
  readonly onMove: (groupKey: string, toIndex: number) => void;
}

/** A thread drag as it stands. */
export interface InboxThreadDragView {
  readonly threadKey: string;
  readonly title: string;
  /** The rows that go with it, itself included. */
  readonly sourceKeys: ReadonlySet<string>;
  readonly point: PointerDragPoint;
  /** Where the way out floats, for a thread that is under another one. */
  readonly outFrame: HTMLElement | null;
  readonly drop: InboxDrop | null;
  /** Where the insertion line goes, down the list. */
  readonly lineTop: number | null;
  /** Let go: the row stays dimmed until the move has landed. */
  readonly landing: boolean;
}

/** A group drag as it stands. */
export interface InboxGroupDragView {
  readonly visualOf: (groupKey: string) => DragReorderVisual | null;
  /** How tall the list was when it began. */
  readonly listHeight: number;
}

/** What the list hands its drags: presses to start one from, and the click one ends on. */
export interface InboxDragHandle {
  readonly pressRow: (event: React.PointerEvent) => void;
  readonly pressGroup: (groupKey: string, event: React.PointerEvent) => void;
  readonly suppressClick: (event: React.MouseEvent) => void;
}

/** Lets each row follow a drag alone, so a frame redraws only the rows it changes. */
export interface InboxDragStore<View> {
  readonly get: () => View | null;
  readonly set: (view: View | null) => void;
  readonly subscribe: (listener: () => void) => () => void;
}

function createDragStore<View>(): InboxDragStore<View> {
  let view: View | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => view,
    set: (next) => {
      if (next === view) return;
      view = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const ThreadDragContext = createContext(createDragStore<InboxThreadDragView>());

/** What a group follows where none can be dragged: nothing. */
const NO_GROUP_DRAG = createDragStore<InboxGroupDragView>();
/** Null where groups can't be dragged. */
const GroupDragContext = createContext<{
  readonly store: InboxDragStore<InboxGroupDragView>;
  readonly press: (groupKey: string, event: React.PointerEvent) => void;
} | null>(null);

/** The row that files or a picture are held over, by its thread's key. */
export const filesOverRow = createDragStore<string>();

/** What a row being dragged, or dragged onto, shows. `files`: what is held over it is not a thread. */
export type InboxRowDragState = "dragged" | "target" | "files" | null;

/** How this row takes part in the drag under way, or null. */
export function useInboxRowDrag(threadKey: string): InboxRowDragState {
  const store = useContext(ThreadDragContext);
  const holdsFiles = useSyncExternalStore(
    filesOverRow.subscribe,
    () => filesOverRow.get() === threadKey,
  );
  const state = useSyncExternalStore(store.subscribe, () => {
    const view = store.get();
    if (view === null) return null;
    if (view.sourceKeys.has(threadKey)) return "dragged";
    return view.drop?.kind === "under" &&
      view.drop.line === null &&
      view.drop.underKey === threadKey &&
      !view.landing
      ? "target"
      : null;
  });
  return holdsFiles ? "files" : state;
}

/** Marks a row's list item for the drag; `data-inbox-row-key` is how the list finds it. */
export const inboxDragRowProps = (threadKey: string, state: InboxRowDragState) => ({
  "data-inbox-row-key": threadKey,
  "data-dragging": state === "dragged" ? "true" : undefined,
  "data-drop-target": state === "target" || state === "files" ? "true" : undefined,
});

/** Cmd, Ctrl and Shift clicks select rows, and a finger scrolls, swipes or holds for the menu. */
const startsDrag = (event: React.PointerEvent) =>
  event.pointerType !== "touch" &&
  !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);

const InboxListDragsLazy = lazyWithPreload(() =>
  import("./InboxListDrags").then((module) => module.InboxListDrags),
);
/** Fetches the drags' code ahead of the list, which otherwise does so once it has drawn. */
export const preloadInboxListDrags = InboxListDragsLazy.preload;

/**
 * The inbox's live list. Its drags (InboxListDrags.tsx) redraw only the rows
 * they change: the sidebar around it, and the other rows, don't render for them.
 *
 * A thread row is dragged with a small label at the pointer, and the list stays
 * put: rows that slid away could not be dropped on. Mouse and pen only: a
 * finger's swipes and press-and-hold menu already belong to the row, and that
 * menu moves threads on a phone.
 */
export function InboxLiveList(props: {
  readonly threadDrag: InboxThreadDrag | null;
  readonly groupReorder: InboxGroupReorder | null;
  /** Changes when a row's place or height does: a group's drag ends, a thread's reads the rows again. */
  readonly layoutKey: string;
  readonly children: ReactNode;
}) {
  const { threadDrag, groupReorder, layoutKey } = props;
  const listRef = useRef<HTMLUListElement | null>(null);
  const handleRef = useRef<InboxDragHandle | null>(null);
  const [store] = useState(createDragStore<InboxThreadDragView>);
  const [groupStore] = useState(createDragStore<InboxGroupDragView>);
  const draggingThread = useSyncExternalStore(
    store.subscribe,
    () => store.get()?.landing === false,
  );
  const groupDrag = useSyncExternalStore(groupStore.subscribe, groupStore.get);
  const movesGroups = groupReorder !== null;
  const pressGroup = useCallback(
    (groupKey: string, event: React.PointerEvent) => handleRef.current?.pressGroup(groupKey, event),
    [],
  );
  const groupContext = useMemo(
    () => (movesGroups ? { store: groupStore, press: pressGroup } : null),
    [groupStore, movesGroups, pressGroup],
  );

  return (
    <GroupDragContext.Provider value={groupContext}>
      <ThreadDragContext.Provider value={store}>
        <ul
          ref={listRef}
          data-testid="inbox-thread-list"
          data-inbox-live-list
          // Rows ignore the pointer while one rides it: no hover fills or cards
          // firing underneath, and the list itself shows the grab.
          className={cn(
            "relative",
            (draggingThread || groupDrag !== null) && "cursor-grabbing [&>*]:pointer-events-none",
          )}
          onPointerDown={(event) => {
            if (threadDrag !== null && startsDrag(event)) handleRef.current?.pressRow(event);
          }}
          onClickCapture={(event) => handleRef.current?.suppressClick(event)}
          // A project's picture would otherwise start the browser's own image drag.
          onDragStart={(event) => event.preventDefault()}
          // A group riding as its header leaves the list shorter. Holding the
          // height keeps the scroller from jumping, during the drag or after a cancel.
          {...(groupDrag !== null ? { style: { minHeight: groupDrag.listHeight } } : {})}
        >
          {props.children}
          {/* Without its code (offline, say) rows just can't be dragged. */}
          <OptionalChunk>
            <InboxListDragsLazy.Component
              handleRef={handleRef}
              listRef={listRef}
              store={store}
              groupStore={groupStore}
              threadDrag={threadDrag}
              groupReorder={groupReorder}
              layoutKey={layoutKey}
            />
          </OptionalChunk>
        </ul>
      </ThreadDragContext.Provider>
    </GroupDragContext.Provider>
  );
}

/** How an item being dragged, or sliding out of its way, draws itself. */
function dragItemProps(visual: DragReorderVisual | null) {
  return {
    "data-dragging": visual?.kind === "dragged" ? "true" : undefined,
    className: cn(
      "relative",
      // The held item rides over its neighbours; everyone else slides. It only
      // transitions while settling: under the pointer it must track, not chase.
      // Its fill is see-through on its own, so it's laid over the sidebar's: what
      // it passes over must not show through.
      visual?.kind === "dragged" &&
        "z-10 rounded-md bg-sidebar bg-linear-to-b from-sidebar-accent to-sidebar-accent shadow-md",
      visual !== null &&
        (visual.kind === "shifted" || visual.settling) &&
        "transition-transform duration-150 ease-out",
    ),
    ...(visual ? { style: { transform: `translateY(${visual.offset}px)` } } : {}),
  };
}

/**
 * A group's header and everything under it, moving as one while the list is
 * grouped. The header is the handle: its whole row folds the group on a click,
 * and the travel a drag needs is what tells the two apart. Mouse and pen only,
 * since a finger on a header is scrolling; the header's press-and-hold menu has
 * Move up and Move down.
 */
export function InboxReorderGroup(props: {
  readonly groupKey: string;
  readonly children: ReactNode;
}) {
  const context = useContext(GroupDragContext);
  const store = context?.store ?? NO_GROUP_DRAG;
  const drag = useSyncExternalStore(store.subscribe, store.get);
  if (context === null) {
    return <>{props.children}</>;
  }
  const { groupKey } = props;
  const visual = drag?.visualOf(groupKey) ?? null;
  const itemProps = dragItemProps(visual);
  return (
    <li
      data-inbox-reorder-group={groupKey}
      {...itemProps}
      className={cn(
        itemProps.className,
        // Riding as its header; see the measure above. The rows stay mounted.
        visual?.kind === "dragged" && "[&>ul>*:not([data-inbox-group-header])]:hidden",
      )}
      onPointerDown={(event) => {
        if (!startsDrag(event)) return;
        if (!(event.target as Element).closest("[data-inbox-group-header]")) return;
        context.press(groupKey, event);
      }}
    >
      <ul>{props.children}</ul>
    </li>
  );
}
