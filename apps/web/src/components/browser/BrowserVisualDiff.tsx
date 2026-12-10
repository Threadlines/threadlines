import {
  Columns2Icon,
  Maximize2Icon,
  PaperclipIcon,
  RefreshCwIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";

import { cn } from "../../lib/utils";
import { openExpandedImagePreview } from "../chat/ExpandedImagePreview";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export interface PinnedBeforeCapture {
  readonly dataUrl: string;
  readonly width: number;
  readonly height: number;
  readonly url: string | null;
  readonly capturedAt: string;
}

export interface VisualDiffComparison {
  readonly before: PinnedBeforeCapture;
  readonly after: PinnedBeforeCapture;
}

const MAX_PINNED_CAPTURES = 6;

interface BrowserVisualDiffStoreState {
  /** Runtime-only pinned Before captures keyed by `${threadKey}:${tabId}` (LRU bounded). */
  pinnedByKey: Record<string, PinnedBeforeCapture>;
  pinBefore: (key: string, capture: PinnedBeforeCapture) => void;
  clearBefore: (key: string) => void;
  clearThread: (threadKey: string) => void;
}

export const useBrowserVisualDiffStore = create<BrowserVisualDiffStoreState>((set) => ({
  pinnedByKey: {},
  pinBefore: (key, capture) =>
    set((state) => {
      const next = { ...state.pinnedByKey };
      delete next[key];
      const entries = Object.entries(next);
      while (entries.length >= MAX_PINNED_CAPTURES) {
        entries.shift();
      }
      entries.push([key, capture]);
      return { pinnedByKey: Object.fromEntries(entries) };
    }),
  clearBefore: (key) =>
    set((state) => {
      if (!(key in state.pinnedByKey)) return state;
      const { [key]: _removed, ...rest } = state.pinnedByKey;
      return { pinnedByKey: rest };
    }),
  clearThread: (threadKey) =>
    set((state) => {
      const prefix = `${threadKey}:`;
      const entries = Object.entries(state.pinnedByKey).filter(([key]) => !key.startsWith(prefix));
      if (entries.length === Object.keys(state.pinnedByKey).length) return state;
      return { pinnedByKey: Object.fromEntries(entries) };
    }),
}));

export function visualDiffTabKey(threadKey: string, tabId: string): string {
  return `${threadKey}:${tabId}`;
}

export interface ImageDiffMetrics {
  readonly changedPercent: number;
  readonly sameSize: boolean;
}

const DIFF_SAMPLE_MAX_EDGE = 480;
const DIFF_CHANNEL_THRESHOLD = 16;

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.addEventListener("load", () => resolve(img), { once: true });
    img.addEventListener("error", () => reject(new Error("Could not decode image.")), {
      once: true,
    });
    img.src = src;
  });
}

/**
 * Estimates visual pixel change percentage between Before and After captures
 * using downsampled offscreen canvases. Returns null if canvas readback fails.
 */
export async function computeImageDiffMetrics(
  beforeDataUrl: string,
  afterDataUrl: string,
): Promise<ImageDiffMetrics | null> {
  try {
    const [beforeImg, afterImg] = await Promise.all([
      loadImageElement(beforeDataUrl),
      loadImageElement(afterDataUrl),
    ]);
    const sameSize =
      beforeImg.naturalWidth === afterImg.naturalWidth &&
      beforeImg.naturalHeight === afterImg.naturalHeight;
    const maxW = Math.max(1, beforeImg.naturalWidth, afterImg.naturalWidth);
    const maxH = Math.max(1, beforeImg.naturalHeight, afterImg.naturalHeight);
    const scale = Math.min(1, DIFF_SAMPLE_MAX_EDGE / Math.max(maxW, maxH));
    const width = Math.max(1, Math.round(maxW * scale));
    const height = Math.max(1, Math.round(maxH * scale));

    const drawPixels = (img: HTMLImageElement) => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return null;
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(
        img,
        0,
        0,
        Math.max(1, Math.round(img.naturalWidth * scale)),
        Math.max(1, Math.round(img.naturalHeight * scale)),
      );
      return ctx.getImageData(0, 0, width, height).data;
    };

    const a = drawPixels(beforeImg);
    const b = drawPixels(afterImg);
    if (a === null || b === null) return null;
    const totalPixels = width * height;
    let changed = 0;
    for (let i = 0; i < a.length; i += 4) {
      if (
        Math.abs(a[i]! - b[i]!) > DIFF_CHANNEL_THRESHOLD ||
        Math.abs(a[i + 1]! - b[i + 1]!) > DIFF_CHANNEL_THRESHOLD ||
        Math.abs(a[i + 2]! - b[i + 2]!) > DIFF_CHANNEL_THRESHOLD ||
        Math.abs(a[i + 3]! - b[i + 3]!) > DIFF_CHANNEL_THRESHOLD
      ) {
        changed += 1;
      }
    }
    return {
      changedPercent: Math.round((changed / totalPixels) * 1000) / 10,
      sameSize,
    };
  } catch {
    return null;
  }
}

function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/**
 * Compact strip shown under the browser toolbar while a "Before" capture is
 * pinned for the active tab.
 */
export function BrowserVisualDiffBar({
  pinned,
  comparing,
  onCompare,
  onAttachPair,
  onRepin,
  onClear,
  subject = "page",
}: {
  /** What a re-pin captures, named in its tooltip ("page", "screen"). */
  readonly subject?: string;
  readonly pinned: PinnedBeforeCapture;
  readonly comparing: boolean;
  readonly onCompare: () => void;
  readonly onAttachPair?: (() => void) | undefined;
  readonly onRepin: () => void;
  readonly onClear: () => void;
}) {
  return (
    <div
      data-testid="browser-visual-diff-bar"
      className="flex h-8 shrink-0 items-center gap-2 border-b border-border bg-card px-2.5 text-[11px] select-none"
    >
      <img
        src={pinned.dataUrl}
        alt="Pinned before capture"
        className="h-5 w-8 shrink-0 rounded-xs border border-border object-cover"
      />
      <span className="min-w-0 flex-1 truncate text-muted-foreground">
        <span className="font-medium text-foreground">Before pinned</span>
        {pinned.width > 0 && pinned.height > 0 ? (
          <span className="ms-1.5 font-mono text-[10px] tabular-nums">
            {pinned.width}×{pinned.height}
          </span>
        ) : null}
        <span className="ms-1.5 font-mono text-[10px] tabular-nums">
          {formatShortTime(pinned.capturedAt)}
        </span>
      </span>
      <Button
        type="button"
        size="xs"
        variant={comparing ? "secondary" : "default"}
        data-testid="browser-visual-diff-compare"
        onClick={onCompare}
      >
        {comparing ? "Refresh diff" : "Compare"}
      </Button>
      {onAttachPair === undefined ? null : (
        <Button
          type="button"
          size="xs"
          variant="outline"
          data-testid="browser-visual-diff-attach-pair"
          onClick={onAttachPair}
        >
          <PaperclipIcon className="size-3" />
          <span>Attach pair</span>
        </Button>
      )}
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              aria-label="Replace pinned before capture"
              data-testid="browser-visual-diff-repin"
              className="inline-flex size-6 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
              onClick={onRepin}
            />
          }
        >
          <RefreshCwIcon className="size-3" />
        </TooltipTrigger>
        <TooltipPopup side="bottom">Re-pin current {subject} as Before</TooltipPopup>
      </Tooltip>
      <button
        type="button"
        aria-label="Clear pinned before capture"
        data-testid="browser-visual-diff-clear"
        className="inline-flex size-6 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
        onClick={onClear}
      >
        <XIcon className="size-3.5" />
      </button>
    </div>
  );
}

/**
 * Interactive Before/After comparison overlay mounted above the browser slot
 * (inside the overlay portal) so it never collides with `<webview>` stacking.
 */
export function BrowserVisualDiffOverlay({
  comparison,
  onRefreshAfter,
  onAttachPair,
  onClose,
}: {
  readonly comparison: VisualDiffComparison;
  readonly onRefreshAfter: () => void;
  readonly onAttachPair?: (() => void) | undefined;
  readonly onClose: () => void;
}) {
  const [mode, setMode] = useState<"slider" | "side-by-side">("slider");
  const [splitPercent, setSplitPercent] = useState(50);
  const [metrics, setMetrics] = useState<ImageDiffMetrics | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    void computeImageDiffMetrics(comparison.before.dataUrl, comparison.after.dataUrl).then(
      (result) => {
        if (!cancelled) setMetrics(result);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [comparison.after.dataUrl, comparison.before.dataUrl]);

  const updateSplitFromClientX = (clientX: number) => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const pct = Math.max(0, Math.min(100, ((clientX - rect.left) / rect.width) * 100));
    setSplitPercent(pct);
  };

  const openFullscreen = () => {
    openExpandedImagePreview({
      images: [
        {
          name: "Before and After",
          detail: comparison.after.url ?? comparison.before.url ?? undefined,
          src: comparison.after.dataUrl,
          before: { load: async () => comparison.before.dataUrl },
          startOn: "after",
        },
      ],
      index: 0,
    });
  };

  return (
    <div
      data-testid="browser-visual-diff-overlay"
      className="@container/visual-diff pointer-events-auto absolute inset-0 z-20 flex flex-col bg-background text-foreground"
    >
      <div className="flex min-h-9 shrink-0 flex-wrap items-center gap-1.5 border-b border-border bg-card px-2.5 py-1 text-xs select-none">
        <div className="inline-flex rounded-sm border border-border bg-background p-0.5">
          <button
            type="button"
            data-testid="browser-visual-diff-mode-slider"
            className={cn(
              "inline-flex items-center gap-1 rounded-xs px-2 py-0.5 text-[11px]",
              mode === "slider"
                ? "bg-accent font-medium text-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
            onClick={() => setMode("slider")}
          >
            <SlidersHorizontalIcon className="size-3" />
            <span>Slider</span>
          </button>
          <button
            type="button"
            data-testid="browser-visual-diff-mode-split"
            className={cn(
              "inline-flex items-center gap-1 rounded-xs px-2 py-0.5 text-[11px]",
              mode === "side-by-side"
                ? "bg-accent font-medium text-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
            onClick={() => setMode("side-by-side")}
          >
            <Columns2Icon className="size-3" />
            <span>Side by side</span>
          </button>
        </div>

        {metrics !== null ? (
          <span
            data-testid="browser-visual-diff-percent"
            className="ms-1 font-mono text-[11px] tabular-nums text-muted-foreground"
          >
            {metrics.changedPercent}% pixels changed
            {!metrics.sameSize ? " (size changed)" : ""}
          </span>
        ) : null}

        <div className="ms-auto flex items-center gap-1">
          <Button type="button" size="xs" variant="ghost" onClick={onRefreshAfter}>
            <RefreshCwIcon className="size-3" />
            <span>Recapture after</span>
          </Button>
          <Button type="button" size="xs" variant="ghost" onClick={openFullscreen}>
            <Maximize2Icon className="size-3" />
            <span>Full screen</span>
          </Button>
          {onAttachPair === undefined ? null : (
            <Button
              type="button"
              size="xs"
              variant="default"
              data-testid="browser-visual-diff-overlay-attach"
              onClick={onAttachPair}
            >
              <PaperclipIcon className="size-3" />
              <span>Attach pair</span>
            </Button>
          )}
          <button
            type="button"
            aria-label="Close visual diff"
            data-testid="browser-visual-diff-overlay-close"
            className="inline-flex size-6 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={onClose}
          >
            <XIcon className="size-3.5" />
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto p-3">
        {mode === "slider" ? (
          <div className="flex h-full flex-col items-center justify-center gap-2">
            <div
              ref={stageRef}
              className="relative max-h-full max-w-full cursor-ew-resize overflow-hidden rounded-md border border-border bg-muted/30 select-none"
              onPointerDown={(event) => {
                event.currentTarget.setPointerCapture(event.pointerId);
                updateSplitFromClientX(event.clientX);
              }}
              onPointerMove={(event) => {
                if (event.buttons === 1) {
                  updateSplitFromClientX(event.clientX);
                }
              }}
            >
              <img
                src={comparison.after.dataUrl}
                alt="After capture"
                draggable={false}
                className="block max-h-[calc(100vh-14rem)] max-w-full object-contain"
              />
              <img
                src={comparison.before.dataUrl}
                alt="Before capture"
                draggable={false}
                className="pointer-events-none absolute inset-0 size-full object-contain"
                style={{ clipPath: `inset(0 ${100 - splitPercent}% 0 0)` }}
              />
              <div
                aria-hidden
                className="pointer-events-none absolute inset-y-0 w-0.5 bg-primary"
                style={{ left: `${splitPercent}%` }}
              />
              <span className="pointer-events-none absolute left-2 top-2 rounded-xs bg-background/90 px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                Before
              </span>
              <span className="pointer-events-none absolute right-2 top-2 rounded-xs bg-background/90 px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                After
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={100}
              value={Math.round(splitPercent)}
              aria-label="Before and after comparison position"
              data-testid="browser-visual-diff-slider"
              className="w-64 max-w-full accent-primary"
              onChange={(event) => setSplitPercent(Number(event.target.value))}
            />
          </div>
        ) : (
          <div className="grid h-full grid-cols-1 gap-3 @md/visual-diff:grid-cols-2">
            <div className="flex min-h-0 flex-col gap-1">
              <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                <span className="font-medium text-foreground">Before</span>
                <span className="font-mono text-[10px] tabular-nums">
                  {comparison.before.width}×{comparison.before.height}
                </span>
              </div>
              <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-md border border-border bg-muted/30 p-1">
                <img
                  src={comparison.before.dataUrl}
                  alt="Before capture"
                  draggable={false}
                  className="max-h-full max-w-full object-contain"
                />
              </div>
            </div>
            <div className="flex min-h-0 flex-col gap-1">
              <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                <span className="font-medium text-foreground">After</span>
                <span className="font-mono text-[10px] tabular-nums">
                  {comparison.after.width}×{comparison.after.height}
                </span>
              </div>
              <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-md border border-border bg-muted/30 p-1">
                <img
                  src={comparison.after.dataUrl}
                  alt="After capture"
                  draggable={false}
                  className="max-h-full max-w-full object-contain"
                />
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
