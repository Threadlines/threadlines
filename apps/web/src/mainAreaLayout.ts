import { type CSSProperties, type RefObject, useEffect, useLayoutEffect } from "react";
import { create } from "zustand";

import { useMediaQuery } from "./hooks/useMediaQuery";
import { useSideStrips } from "./sideStrips";

/**
 * Where the main area sits in the window: the page beside the thread list on
 * the left and the right panel on the right. Layers portaled to the body are
 * fixed to the window, not to the page, so they read this instead: toasts stay
 * beside the right panel, and dialogs, the command palette and the theme trial
 * bar center over the page (the `center-on-main-area` utility in index.css).
 *
 * A store rather than CSS variables on the root: these edges move every frame
 * while the thread list slides or a panel is dragged, and a variable on the
 * root restyles the whole app each time (about 5ms on a near-empty page). Only
 * the layers on screen subscribe, and they carry the values inline.
 */
interface MainAreaBounds {
  /** The page's left edge, in px from the window's left edge. */
  readonly start: number;
  /** How much of the window's right edge the open right panel takes, in px. */
  readonly endInset: number;
  /** How much of it a right panel floating over the page takes, in px (narrow windows). */
  readonly floatingInset: number;
  /** The browser panel shares the page with the chat. */
  readonly browserBesideChat: boolean;
}

const useMainAreaStore = create<MainAreaBounds>()(() => ({
  start: 0,
  endInset: 0,
  floatingInset: 0,
  browserBesideChat: false,
}));

export function readMainAreaBounds(): MainAreaBounds {
  return useMainAreaStore.getState();
}

/** Publishes the page's left edge (0 resets it: no list, no rail). */
export function publishMainAreaStart(start: number): void {
  if (useMainAreaStore.getState().start !== start) useMainAreaStore.setState({ start });
}

/** Publishes the right panel's width (0 while it is closed or gone). */
export function publishMainAreaEndInset(endInset: number): void {
  if (useMainAreaStore.getState().endInset !== endInset) useMainAreaStore.setState({ endInset });
}

/** The chat column's narrowest beside the browser panel: its message box still fits its controls. */
export const MIN_CHAT_WIDTH_BESIDE_BROWSER_PX = 340;
/** What the browser panel keeps before the docked right panel is as narrow as it gets. */
const BROWSER_ROOM_PX = 320;

/** Publishes whether the browser panel shares the page with the chat. */
export function usePublishBrowserBesideChat(isBeside: boolean): void {
  useLayoutEffect(() => {
    if (!isBeside) return undefined;
    useMainAreaStore.setState({ browserBesideChat: true });
    return () => useMainAreaStore.setState({ browserBesideChat: false });
  }, [isBeside]);
}

/**
 * How much of the window's width the docked right panel leaves alone, in px:
 * the thread list, and room for the chat and the browser. Null without the
 * browser, when the panel is as wide as the user made it.
 */
export function useRoomBesideRightPanel(): number | null {
  return useMainAreaStore((bounds) =>
    bounds.browserBesideChat
      ? bounds.start + MIN_CHAT_WIDTH_BESIDE_BROWSER_PX + BROWSER_ROOM_PX
      : null,
  );
}

/** By panel: an MCP app can float beside the chat with the right panel open over it. */
const floatingPanelWidths = new Map<object, number>();

/** Publishes a floating right panel's width (0 once it is closed or gone). */
export function publishFloatingPanelInset(panel: object, width: number): void {
  if (width > 0) floatingPanelWidths.set(panel, width);
  else floatingPanelWidths.delete(panel);
  const floatingInset = Math.max(0, ...floatingPanelWidths.values());
  if (useMainAreaStore.getState().floatingInset !== floatingInset) {
    useMainAreaStore.setState({ floatingInset });
  }
}

/**
 * Publishes where the page starts in the app panel: the right edge of the
 * thread list's slot, or the panel's own left edge while the list is hidden
 * (closed, or a drawer on a phone). The app shell calls it with the panel that
 * holds the list. The slot resizes as the list opens, closes or is dragged,
 * the panel as the window resizes, and the slot itself is swapped when the
 * list turns into a drawer and back.
 */
export function usePublishMainAreaStart(panelRef: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel || typeof ResizeObserver === "undefined") return undefined;
    let listSlot: Element | null = null;
    const publish = () => {
      const nextListSlot = panel.querySelector(":scope > [data-slot='sidebar']");
      if (nextListSlot !== listSlot) {
        if (listSlot) resizeObserver.unobserve(listSlot);
        if (nextListSlot) resizeObserver.observe(nextListSlot);
        listSlot = nextListSlot;
      }
      // A slot that is display:none (narrow windows) measures 0 everywhere.
      const listRight = listSlot?.getBoundingClientRect().right ?? 0;
      publishMainAreaStart(Math.round(Math.max(panel.getBoundingClientRect().left, listRight)));
    };
    const resizeObserver = new ResizeObserver(publish);
    const mutationObserver = new MutationObserver(publish);
    resizeObserver.observe(panel);
    mutationObserver.observe(panel, { childList: true });
    publish();
    return () => {
      resizeObserver.disconnect();
      mutationObserver.disconnect();
      publishMainAreaStart(0);
    };
  }, [panelRef]);
}

/**
 * Inline style for a layer that centers itself with `center-on-main-area`:
 * how far right of the layer's own resting center the page's center sits
 * (negative when it sits left of it). The layer rests centered between the
 * screen's side strips (sideStrips.ts), which is the window's center on every
 * screen without them, so the page's edges are counted from the strips: a
 * list or a panel that covers a strip only pushes the page by what it takes
 * beyond it.
 */
export function useMainAreaCenterStyle(): CSSProperties {
  const strips = useSideStrips();
  const offset = useMainAreaStore((bounds) =>
    Math.round(
      (Math.max(bounds.start - strips.left, 0) - Math.max(bounds.endInset - strips.right, 0)) / 2,
    ),
  );
  return { "--main-area-offset": `${offset}px` } as CSSProperties;
}

/** What a notice needs beside a floating panel: its 20rem, the gap to the panel, and some air. */
const NOTICE_ROOM = "22rem";

/**
 * Where the notices sit at the window's right edge: beside the right panel,
 * docked or floating (`--right-panel-inset`). A floating panel can leave too
 * little room for that; then they go over it (`overPanel`), never under.
 * Notices above a dialog's backdrop (`aboveBackdrop`) keep clear of the dialog:
 * over a docked panel, which the backdrop covers too, and `atBottom`, since a
 * dialog rests in the upper part of the window. Not on a phone, where dialogs
 * come up from the bottom.
 */
export function useNoticePlacement(aboveBackdrop: boolean): {
  readonly style: CSSProperties;
  readonly overPanel: boolean;
  readonly atBottom: boolean;
} {
  const isWide = useMediaQuery("sm");
  const dockedInset = useMainAreaStore((bounds) => bounds.endInset);
  const endInset = aboveBackdrop ? 0 : dockedInset;
  const floatingInset = useMainAreaStore((bounds) => bounds.floatingInset);
  const hasRoom = useMediaQuery(`(min-width: calc(${floatingInset}px + ${NOTICE_ROOM}))`);
  const inset = hasRoom ? Math.max(endInset, floatingInset) : endInset;
  return {
    style: { "--right-panel-inset": `${inset}px` } as CSSProperties,
    overPanel: floatingInset > 0 && !hasRoom,
    // The backdrop of a floating panel is its own, with no dialog to clear.
    atBottom: aboveBackdrop && isWide && floatingInset === 0,
  };
}
