import type {
  AgentPageReadResult,
  EnvironmentId,
  OrchestrationAgentPage,
  ThreadId,
} from "@threadlines/contracts";
import {
  AGENT_PAGE_COLUMN_WIDTH,
  type AgentPageContentSize,
  agentPageFileName,
  agentPageFrameHeight,
  agentPageShareLink,
} from "@threadlines/shared/agentPages";
import {
  AppWindowIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CodeIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FileTextIcon,
  LinkIcon,
  Maximize2Icon,
  ZoomInIcon,
  ZoomOutIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { openExternalUrl } from "../../lib/externalLinks";
import type { TranscriptHighlightContextSelection } from "../../lib/transcriptHighlightContext";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ThemeOfferRow } from "../theme/ui/ThemeOfferRow";
import { AgentPageFrame } from "./AgentPageFrame";
import { LiveInputForm } from "./LiveInputForm";
import { TranscriptSelectionLayer } from "./TranscriptSelectionPopover";

// Which pages the reader minimized, for this app session. Held outside the
// row: the timeline unmounts rows that scroll away, and a page must stay as
// the reader left it when it comes back.
const minimizedPages = new Set<string>();
const minimizedListeners = new Set<() => void>();
const subscribeMinimized = (listener: () => void) => {
  minimizedListeners.add(listener);
  return () => minimizedListeners.delete(listener);
};
const setMinimized = (key: string, minimized: boolean) => {
  if (minimized) minimizedPages.add(key);
  else minimizedPages.delete(key);
  for (const listener of minimizedListeners) listener();
};

const MAX_MEASURED_CONTENT_HEIGHTS = 200;
const MAX_WIDTHS_PER_PAGE_VERSION = 6;
const widthBucket = (width: number) => Math.round(width / 4) * 4;
// Last settled live heights per page version and width bucket, so remounting
// a row after scrolling or switching threads opens at the matching width's real
// height without desktop measurements leaking onto narrow mobile layouts.
const measuredContentHeights = new Map<string, Map<number, number>>();

function readMeasuredContentHeight(versionKey: string, width: number): number | undefined {
  return measuredContentHeights.get(versionKey)?.get(widthBucket(width));
}

function rememberMeasuredContentHeight(versionKey: string, width: number, height: number): void {
  const bucket = widthBucket(width);
  let widths = measuredContentHeights.get(versionKey);
  if (widths !== undefined) {
    measuredContentHeights.delete(versionKey);
  } else {
    widths = new Map<number, number>();
  }
  widths.delete(bucket);
  widths.set(bucket, height);
  if (widths.size > MAX_WIDTHS_PER_PAGE_VERSION) {
    const oldestWidth = widths.keys().next().value;
    if (oldestWidth !== undefined) widths.delete(oldestWidth);
  }
  measuredContentHeights.set(versionKey, widths);
  if (measuredContentHeights.size > MAX_MEASURED_CONTENT_HEIGHTS) {
    const oldest = measuredContentHeights.keys().next().value;
    if (oldest !== undefined) measuredContentHeights.delete(oldest);
  }
}

/** The id of the timeline row for a page as one turn left it. */
export const agentPageRowId = (page: Pick<OrchestrationAgentPage, "pageId" | "turnId">) =>
  `page:${page.pageId}:${page.turnId}`;

/** From the panel's top to the middle of its title line, where an agent's line
 *  bends into a paneled page (Markdown or theme) that opens an answer. */
export const AGENT_PAGE_TITLE_MIDDLE_PX = 20;

/** From a page row's top to where an agent's line bends into it. */
export const agentPageHookMiddlePx = (page: Pick<OrchestrationAgentPage, "kind">): number =>
  page.kind === "html" ? 14 : AGENT_PAGE_TITLE_MIDDLE_PX;

// The row's actions are plain until the row is hovered, as row actions are.
const ROW_ACTION_CLASS =
  "opacity-0 transition-opacity duration-150 focus-visible:opacity-100 group-hover/page:opacity-100 pointer-coarse:opacity-100";

const NO_HOVER_POINTER_QUERY = "(hover: none), (pointer: coarse)";
const FLOATING_CONTROLS_GAP_PX = 2;
const FLOATING_CONTROLS_EDGE_INSET_PX = 2;
// Matches the 8px `html { padding: 8px }` gutter inside borderless HTML frames,
// so a bottom-right fallback on the last row can stay inside the chat viewport
// without overlapping HTML content.
const FLOATING_CONTROLS_BOTTOM_GUTTER_PX = 8;
const FLOATING_CONTROLS_BRIDGE_OVERLAP_PX = 2;
const FLOATING_CONTROLS_LEAVE_GRACE_MS = 100;

function subscribeNoHoverPointer(listener: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const media = window.matchMedia(NO_HOVER_POINTER_QUERY);
  media.addEventListener("change", listener);
  return () => media.removeEventListener("change", listener);
}

function readNoHoverPointer(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia(NO_HOVER_POINTER_QUERY).matches;
}

export interface RectBox {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
}

export type BorderlessControlsPlacement =
  | {
      readonly side: "top" | "bottom";
      readonly top: number;
      readonly left: number;
      /** Transparent hover-bridge padding on the edge facing the frame. */
      readonly bridgePx: number;
    }
  | { readonly side: "hidden" };

/**
 * Places borderless HTML page controls outside the page so they never cover
 * top-right badges, filters, or tabs. Prefers just above the top-right edge
 * and falls back to just below the bottom-right edge when the top edge is
 * scrolled out of view or flush with the top of the scroll container.
 */
export function computeBorderlessControlsPlacement(input: {
  readonly pageRect: RectBox;
  readonly clipRect: RectBox;
  readonly pillSize: { readonly width: number; readonly height: number };
  readonly dir?: "ltr" | "rtl";
}): BorderlessControlsPlacement {
  const { pageRect, clipRect, pillSize, dir = "ltr" } = input;
  if (pageRect.bottom <= clipRect.top || pageRect.top >= clipRect.bottom) {
    return { side: "hidden" };
  }

  const left =
    dir === "rtl"
      ? Math.min(
          clipRect.right - FLOATING_CONTROLS_EDGE_INSET_PX - pillSize.width,
          Math.max(pageRect.left, clipRect.left + FLOATING_CONTROLS_EDGE_INSET_PX),
        )
      : Math.max(
          clipRect.left + FLOATING_CONTROLS_EDGE_INSET_PX,
          Math.min(pageRect.right, clipRect.right - FLOATING_CONTROLS_EDGE_INSET_PX) -
            pillSize.width,
        );

  const topY = pageRect.top - FLOATING_CONTROLS_GAP_PX - pillSize.height;
  if (pageRect.top >= clipRect.top && topY >= clipRect.top) {
    return {
      side: "top",
      top: topY,
      left,
      bridgePx: FLOATING_CONTROLS_GAP_PX + FLOATING_CONTROLS_BRIDGE_OVERLAP_PX,
    };
  }

  if (
    pageRect.bottom > clipRect.top &&
    pageRect.bottom <= clipRect.bottom + FLOATING_CONTROLS_BOTTOM_GUTTER_PX
  ) {
    const bottomY = Math.min(
      pageRect.bottom + FLOATING_CONTROLS_GAP_PX,
      clipRect.bottom - pillSize.height - FLOATING_CONTROLS_EDGE_INSET_PX,
    );
    if (
      bottomY >= pageRect.bottom - FLOATING_CONTROLS_BOTTOM_GUTTER_PX &&
      bottomY >= clipRect.top
    ) {
      return {
        side: "bottom",
        top: bottomY,
        left,
        // Never extend the hover bridge deeper into the frame when bottomY is
        // already touching or clamped into the 8px bottom gutter.
        bridgePx: Math.max(0, bottomY - pageRect.bottom + FLOATING_CONTROLS_BRIDGE_OVERLAP_PX),
      };
    }
  }

  return { side: "hidden" };
}

function findVerticalScroller(element: HTMLElement): HTMLElement | null {
  let current: HTMLElement | null = element.parentElement;
  while (current && current !== document.documentElement && current !== document.body) {
    const overflowY = window.getComputedStyle(current).overflowY;
    if (overflowY === "auto" || overflowY === "scroll") {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

function findRowPositionContainer(
  element: HTMLElement,
  scroller: HTMLElement | null,
): HTMLElement | null {
  let current: HTMLElement | null = element.parentElement;
  while (current && current !== scroller && current !== document.body) {
    if (window.getComputedStyle(current).position === "absolute") {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

function findScrollClipRect(element: HTMLElement): RectBox {
  let top = 0;
  let bottom = window.innerHeight;
  let left = 0;
  let right = window.innerWidth;
  let current: HTMLElement | null = element.parentElement;
  while (current && current !== document.documentElement && current !== document.body) {
    const style = window.getComputedStyle(current);
    const clipsY = /(auto|scroll|clip|hidden)/.test(style.overflowY);
    const clipsX = /(auto|scroll|clip|hidden)/.test(style.overflowX);
    if (clipsY || clipsX) {
      const rect = current.getBoundingClientRect();
      if (clipsY) {
        top = Math.max(top, rect.top);
        bottom = Math.min(bottom, rect.bottom);
      }
      if (clipsX) {
        left = Math.max(left, rect.left);
        right = Math.min(right, rect.right);
      }
    }
    current = current.parentElement;
  }
  return { top, bottom, left, right };
}

interface FloatingControlsHost {
  readonly container: HTMLElement;
  readonly positioned: boolean;
}

function findFloatingControlsHost(element: HTMLElement): FloatingControlsHost {
  // Inside MessagesTimeline, LegendList rows carry `contain: paint`, which
  // clips anything extending past a row's box. Portaling into the timeline's
  // positioned wrapper escapes row paint containment while staying beneath
  // dialogs, popovers, tooltips, and the selection layer.
  const timelineHost = element.closest("[data-chat-messages-list]")?.parentElement;
  if (
    timelineHost instanceof HTMLElement &&
    window.getComputedStyle(timelineHost).position !== "static"
  ) {
    return { container: timelineHost, positioned: true };
  }
  return { container: document.body, positioned: false };
}

function isSamePlacement(a: BorderlessControlsPlacement, b: BorderlessControlsPlacement): boolean {
  if (a.side !== b.side) return false;
  if (a.side === "hidden" || b.side === "hidden") return true;
  return (
    Math.abs(a.top - b.top) < 0.5 &&
    Math.abs(a.left - b.left) < 0.5 &&
    Math.abs(a.bridgePx - b.bridgePx) < 0.5
  );
}

/**
 * An agent page in the chat (docs/agent-pages.md): a quiet panel holding a
 * title line and the page itself, fitted to its height. The page is part of
 * the answer, so it stands apart from the agent's steps: its title reads as
 * content (a row title with the page's glyph), and once the turn ends the
 * agent's line bends into it. Clicking the title folds the panel to that line.
 * The frame keeps the server's measured height until the page reports its
 * own, and a page still loading can only grow it, so nothing below it moves
 * while it loads. A page its provider also put online (a Claude artifact) says
 * where, and opens there.
 */
export function AgentPageRow(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly page: OrchestrationAgentPage;
  /** A later turn's version of a page an earlier turn showed. */
  readonly updated: boolean;
  /**
   * Adds a note on text selected in the page to the composer. The chat's own
   * selection layer covers the inline page; the full-size view has its own.
   */
  readonly onAddHighlight?: ((selection: TranscriptHighlightContextSelection) => void) | undefined;
}) {
  // A theme an agent offered is a page too, shown as a theme row.
  return props.page.kind === "theme" ? <ThemeOfferRow {...props} /> : <FramedPageRow {...props} />;
}

function FramedPageRow(props: Parameters<typeof AgentPageRow>[0]) {
  const { page } = props;
  const key = `${props.environmentId}/${props.threadId}/${agentPageRowId(page)}`;
  const minimized = useSyncExternalStore(subscribeMinimized, () => minimizedPages.has(key));
  const [fullSize, setFullSize] = useState(false);
  const version = useMemo(
    () => ({
      environmentId: props.environmentId,
      threadId: props.threadId,
      pageId: page.pageId,
      versionId: page.versionId,
    }),
    [page.pageId, page.versionId, props.environmentId, props.threadId],
  );
  const share = useMemo(() => agentPageShareLink(page.shareUrl), [page.shareUrl]);
  const PageGlyph = page.kind === "markdown" ? FileTextIcon : AppWindowIcon;
  const notes = [
    ...(props.updated ? ["Updated"] : []),
    ...(share ? [`On ${share.host}`] : []),
  ].join(" · ");

  const isCanvasHtml = page.kind === "html";
  const borderless = isCanvasHtml && !minimized;
  const isNoHoverPointer = useSyncExternalStore(
    subscribeNoHoverPointer,
    readNoHoverPointer,
    () => false,
  );
  const useFloatingControls = borderless && !isNoHoverPointer;

  const frameWrapRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLDivElement>(null);
  const leaveTimerRef = useRef<number | undefined>(undefined);
  const pageInsideRef = useRef(false);
  const pillInsideRef = useRef(false);
  const [hovered, setHovered] = useState(false);
  const [focusWithin, setFocusWithin] = useState(false);
  const [floatingHost, setFloatingHost] = useState<FloatingControlsHost | null>(() =>
    typeof document !== "undefined" ? { container: document.body, positioned: false } : null,
  );
  const [floatingPosition, setFloatingPosition] = useState<{
    readonly placement: BorderlessControlsPlacement;
    readonly originTop: number;
    readonly originLeft: number;
  }>({ placement: { side: "hidden" }, originTop: 0, originLeft: 0 });

  const clearLeaveTimer = useCallback(() => {
    if (leaveTimerRef.current !== undefined) {
      window.clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = undefined;
    }
  }, []);

  const syncHover = useCallback(() => {
    clearLeaveTimer();
    if (pageInsideRef.current || pillInsideRef.current) {
      setHovered(true);
      return;
    }
    leaveTimerRef.current = window.setTimeout(() => {
      leaveTimerRef.current = undefined;
      if (!pageInsideRef.current && !pillInsideRef.current) {
        setHovered(false);
      }
    }, FLOATING_CONTROLS_LEAVE_GRACE_MS);
  }, [clearLeaveTimer]);

  const resetFloatingInteraction = useCallback(() => {
    clearLeaveTimer();
    pageInsideRef.current = false;
    pillInsideRef.current = false;
    setHovered(false);
    setFocusWithin(false);
  }, [clearLeaveTimer]);

  const [prevUseFloating, setPrevUseFloating] = useState(useFloatingControls);
  if (prevUseFloating !== useFloatingControls) {
    setPrevUseFloating(useFloatingControls);
    if (!useFloatingControls) {
      setHovered(false);
      setFocusWithin(false);
    }
  }

  useEffect(() => clearLeaveTimer, [clearLeaveTimer]);

  useEffect(() => {
    if (!useFloatingControls) {
      clearLeaveTimer();
      pageInsideRef.current = false;
      pillInsideRef.current = false;
    }
  }, [clearLeaveTimer, useFloatingControls]);

  const floatingRevealed = useFloatingControls && (hovered || focusWithin);

  const recomputeFloatingPosition = useCallback(() => {
    const frameWrap = frameWrapRef.current;
    if (!frameWrap) return;
    const host = findFloatingControlsHost(frameWrap);
    setFloatingHost((current) =>
      current && current.container === host.container && current.positioned === host.positioned
        ? current
        : host,
    );
    const pageRect = frameWrap.getBoundingClientRect();
    const clipRect = findScrollClipRect(frameWrap);
    const pill = pillRef.current;
    const pillWidth = pill && pill.offsetWidth > 0 ? pill.offsetWidth : share ? 82 : 54;
    const pillHeight = pill && pill.offsetHeight > 0 ? pill.offsetHeight : 28;
    const dir = window.getComputedStyle(frameWrap).direction === "rtl" ? "rtl" : "ltr";
    const placement = computeBorderlessControlsPlacement({
      pageRect,
      clipRect,
      pillSize: { width: pillWidth, height: pillHeight },
      dir,
    });
    const hostRect = host.positioned ? host.container.getBoundingClientRect() : null;
    const originTop = hostRect ? hostRect.top : 0;
    const originLeft = hostRect ? hostRect.left : 0;
    setFloatingPosition((current) =>
      isSamePlacement(current.placement, placement) &&
      Math.abs(current.originTop - originTop) < 0.5 &&
      Math.abs(current.originLeft - originLeft) < 0.5
        ? current
        : { placement, originTop, originLeft },
    );
  }, [share]);

  useLayoutEffect(() => {
    if (!useFloatingControls) return;
    const frameWrap = frameWrapRef.current;
    if (!frameWrap) return;
    const host = findFloatingControlsHost(frameWrap);
    setFloatingHost((current) =>
      current && current.container === host.container && current.positioned === host.positioned
        ? current
        : host,
    );
  }, [useFloatingControls]);

  useLayoutEffect(() => {
    if (!floatingRevealed) return;
    recomputeFloatingPosition();
    const frameWrap = frameWrapRef.current;
    const scroller = frameWrap ? findVerticalScroller(frameWrap) : null;
    const resizeObserver =
      frameWrap && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(recomputeFloatingPosition)
        : null;
    if (resizeObserver && frameWrap) {
      resizeObserver.observe(frameWrap);
      if (scroller?.firstElementChild) resizeObserver.observe(scroller.firstElementChild);
    }
    const rowContainer = frameWrap ? findRowPositionContainer(frameWrap, scroller) : null;
    const mutationObserver =
      rowContainer && typeof MutationObserver !== "undefined"
        ? new MutationObserver(recomputeFloatingPosition)
        : null;
    if (mutationObserver && rowContainer) {
      mutationObserver.observe(rowContainer, { attributes: true, attributeFilter: ["style"] });
    }
    window.addEventListener("scroll", recomputeFloatingPosition, { capture: true, passive: true });
    window.addEventListener("resize", recomputeFloatingPosition, { passive: true });
    return () => {
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.removeEventListener("scroll", recomputeFloatingPosition, { capture: true });
      window.removeEventListener("resize", recomputeFloatingPosition);
    };
  }, [floatingRevealed, recomputeFloatingPosition]);

  const onPageMouseEnter = useCallback(() => {
    pageInsideRef.current = true;
    syncHover();
  }, [syncHover]);

  const onPageMouseLeave = useCallback(() => {
    pageInsideRef.current = false;
    syncHover();
  }, [syncHover]);

  const onPillMouseEnter = useCallback(() => {
    pillInsideRef.current = true;
    syncHover();
  }, [syncHover]);

  const onPillMouseLeave = useCallback(() => {
    pillInsideRef.current = false;
    syncHover();
  }, [syncHover]);

  const onPillFocus = useCallback(() => {
    const frameWrap = frameWrapRef.current;
    if (frameWrap) {
      const pageRect = frameWrap.getBoundingClientRect();
      const clipRect = findScrollClipRect(frameWrap);
      const pill = pillRef.current;
      const pillSize = {
        width: pill && pill.offsetWidth > 0 ? pill.offsetWidth : share ? 82 : 54,
        height: pill && pill.offsetHeight > 0 ? pill.offsetHeight : 28,
      };
      const dir = window.getComputedStyle(frameWrap).direction === "rtl" ? "rtl" : "ltr";
      if (
        computeBorderlessControlsPlacement({ pageRect, clipRect, pillSize, dir }).side === "hidden"
      ) {
        frameWrap.scrollIntoView({ block: "nearest" });
      }
    }
    setFocusWithin(true);
  }, [share]);

  const onPillBlur = useCallback((event: React.FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget;
    if (!(next instanceof Node) || !event.currentTarget.contains(next)) {
      setFocusWithin(false);
    }
  }, []);

  const onPillWheel = useCallback((event: React.WheelEvent<HTMLDivElement>) => {
    if (event.ctrlKey) return;
    const frameWrap = frameWrapRef.current;
    if (!frameWrap) return;
    const scroller = findVerticalScroller(frameWrap);
    if (!scroller || scroller.contains(event.currentTarget)) return;
    const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? scroller.clientHeight : 1;
    scroller.scrollBy({ top: event.deltaY * scale, left: event.deltaX * scale });
  }, []);

  const tooltipSide =
    useFloatingControls && floatingPosition.placement.side === "top"
      ? "top"
      : useFloatingControls && floatingPosition.placement.side === "bottom"
        ? "bottom"
        : "left";

  const actionButtons = (
    <>
      {share ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={`Open ${page.title} on ${share.host}`}
                className={borderless ? undefined : ROW_ACTION_CLASS}
                onClick={() => openExternalUrl(share.url)}
              />
            }
          >
            <ExternalLinkIcon className="size-3.5" />
          </TooltipTrigger>
          <TooltipPopup side={tooltipSide}>Open on {share.host}</TooltipPopup>
        </Tooltip>
      ) : null}
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={`Open ${page.title} full size`}
              className={borderless ? undefined : ROW_ACTION_CLASS}
              onClick={() => {
                resetFloatingInteraction();
                setFullSize(true);
              }}
            />
          }
        >
          <Maximize2Icon className="size-3.5" />
        </TooltipTrigger>
        <TooltipPopup side={tooltipSide}>Open full size</TooltipPopup>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={minimized ? `Show ${page.title}` : `Minimize ${page.title}`}
              // A folded page keeps its way back in view.
              className={borderless || minimized ? undefined : ROW_ACTION_CLASS}
              onClick={() => {
                resetFloatingInteraction();
                setMinimized(key, !minimized);
              }}
            />
          }
        >
          {minimized ? (
            <ChevronDownIcon className="size-3.5" />
          ) : (
            <ChevronUpIcon className="size-3.5" />
          )}
        </TooltipTrigger>
        <TooltipPopup side={tooltipSide}>{minimized ? "Show page" : "Minimize"}</TooltipPopup>
      </Tooltip>
    </>
  );

  const floatingVisible = floatingRevealed && floatingPosition.placement.side !== "hidden";
  const floatingWrapperStyle: React.CSSProperties =
    floatingPosition.placement.side === "top"
      ? {
          top: floatingPosition.placement.top - floatingPosition.originTop,
          left: floatingPosition.placement.left - floatingPosition.originLeft,
          paddingBottom: floatingPosition.placement.bridgePx,
        }
      : floatingPosition.placement.side === "bottom"
        ? {
            top:
              floatingPosition.placement.top -
              floatingPosition.placement.bridgePx -
              floatingPosition.originTop,
            left: floatingPosition.placement.left - floatingPosition.originLeft,
            paddingTop: floatingPosition.placement.bridgePx,
          }
        : { top: 0, left: 0 };

  const floatingControlsPortal =
    useFloatingControls && floatingHost
      ? createPortal(
          <div
            data-agent-page-controls={floatingPosition.placement.side}
            className={cn(
              floatingHost.positioned ? "absolute" : "fixed",
              "z-20",
              floatingVisible ? "pointer-events-auto" : "pointer-events-none",
            )}
            style={floatingWrapperStyle}
            onMouseEnter={onPillMouseEnter}
            onMouseLeave={onPillMouseLeave}
            onFocus={onPillFocus}
            onBlur={onPillBlur}
            onWheel={onPillWheel}
          >
            <div
              ref={pillRef}
              className={cn(
                "flex items-center gap-0.5 rounded-md bg-surface-solid/95 p-0.5 shadow-sm ring-1 ring-border/70 backdrop-blur-xs transition-opacity duration-150",
                floatingVisible ? "opacity-100" : "opacity-0",
              )}
            >
              {actionButtons}
            </div>
          </div>,
          floatingHost.container,
        )
      : null;

  return (
    <div
      className={cn(
        "group/page relative min-w-0",
        borderless ? undefined : cn("surface-group px-3.5 pt-2", minimized ? "pb-2" : "pb-3.5"),
      )}
      data-agent-page-row={page.pageId}
      data-agent-page-surface={borderless ? "canvas" : "panel"}
    >
      {borderless ? (
        <>
          {isNoHoverPointer ? (
            <div
              data-agent-page-controls="inline"
              className="mb-0.5 flex min-w-0 select-none items-center justify-between gap-2"
            >
              {notes.length > 0 ? (
                <span className="min-w-0 truncate text-[12px] leading-5 text-muted-foreground">
                  {notes}
                </span>
              ) : (
                <span />
              )}
              <div className="flex shrink-0 items-center gap-0.5">{actionButtons}</div>
            </div>
          ) : notes.length > 0 ? (
            <div className="select-none pb-0.5 text-[12px] leading-5 text-muted-foreground">
              {notes}
            </div>
          ) : null}
          <div
            ref={frameWrapRef}
            className="relative"
            onMouseEnter={useFloatingControls ? onPageMouseEnter : undefined}
            onMouseLeave={useFloatingControls ? onPageMouseLeave : undefined}
          >
            <InlinePage key={version.versionId} version={version} page={page} borderless />
          </div>
          {floatingControlsPortal}
        </>
      ) : (
        <>
          <div className="flex min-w-0 select-none items-center gap-1">
            <button
              type="button"
              className="group/title flex min-w-0 flex-1 items-center gap-2 text-left"
              aria-expanded={!minimized}
              onClick={() => setMinimized(key, !minimized)}
            >
              <PageGlyph
                className="size-3.5 shrink-0 text-muted-foreground transition-colors duration-150 group-hover/title:text-foreground"
                aria-hidden="true"
              />
              <span className="min-w-0 truncate text-[13.5px] leading-5 font-medium text-foreground">
                {page.title}
              </span>
              {notes.length > 0 ? (
                <span className="shrink-0 text-[12.5px] leading-5 text-muted-foreground">
                  {notes}
                </span>
              ) : null}
            </button>
            {actionButtons}
          </div>
          {minimized ? null : (
            <InlinePage key={version.versionId} version={version} page={page} borderless={false} />
          )}
        </>
      )}
      {!fullSize && !minimized && <LiveInputForm pageVersionId={version.versionId} />}
      {fullSize ? (
        <FullSizePage
          version={version}
          page={page}
          share={share}
          onAddHighlight={props.onAddHighlight}
          onClose={() => setFullSize(false)}
        />
      ) : null}
    </div>
  );
}

function InlinePage(props: {
  readonly version: Parameters<typeof AgentPageFrame>[0]["version"];
  readonly page: OrchestrationAgentPage;
  readonly borderless: boolean;
}) {
  const versionKey = `${props.version.environmentId}\u0000${props.version.threadId}\u0000${props.version.pageId}\u0000${props.version.versionId}`;
  const boxRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(AGENT_PAGE_COLUMN_WIDTH);
  const widthRef = useRef(width);
  const [contentHeight, setContentHeight] = useState<number | undefined>();
  // Read before first paint, so the reserved box matches this exact width.
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const initialWidth = box.clientWidth;
    widthRef.current = initialWidth;
    setWidth(initialWidth);
    setContentHeight(readMeasuredContentHeight(versionKey, initialWidth));
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      widthRef.current = entry.contentRect.width;
      setWidth(entry.contentRect.width);
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, [versionKey]);
  const height = agentPageFrameHeight(props.page, width, contentHeight);
  const heightRef = useRef(height);
  useLayoutEffect(() => {
    heightRef.current = height;
  });
  const onContentSize = useCallback(
    ({ height: reported, loaded }: AgentPageContentSize) => {
      // A page still loading can report less than it ends up needing, its
      // pictures not in yet: it may grow the frame, but not shrink it until it
      // has loaded, or the rows below would move up and straight back down.
      if (loaded) rememberMeasuredContentHeight(versionKey, widthRef.current, reported);
      setContentHeight(loaded ? reported : Math.max(reported, heightRef.current));
    },
    [versionKey],
  );
  return (
    <div
      ref={boxRef}
      className={props.borderless ? "-mx-2 w-[calc(100%+16px)]" : "mt-1 w-full"}
      style={{ height }}
    >
      {/* A new version of the page is a new document: a fresh frame loads it. */}
      <AgentPageFrame
        key={props.version.versionId}
        version={props.version}
        title={props.page.title}
        surface={props.borderless ? "canvas" : "panel"}
        containScroll
        className="size-full"
        onContentSize={onContentSize}
      />
    </div>
  );
}

// The full-size view's zoom levels, a browser's.
const PAGE_ZOOM_LEVELS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3] as const;

const nextPageZoom = (zoom: number, direction: -1 | 1) =>
  (direction === 1
    ? PAGE_ZOOM_LEVELS.find((level) => level > zoom)
    : PAGE_ZOOM_LEVELS.findLast((level) => level < zoom)) ?? zoom;

/**
 * A page opened full size, with its source and a way to save it. It can be
 * zoomed: a page laid out for the chat's column (a fixed-width collage, a
 * chart) does not grow on its own in a wider frame.
 */
function FullSizePage(props: {
  readonly version: Parameters<typeof AgentPageFrame>[0]["version"];
  readonly page: OrchestrationAgentPage;
  readonly share: ReturnType<typeof agentPageShareLink>;
  readonly onAddHighlight: ((selection: TranscriptHighlightContextSelection) => void) | undefined;
  readonly onClose: () => void;
}) {
  const { share, onAddHighlight } = props;
  const pageBoxRef = useRef<HTMLDivElement>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const [loaded, setLoaded] = useState<AgentPageReadResult | null>(null);
  const [showSource, setShowSource] = useState(false);
  const [zoom, setZoom] = useState(1);
  const canZoom = loaded !== null && !showSource;
  const onLoaded = useCallback((page: AgentPageReadResult) => setLoaded(page), []);
  const save = () => {
    if (loaded === null) return;
    const blob = new Blob([loaded.content], {
      type: loaded.kind === "markdown" ? "text/markdown" : "text/html",
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = agentPageFileName(props.page.title, loaded.kind);
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
  };
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : props.onClose())}>
      <DialogPopup
        // Centered on the whole window rather than the chat column (zeroes the
        // shift that `center-on-main-area` reads from the dialog viewport).
        className="h-[min(88vh,1100px)] max-w-[min(1200px,94vw)] gap-0 overflow-hidden [--main-area-offset:0px]"
        bottomStickOnMobile={false}
      >
        <div className="flex min-w-0 items-center gap-1 py-2 ps-5 pe-12">
          <DialogTitle className="min-w-0 flex-1 truncate text-[15px] font-medium">
            {props.page.title}
          </DialogTitle>
          {share ? (
            <>
              <Button size="xs" variant="ghost" onClick={() => openExternalUrl(share.url)}>
                <ExternalLinkIcon aria-hidden />
                Open on {share.host}
              </Button>
              <Button size="xs" variant="ghost" onClick={() => copyToClipboard(share.url)}>
                {isCopied ? <CheckIcon aria-hidden /> : <LinkIcon aria-hidden />}
                {isCopied ? "Copied" : "Copy link"}
              </Button>
            </>
          ) : null}
          <div className="flex items-center" role="group" aria-label="Page zoom">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label="Zoom out"
                    disabled={!canZoom || nextPageZoom(zoom, -1) === zoom}
                    onClick={() => setZoom((current) => nextPageZoom(current, -1))}
                  />
                }
              >
                <ZoomOutIcon aria-hidden />
              </TooltipTrigger>
              <TooltipPopup side="bottom">Zoom out</TooltipPopup>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-label={`Zoom ${Math.round(zoom * 100)}%, reset`}
                    className="min-w-11 justify-center font-mono tabular-nums"
                    disabled={!canZoom || zoom === 1}
                    onClick={() => setZoom(1)}
                  />
                }
              >
                {Math.round(zoom * 100)}%
              </TooltipTrigger>
              <TooltipPopup side="bottom">Reset zoom</TooltipPopup>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label="Zoom in"
                    disabled={!canZoom || nextPageZoom(zoom, 1) === zoom}
                    onClick={() => setZoom((current) => nextPageZoom(current, 1))}
                  />
                }
              >
                <ZoomInIcon aria-hidden />
              </TooltipTrigger>
              <TooltipPopup side="bottom">Zoom in</TooltipPopup>
            </Tooltip>
          </div>
          <Button
            size="xs"
            variant="ghost"
            aria-pressed={showSource}
            disabled={loaded === null}
            onClick={() => setShowSource((value) => !value)}
          >
            <CodeIcon aria-hidden />
            Source
          </Button>
          <Button size="xs" variant="ghost" disabled={loaded === null} onClick={save}>
            <DownloadIcon aria-hidden />
            Save
          </Button>
        </div>
        {showSource && loaded !== null ? (
          <pre className="min-h-0 flex-1 overflow-auto px-5 pb-5 font-mono text-xs leading-5 whitespace-pre-wrap text-foreground">
            {loaded.content}
          </pre>
        ) : null}
        {/* Text selected in the page gets the chat's copy and add-note actions
            here too, placed inside this box. It stays mounted while the source
            shows, so the page and a note being written keep. */}
        <div
          ref={pageBoxRef}
          className={cn(
            "relative flex min-h-0 flex-1 flex-col",
            showSource && loaded !== null && "hidden",
          )}
        >
          {/* HTML pages sit directly on the opaque thread canvas; Markdown keeps
              its quiet panel fill. */}
          <AgentPageFrame
            key={props.version.versionId}
            version={props.version}
            title={props.page.title}
            surface={props.page.kind === "html" ? "canvas" : "panel"}
            onUnhandledEscape={props.onClose}
            className={cn(
              "min-h-0 flex-1 px-4 pb-4",
              props.page.kind === "html"
                ? "bg-[var(--surface-solid)] pt-2"
                : "surface-group-solid pt-3",
            )}
            onLoaded={onLoaded}
            zoom={zoom}
          />
          <LiveInputForm pageVersionId={props.version.versionId} />
          {onAddHighlight ? (
            <TranscriptSelectionLayer containerRef={pageBoxRef} onAddHighlight={onAddHighlight} />
          ) : null}
        </div>
      </DialogPopup>
    </Dialog>
  );
}
