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
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { openExternalUrl } from "../../lib/externalLinks";
import type { TranscriptHighlightContextSelection } from "../../lib/transcriptHighlightContext";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ThemeOfferRow } from "../theme/ui/ThemeOfferRow";
import { AgentPageFrame } from "./AgentPageFrame";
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
          <TooltipPopup side="left">Open on {share.host}</TooltipPopup>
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
              onClick={() => setFullSize(true)}
            />
          }
        >
          <Maximize2Icon className="size-3.5" />
        </TooltipTrigger>
        <TooltipPopup side="left">Open full size</TooltipPopup>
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
              onClick={() => setMinimized(key, !minimized)}
            />
          }
        >
          {minimized ? (
            <ChevronDownIcon className="size-3.5" />
          ) : (
            <ChevronUpIcon className="size-3.5" />
          )}
        </TooltipTrigger>
        <TooltipPopup side="left">{minimized ? "Show page" : "Minimize"}</TooltipPopup>
      </Tooltip>
    </>
  );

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
          {notes.length > 0 ? (
            <div className="select-none pb-0.5 text-[12px] leading-5 text-muted-foreground">
              {notes}
            </div>
          ) : null}
          <div className="relative">
            <InlinePage key={version.versionId} version={version} page={page} borderless />
            <div className="absolute end-2 top-2 z-10 flex items-center gap-0.5 rounded-md bg-background/90 p-0.5 shadow-sm ring-1 ring-border/70 backdrop-blur-xs opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover/page:opacity-100 pointer-coarse:opacity-100">
              {actionButtons}
            </div>
          </div>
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
          {onAddHighlight ? (
            <TranscriptSelectionLayer containerRef={pageBoxRef} onAddHighlight={onAddHighlight} />
          ) : null}
        </div>
      </DialogPopup>
    </Dialog>
  );
}
