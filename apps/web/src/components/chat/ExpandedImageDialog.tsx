import { memo, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronLeftIcon, ChevronRightIcon, PencilIcon, XIcon } from "lucide-react";
import { pictureDrawingUrl } from "~/lib/drawingContext";
import { boundPictureDataUrl } from "~/lib/pictureBytes";
import { cn } from "~/lib/utils";
import { loadMarkupPicture } from "../markup/markupPicture";
import { type MarkupPicture, PictureMarkup } from "../markup/PictureMarkup";
import { usePictureDrawingTarget } from "../markup/pictureDrawingTarget";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { type ExpandedImageItem, type ExpandedImagePreview } from "./ExpandedImagePreview";

interface ExpandedImageDialogProps {
  preview: ExpandedImagePreview;
  onClose: () => void;
}

/** The picture under these can be any color, so they bring their own backing. */
const ON_PICTURE_BUTTON =
  "bg-black/55 text-white [&_svg]:opacity-100! [:hover,[data-pressed]]:bg-black/70";

/**
 * The full-screen image viewer: a picture fitted to the window, arrows through
 * the pictures it came with, zoom (see ZoomableImage), and with a chat open a
 * pen to draw on the picture for the agent. Its keys are read
 * on the way down, ahead of everything else in the app, so Escape closes the
 * viewer and not a dialog under it (a page opened full size). It takes focus
 * as it opens, since a picture in an agent page is clicked inside the page's
 * frame, where the app hears no keys.
 */
export const ExpandedImageDialog = memo(function ExpandedImageDialog({
  preview: initialPreview,
  onClose,
}: ExpandedImageDialogProps) {
  const [preview, setPreview] = useState(initialPreview);
  const dialogRef = useRef<HTMLDivElement>(null);

  /** The picture being drawn on, which takes the viewer's place until it is done. */
  const [markup, setMarkup] = useState<{
    readonly picture: MarkupPicture;
    readonly item: ExpandedImageItem;
    readonly side: ViewerSide;
  } | null>(null);
  const [openingMarkup, setOpeningMarkup] = useState(false);
  // Opening a picture and attaching a drawing both take a moment. Whatever ends
  // the drawing first (another picture, Cancel, the viewer closing with its
  // chat) replaces this, and the late result is dropped.
  const markupRun = useRef({});
  const endMarkup = useCallback(() => {
    markupRun.current = {};
    setMarkup(null);
    setOpeningMarkup(false);
  }, []);
  useEffect(() => endMarkup, [endMarkup]);
  const drawingTarget = usePictureDrawingTarget();

  // Sync when the parent hands us a new preview reference.
  useEffect(() => {
    setPreview(initialPreview);
    endMarkup();
  }, [endMarkup, initialPreview]);

  useEffect(() => {
    const previous = document.activeElement;
    dialogRef.current?.focus({ preventScroll: true });
    return () => {
      // Never back into a frame: that is a page taking focus (AgentPageFrame).
      if (
        previous instanceof HTMLElement &&
        !(previous instanceof HTMLIFrameElement) &&
        previous.isConnected
      ) {
        previous.focus({ preventScroll: true });
      }
    };
  }, []);

  const navigateImage = useCallback(
    (direction: -1 | 1) => {
      endMarkup();
      setPreview((existing) => {
        if (existing.images.length <= 1) return existing;
        const nextIndex =
          (existing.index + direction + existing.images.length) % existing.images.length;
        if (nextIndex === existing.index) return existing;
        return { ...existing, index: nextIndex };
      });
    },
    [endMarkup],
  );

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (markup) endMarkup();
        else onClose();
        return;
      }
      if (event.key === "Tab") {
        // Focus stays in the viewer: past it lies a dialog under it, or a
        // page's frame, where the viewer would hear no keys.
        event.preventDefault();
        event.stopPropagation();
        const dialog = dialogRef.current;
        const controls = dialog
          ? [...dialog.querySelectorAll<HTMLElement>("button:not(:disabled), input")]
          : [];
        if (controls.length === 0) return;
        const at = controls.indexOf(document.activeElement as HTMLElement);
        const next = event.shiftKey
          ? at <= 0
            ? controls.length - 1
            : at - 1
          : (at + 1) % controls.length;
        controls[next]?.focus();
        return;
      }
      if (markup || preview.images.length <= 1) return;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        event.stopPropagation();
        navigateImage(-1);
        return;
      }
      if (event.key !== "ArrowRight") return;
      event.preventDefault();
      event.stopPropagation();
      navigateImage(1);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [endMarkup, markup, navigateImage, onClose, preview.images.length]);

  const item = preview.images[preview.index];
  // Before/After is per picture: stepping to another starts on After.
  const [sideState, setSideState] = useState<{ readonly index: number; readonly side: ViewerSide }>(
    () => ({
      index: initialPreview.index,
      side: initialPreview.images[initialPreview.index]?.startOn ?? "after",
    }),
  );
  const side = sideState.index === preview.index && item?.before ? sideState.side : "after";
  const picture = useViewerPicture(preview.images, preview.index, side);
  if (!item) return null;

  const startMarkup = async (src: string) => {
    if (openingMarkup || !drawingTarget?.canAttach(item.pending)) return;
    const run = markupRun.current;
    setOpeningMarkup(true);
    try {
      const loaded = await loadMarkupPicture(src);
      if (markupRun.current === run) setMarkup({ picture: loaded, item, side });
    } catch {
      if (markupRun.current !== run) return;
      toastManager.add({
        type: "error",
        title: "Couldn't open this picture to draw on",
        description: "Take a screenshot and paste it into the message box.",
      });
    } finally {
      if (markupRun.current === run) setOpeningMarkup(false);
    }
  };

  const attachMarkup = async (drawing: { readonly dataUrl: string; readonly note: string }) => {
    if (!markup) return;
    const run = markupRun.current;
    const bounded = await boundPictureDataUrl(drawing.dataUrl);
    if (markupRun.current !== run) return;
    if (!bounded.ok) {
      toastManager.add({
        type: "error",
        title: "Couldn't attach the drawing",
        description: "It's still too large after compression. Try a smaller picture.",
      });
      return;
    }
    const source = markup.item.path ?? markup.item.name;
    const attached = drawingTarget?.attach({
      imageDataUrl: bounded.dataUrl,
      note: drawing.note.trim() || null,
      // The file on disk is the After, so a drawing on the Before says so.
      url: pictureDrawingUrl(markup.side === "before" ? `${source} (before the change)` : source),
      replaces: markup.item.pending,
    });
    if (attached) onClose();
  };

  const viewerClass =
    "fixed inset-0 z-50 flex touch-none items-center justify-center overflow-hidden outline-none [-webkit-app-region:no-drag]";
  if (markup) {
    // In place of the picture, not over it: the zoom keys (+, -, 0) would take
    // what is typed in the note.
    return createPortal(
      <div ref={dialogRef} className={viewerClass}>
        <PictureMarkup
          picture={markup.picture}
          name={markup.item.name}
          alt={markup.item.name}
          initialNote={markup.item.pending?.note}
          onCancel={endMarkup}
          onAttach={attachMarkup}
          testId="picture-markup"
          className="pt-(--safe-area-top) pb-(--safe-area-bottom)"
        />
      </div>,
      document.body,
    );
  }

  // Portaled to <body> so the overlay's no-drag rect resolves after every
  // titlebar drag-region in DOM order (see FilePreviewDialog for the details).
  return createPortal(
    <div
      ref={dialogRef}
      tabIndex={-1}
      className={cn(viewerClass, "window-gutters bg-black/75 py-6 [--side-gutter:--spacing(4)]")}
      role="dialog"
      aria-modal="true"
      aria-label="Expanded image preview"
    >
      {/* Pressed with a pointer, it closes through ZoomableImage, which can
          tell a click from the end of a pinch; this click is the keyboard's. */}
      <button
        type="button"
        data-image-viewer-backdrop
        className="absolute inset-0 z-0 cursor-zoom-out"
        aria-label="Close image preview"
        onClick={(event) => {
          if (event.detail === 0) onClose();
        }}
      />
      {preview.images.length > 1 && (
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="absolute left-2 top-1/2 z-20 ml-(--safe-area-left) -translate-y-1/2 text-white/90 hover:bg-white/10 hover:text-white sm:left-6"
          aria-label="Previous image"
          onClick={() => navigateImage(-1)}
        >
          <ChevronLeftIcon className="size-5" />
        </Button>
      )}
      <div className="relative isolate z-10 max-h-[92vh] max-w-[calc(92vw-var(--safe-area-left)-var(--safe-area-right))]">
        <div className="absolute top-2 right-2 z-20 flex gap-1 pointer-coarse:gap-4">
          {drawingTarget && picture.status === "ready" ? (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              className={cn(ON_PICTURE_BUTTON, item.pointOutDrawing && "show-me-ring")}
              disabled={openingMarkup}
              onClick={() => void startMarkup(picture.src)}
              aria-label="Draw on this picture"
              tooltip="Draw on this picture"
            >
              <PencilIcon />
            </Button>
          ) : null}
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            className={ON_PICTURE_BUTTON}
            onClick={onClose}
            aria-label="Close image preview"
          >
            <XIcon />
          </Button>
        </div>
        {item.before ? (
          <div
            className="relative z-10 mb-2 flex justify-center"
            role="group"
            aria-label="Show the picture before or after the change"
          >
            <div className="inline-flex rounded-lg bg-white/10 p-0.5">
              {(["before", "after"] as const).map((option) => (
                <button
                  key={option}
                  type="button"
                  aria-pressed={side === option}
                  className={cn(
                    "rounded-md px-2.5 py-0.5 text-xs transition-colors",
                    side === option ? "bg-white/20 text-white" : "text-white/70 hover:text-white",
                  )}
                  onClick={() => setSideState({ index: preview.index, side: option })}
                >
                  {option === "before" ? "Before" : "After"}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        {picture.status === "ready" ? (
          // A new picture (or side) opens fitted, whatever the last was zoomed to.
          <ZoomableImage
            key={`${preview.index}:${side}:${picture.src}`}
            src={picture.src}
            alt={side === "before" ? `${item.name}, before` : item.name}
            overlayRef={dialogRef}
            onClose={onClose}
          />
        ) : (
          <div className="flex h-[40vh] w-[min(560px,calc(80vw-var(--safe-area-left)-var(--safe-area-right)))] items-center justify-center rounded-lg border border-white/10 bg-black/40 text-sm text-white/70">
            {picture.status === "loading"
              ? "Loading picture…"
              : side === "before"
                ? "No earlier version of this picture."
                : "Couldn't load this picture."}
          </div>
        )}
        <p className="mt-2 max-w-[calc(92vw-var(--safe-area-left)-var(--safe-area-right))] truncate text-center text-xs text-muted-foreground/80">
          {item.name}
          {preview.images.length > 1 ? ` (${preview.index + 1}/${preview.images.length})` : ""}
        </p>
        {item.detail ? (
          <p className="max-w-[calc(92vw-var(--safe-area-left)-var(--safe-area-right))] truncate text-center text-xs text-muted-foreground/60">
            {item.detail}
          </p>
        ) : null}
      </div>
      {preview.images.length > 1 && (
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="absolute right-2 top-1/2 z-20 mr-(--safe-area-right) -translate-y-1/2 text-white/90 hover:bg-white/10 hover:text-white sm:right-6"
          aria-label="Next image"
          onClick={() => navigateImage(1)}
        >
          <ChevronRightIcon className="size-5" />
        </Button>
      )}
    </div>,
    document.body,
  );
});

type ViewerSide = "before" | "after";

type ViewerPicture =
  | { readonly status: "ready"; readonly src: string }
  | { readonly status: "loading" | "unavailable" };

/**
 * The picture the viewer shows for one item and side: `src` as given, or the
 * item's own load, run when it comes up. The pictures around the current one
 * are kept, so stepping back is instant; a load that finishes after the
 * reader has moved on is dropped.
 */
function useViewerPicture(
  images: ReadonlyArray<ExpandedImageItem>,
  index: number,
  side: ViewerSide,
): ViewerPicture {
  // Kept per list: another list handed to an open viewer starts empty.
  const [loaded, setLoaded] = useState<{
    readonly images: ReadonlyArray<ExpandedImageItem>;
    readonly byKey: ReadonlyMap<string, string | null>;
  }>(() => ({ images, byKey: new Map() }));
  const byKey = loaded.images === images ? loaded.byKey : NO_RESULTS;
  const item = images[index];
  const key = `${index}:${side}`;
  const load = side === "before" ? item?.before?.load : item?.src ? undefined : item?.load;
  const settled = byKey.has(key);

  useEffect(() => {
    if (!load || settled) return;
    let current = true;
    void load()
      .catch(() => null)
      .then((src) => {
        if (!current) return;
        setLoaded((previous) => {
          const next = new Map(previous.images === images ? previous.byKey : NO_RESULTS);
          next.set(key, src);
          // Full pictures are big: keep this one and its neighbours, so
          // stepping back and forth is instant and a long walk holds three.
          for (const kept of next.keys()) {
            if (Math.abs(Number.parseInt(kept, 10) - index) > 1) next.delete(kept);
          }
          return { images, byKey: next };
        });
      });
    return () => {
      current = false;
    };
  }, [images, index, key, load, settled]);

  if (!item) return { status: "unavailable" };
  if (side === "after" && item.src) return { status: "ready", src: item.src };
  if (!load) return { status: "unavailable" };
  if (!settled) return { status: "loading" };
  const src = byKey.get(key) ?? null;
  return src === null ? { status: "unavailable" } : { status: "ready", src };
}

const NO_RESULTS: ReadonlyMap<string, string | null> = new Map();

/** Zoom over the fitted size, and the picture's offset from its fitted place, CSS px. */
interface ImageView {
  readonly zoom: number;
  readonly x: number;
  readonly y: number;
  /** Eased to, for a click or a key; followed exactly, for a gesture. */
  readonly animate: boolean;
}

const FITTED: ImageView = { zoom: 1, x: 0, y: 0, animate: true };
const KEY_ZOOM_STEP = 1.5;
const WHEEL_ZOOM_MAX_DELTA = 25;
// A press that moves less than this is a click, not a drag.
const CLICK_SLOP_PX = 4;

/** The picture's fitted box, and how far it can zoom: to twice its own pixels, or 4x. */
function measure(box: HTMLElement, image: HTMLImageElement) {
  const rect = box.getBoundingClientRect();
  const pixels = rect.width > 0 ? image.naturalWidth / rect.width : 1;
  return {
    rect,
    maxZoom: Math.max(4, pixels * 2),
    // A click shows the picture's own pixels, or doubles one already shown at them.
    clickZoom: Math.max(2, pixels),
  };
}

/**
 * Keeps a zoomed picture from leaving the window: one wider than the window
 * cannot be dragged past its own edges, one narrower cannot be dragged out.
 */
function clampView(view: ImageView, rect: DOMRect): ImageView {
  if (view.zoom <= 1) return { ...FITTED, animate: view.animate };
  const axis = (offset: number, size: number, start: number, viewport: number) => {
    const center = start + size / 2;
    const half = (size * view.zoom) / 2;
    const leadingEdgeAtStart = half - center;
    const trailingEdgeAtEnd = viewport - center - half;
    const low = Math.min(leadingEdgeAtStart, trailingEdgeAtEnd);
    const high = Math.max(leadingEdgeAtStart, trailingEdgeAtEnd);
    return Math.min(Math.max(offset, low), high);
  };
  return {
    ...view,
    x: axis(view.x, rect.width, rect.left, window.innerWidth),
    y: axis(view.y, rect.height, rect.top, window.innerHeight),
  };
}

/** `view` zoomed to `zoom`, keeping the point of the picture under (clientX, clientY) there. */
function zoomAt(
  view: ImageView,
  zoom: number,
  clientX: number,
  clientY: number,
  rect: DOMRect,
  animate: boolean,
): ImageView {
  const fromCenterX = clientX - (rect.left + rect.width / 2);
  const fromCenterY = clientY - (rect.top + rect.height / 2);
  const ratio = zoom / view.zoom;
  return clampView(
    {
      zoom,
      x: fromCenterX - (fromCenterX - view.x) * ratio,
      y: fromCenterY - (fromCenterY - view.y) * ratio,
      animate,
    },
    rect,
  );
}

/**
 * A picture the reader can zoom: click to see it at its own pixels and click
 * again to fit it, pinch or Ctrl/⌘-scroll to zoom by degrees, + and - and 0
 * from the keyboard. Zoomed, it moves with a drag or a scroll. The picture
 * keeps its fitted place in the layout and is drawn scaled over it.
 *
 * Gestures are read on the whole viewer, so a pinch may start beside the
 * picture; a plain click beside it closes the viewer.
 */
function ZoomableImage(props: {
  readonly src: string;
  readonly alt: string;
  readonly overlayRef: React.RefObject<HTMLDivElement | null>;
  readonly onClose: () => void;
}) {
  const { overlayRef, onClose } = props;
  const boxRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const [view, setView] = useState(FITTED);
  const [dragging, setDragging] = useState(false);

  const measured = useCallback(() => {
    const box = boxRef.current;
    const image = imageRef.current;
    return box && image ? measure(box, image) : null;
  }, []);

  const zoomBy = useCallback(
    (factor: number, clientX: number | null, clientY: number | null, animate: boolean) => {
      const size = measured();
      if (!size) return;
      const { rect, maxZoom } = size;
      setView((current) =>
        zoomAt(
          current,
          Math.min(maxZoom, Math.max(1, current.zoom * factor)),
          clientX ?? rect.left + rect.width / 2,
          clientY ?? rect.top + rect.height / 2,
          rect,
          animate,
        ),
      );
    },
    [measured],
  );

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === "+" || event.key === "=") zoomBy(KEY_ZOOM_STEP, null, null, true);
      else if (event.key === "-" || event.key === "_") zoomBy(1 / KEY_ZOOM_STEP, null, null, true);
      else if (event.key === "0") setView(FITTED);
      else return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [zoomBy]);

  useEffect(() => {
    const overlay = overlayRef.current;
    if (!overlay) return;
    // Pointers down in the viewer, and the press that may still be a click.
    const pointers = new Map<number, { x: number; y: number }>();
    let press: { x: number; y: number; onImage: boolean; moved: boolean; multi: boolean } | null =
      null;

    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      const target = event.target instanceof Element ? event.target : null;
      const onImage = target === imageRef.current;
      // The viewer's own buttons keep their clicks.
      if (!onImage && target?.closest("[data-image-viewer-backdrop]") === null) return;
      overlay.setPointerCapture(event.pointerId);
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pointers.size === 1) {
        press = { x: event.clientX, y: event.clientY, onImage, moved: false, multi: false };
      } else if (press) {
        press.multi = true;
      }
    };

    const onPointerMove = (event: PointerEvent) => {
      const last = pointers.get(event.pointerId);
      if (!last) return;
      const next = { x: event.clientX, y: event.clientY };
      if (press && Math.hypot(next.x - press.x, next.y - press.y) > CLICK_SLOP_PX) {
        press.moved = true;
      }
      const size = measured();
      if (!size) return;
      pointers.set(event.pointerId, next);
      if (pointers.size >= 2) {
        // A pinch: the two pointers' spread zooms about their midpoint, and
        // the picture moves with the midpoint.
        const other = [...pointers].find(([id]) => id !== event.pointerId)?.[1];
        if (!other) return;
        const before = Math.hypot(last.x - other.x, last.y - other.y);
        const after = Math.hypot(next.x - other.x, next.y - other.y);
        const fromX = (last.x + other.x) / 2;
        const fromY = (last.y + other.y) / 2;
        const toX = (next.x + other.x) / 2;
        const toY = (next.y + other.y) / 2;
        setView((current) => {
          const zoom = Math.min(
            size.maxZoom,
            Math.max(1, before > 0 ? current.zoom * (after / before) : current.zoom),
          );
          const zoomed = zoomAt(current, zoom, fromX, fromY, size.rect, false);
          return clampView(
            { ...zoomed, x: zoomed.x + toX - fromX, y: zoomed.y + toY - fromY },
            size.rect,
          );
        });
        return;
      }
      if (!press?.moved) return;
      setDragging(true);
      setView((current) =>
        current.zoom <= 1
          ? current
          : clampView(
              {
                ...current,
                x: current.x + next.x - last.x,
                y: current.y + next.y - last.y,
                animate: false,
              },
              size.rect,
            ),
      );
    };

    const onPointerEnd = (event: PointerEvent) => {
      if (!pointers.delete(event.pointerId) || pointers.size > 0) return;
      setDragging(false);
      const ended = press;
      press = null;
      if (event.type !== "pointerup" || !ended || ended.moved || ended.multi) return;
      if (!ended.onImage) {
        onClose();
        return;
      }
      const size = measured();
      if (!size) return;
      setView((current) =>
        current.zoom > 1
          ? FITTED
          : zoomAt(
              current,
              Math.min(size.maxZoom, size.clickZoom),
              event.clientX,
              event.clientY,
              size.rect,
              true,
            ),
      );
    };

    // A trackpad pinch arrives as a wheel with Ctrl held, as Ctrl-scroll
    // does. Not passive, so the browser does not zoom the whole app.
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const lineScale = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
      if (event.ctrlKey || event.metaKey) {
        // A pinch's small deltas zoom as the fingers spread; a mouse wheel's
        // notch (100px) is held to a step of about 1.3x.
        const delta = Math.min(WHEEL_ZOOM_MAX_DELTA, Math.abs(event.deltaY * lineScale));
        zoomBy(
          Math.exp(-Math.sign(event.deltaY) * delta * 0.01),
          event.clientX,
          event.clientY,
          false,
        );
        return;
      }
      const size = measured();
      if (!size) return;
      setView((current) =>
        current.zoom <= 1
          ? current
          : clampView(
              {
                ...current,
                x: current.x - event.deltaX * lineScale,
                y: current.y - event.deltaY * lineScale,
                animate: false,
              },
              size.rect,
            ),
      );
    };

    overlay.addEventListener("pointerdown", onPointerDown);
    overlay.addEventListener("pointermove", onPointerMove);
    overlay.addEventListener("pointerup", onPointerEnd);
    overlay.addEventListener("pointercancel", onPointerEnd);
    overlay.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      overlay.removeEventListener("pointerdown", onPointerDown);
      overlay.removeEventListener("pointermove", onPointerMove);
      overlay.removeEventListener("pointerup", onPointerEnd);
      overlay.removeEventListener("pointercancel", onPointerEnd);
      overlay.removeEventListener("wheel", onWheel);
    };
  }, [measured, onClose, overlayRef, zoomBy]);

  const zoomed = view.zoom > 1;
  return (
    // Shrunk to the picture, so it measures the picture's fitted place
    // however wide the caption under it is.
    <div ref={boxRef} className="mx-auto w-fit">
      <img
        ref={imageRef}
        src={props.src}
        alt={props.alt}
        className={cn(
          "block max-h-[86vh] max-w-[calc(92vw-var(--safe-area-left)-var(--safe-area-right))] select-none rounded-lg border border-border/70 bg-background object-contain shadow-2xl",
          zoomed ? (dragging ? "cursor-grabbing" : "cursor-grab") : "cursor-zoom-in",
        )}
        style={{
          transform: zoomed ? `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` : undefined,
          transition: view.animate ? "transform 150ms ease-out" : undefined,
        }}
        draggable={false}
      />
    </div>
  );
}
