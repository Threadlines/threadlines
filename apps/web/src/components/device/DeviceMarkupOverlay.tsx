/**
 * Draw on a frozen device frame and send it to the chat with a note. The ink
 * matches the browser's drawing (one blue pen, an eraser that lifts whole
 * strokes); elements a closed stroke goes round travel with the picture.
 */
import type { DeviceAxElement } from "@threadlines/client-runtime/device";
import { EraserIcon, PaperclipIcon, PencilIcon, Trash2Icon, Undo2Icon } from "lucide-react";
import { type PointerEvent, useCallback, useEffect, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import type { DeviceComposerAttachResult } from "./deviceComposerHandoff";
import type { DeviceMarkupFrame } from "./useDeviceEvidence";

/** The browser drawing's ink and width, in CSS px on screen. */
const INK = "#4c8dff";
const INK_WIDTH = 3;
/** How near, in CSS px, the eraser must pass to lift a stroke. */
const ERASE_RADIUS = 10;
const STAGE_PADDING = 8;
/** Elements one drawing names at most. */
const MAX_CIRCLED = 8;

type Point = { readonly x: number; readonly y: number };
type Stroke = ReadonlyArray<Point>;
type DrawnStroke = { readonly id: number; readonly points: Stroke };

/** A stroke counts as going round something when it ends near where it began. */
function closedStroke(stroke: Stroke): boolean {
  if (stroke.length < 8) return false;
  const xs = stroke.map((point) => point.x);
  const ys = stroke.map((point) => point.y);
  const span = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
  const first = stroke[0]!;
  const last = stroke.at(-1)!;
  return span > 0 && Math.hypot(last.x - first.x, last.y - first.y) <= span * 0.35;
}

function inside(stroke: Stroke, x: number, y: number): boolean {
  let hit = false;
  for (let i = 0, j = stroke.length - 1; i < stroke.length; j = i, i += 1) {
    const a = stroke[i]!;
    const b = stroke[j]!;
    if (a.y > y !== b.y > y && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) hit = !hit;
  }
  return hit;
}

/** Labeled elements whose centre a closed stroke encloses, smallest first. */
export function circledDeviceElements(
  strokes: ReadonlyArray<Stroke>,
  elements: ReadonlyArray<DeviceAxElement>,
  frame: { readonly width: number; readonly height: number },
): ReadonlyArray<DeviceAxElement> {
  if (frame.width <= 0 || frame.height <= 0) return [];
  const loops = strokes.filter(closedStroke);
  if (loops.length === 0) return [];
  const found = elements.filter((element) => {
    if (!element.label && !element.resourceId && !element.text) return false;
    const cx = (element.x + element.width / 2) * frame.width;
    const cy = (element.y + element.height / 2) * frame.height;
    return loops.some((loop) => inside(loop, cx, cy));
  });
  return found.toSorted((a, b) => a.width * a.height - b.width * b.height).slice(0, MAX_CIRCLED);
}

function pathOf(stroke: Stroke): string {
  return stroke.map((point, index) => `${index === 0 ? "M" : "L"}${point.x} ${point.y}`).join(" ");
}

async function composite(
  frame: DeviceMarkupFrame,
  strokes: ReadonlyArray<Stroke>,
  lineWidth: number,
): Promise<string> {
  const image = new Image();
  image.src = frame.dataUrl;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = frame.width || image.naturalWidth;
  canvas.height = frame.height || image.naturalHeight;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not draw the marked-up screenshot.");
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  context.strokeStyle = INK;
  context.lineWidth = lineWidth;
  context.lineCap = "round";
  context.lineJoin = "round";
  for (const stroke of strokes) {
    if (stroke.length === 0) continue;
    context.beginPath();
    context.moveTo(stroke[0]!.x, stroke[0]!.y);
    // A single tap still leaves a dot.
    if (stroke.length === 1) context.lineTo(stroke[0]!.x + 0.01, stroke[0]!.y);
    for (const point of stroke.slice(1)) context.lineTo(point.x, point.y);
    context.stroke();
  }
  return canvas.toDataURL("image/png");
}

export function DeviceMarkupOverlay(props: {
  readonly frame: DeviceMarkupFrame;
  readonly deviceName: string;
  readonly onCancel: () => void;
  readonly onAttach: (drawing: {
    readonly dataUrl: string;
    readonly note: string;
    readonly circled: ReadonlyArray<DeviceAxElement>;
  }) => Promise<DeviceComposerAttachResult>;
  readonly className?: string;
}) {
  const { frame } = props;
  const [drawn, setDrawn] = useState<ReadonlyArray<DrawnStroke>>([]);
  const strokes = drawn.map((stroke) => stroke.points);
  const nextStrokeId = useRef(0);
  const [tool, setTool] = useState<"pen" | "eraser">("pen");
  const [note, setNote] = useState("");
  const [pending, setPending] = useState(false);
  const [stage, setStage] = useState({ width: 0, height: 0 });
  const live = useRef<{ readonly pointerId: number; points: Point[] } | null>(null);
  const [draft, setDraft] = useState<Stroke | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const stageRef = useCallback((element: HTMLDivElement | null) => {
    if (!element) return;
    const update = () => {
      const rect = element.getBoundingClientRect();
      setStage((current) =>
        current.width === rect.width && current.height === rect.height
          ? current
          : { width: rect.width, height: rect.height },
      );
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
  }, []);

  // The frame fitted inside the stage; strokes are kept in the frame's own pixels.
  const aspect = frame.width > 0 && frame.height > 0 ? frame.width / frame.height : 9 / 19.5;
  const roomW = Math.max(0, stage.width - 2 * STAGE_PADDING);
  const roomH = Math.max(0, stage.height - 2 * STAGE_PADDING);
  const shown =
    roomW / Math.max(roomH, 1) > aspect
      ? { width: roomH * aspect, height: roomH }
      : { width: roomW, height: roomW / aspect };
  const pixelsPerCss = shown.width > 0 ? (frame.width || shown.width) / shown.width : 1;
  const viewW = frame.width || shown.width || 1;
  const viewH = frame.height || shown.height || 1;

  const pointOf = (event: PointerEvent<SVGSVGElement>): Point => {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) / Math.max(rect.width, 1)) * viewW,
      y: ((event.clientY - rect.top) / Math.max(rect.height, 1)) * viewH,
    };
  };
  const erase = (point: Point) => {
    const reach = ERASE_RADIUS * pixelsPerCss;
    setDrawn((current) => {
      const kept = current.filter(
        (stroke) => !stroke.points.some((p) => Math.hypot(p.x - point.x, p.y - point.y) <= reach),
      );
      return kept.length === current.length ? current : kept;
    });
  };

  const attach = async () => {
    if (pending) return;
    setPending(true);
    try {
      const dataUrl = await composite(frame, strokes, Math.max(2, INK_WIDTH * pixelsPerCss));
      // A declined drawing stays open; the parent closes it once it reached the chat.
      await props.onAttach({
        dataUrl,
        note,
        circled: circledDeviceElements(strokes, frame.elements, frame),
      });
    } finally {
      setPending(false);
    }
  };

  const circledCount = circledDeviceElements(strokes, frame.elements, frame).length;

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      role="dialog"
      aria-label={`Mark up ${props.deviceName}`}
      data-testid="device-markup"
      className={cn(
        "absolute inset-0 z-30 flex flex-col bg-background outline-none",
        props.className,
      )}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        props.onCancel();
      }}
    >
      <div ref={stageRef} className="relative min-h-0 flex-1">
        {shown.width > 0 ? (
          <div
            className="absolute overflow-hidden rounded-md ring-1 ring-border"
            style={{
              width: shown.width,
              height: shown.height,
              left: (stage.width - shown.width) / 2,
              top: (stage.height - shown.height) / 2,
            }}
          >
            <img
              src={frame.dataUrl}
              alt={`Screenshot of ${props.deviceName}`}
              draggable={false}
              className="absolute inset-0 size-full select-none"
            />
            <svg
              data-testid="device-markup-canvas"
              aria-label="Drawing area"
              role="img"
              viewBox={`0 0 ${viewW} ${viewH}`}
              preserveAspectRatio="none"
              className={cn(
                "absolute inset-0 size-full touch-none",
                tool === "pen" ? "cursor-crosshair" : "cursor-cell",
              )}
              onPointerDown={(event) => {
                if (event.button !== 0 || pending) return;
                event.preventDefault();
                event.currentTarget.setPointerCapture(event.pointerId);
                const point = pointOf(event);
                if (tool === "eraser") {
                  live.current = { pointerId: event.pointerId, points: [] };
                  erase(point);
                  return;
                }
                live.current = { pointerId: event.pointerId, points: [point] };
                setDraft([point]);
              }}
              onPointerMove={(event) => {
                const held = live.current;
                if (!held || held.pointerId !== event.pointerId) return;
                const point = pointOf(event);
                if (tool === "eraser") {
                  erase(point);
                  return;
                }
                held.points.push(point);
                setDraft([...held.points]);
              }}
              onPointerUp={(event) => {
                const held = live.current;
                if (!held || held.pointerId !== event.pointerId) return;
                live.current = null;
                setDraft(null);
                if (tool === "pen" && held.points.length > 0) {
                  const stroke = { id: nextStrokeId.current++, points: held.points };
                  setDrawn((current) => [...current, stroke]);
                }
              }}
              onPointerCancel={() => {
                live.current = null;
                setDraft(null);
              }}
            >
              {[...drawn, ...(draft ? [{ id: -1, points: draft }] : [])].map(({ id, points }) => (
                <path
                  key={id}
                  d={points.length === 1 ? `${pathOf(points)} l0.01 0` : pathOf(points)}
                  fill="none"
                  stroke={INK}
                  strokeWidth={INK_WIDTH}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  vectorEffect="non-scaling-stroke"
                />
              ))}
            </svg>
          </div>
        ) : null}
      </div>
      <div className="flex shrink-0 flex-col gap-1.5 px-2 pt-1 pb-2">
        <div className="flex items-center gap-0.5" role="toolbar" aria-label="Markup tools">
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Pen"
            tooltip="Pen"
            aria-pressed={tool === "pen"}
            data-pressed={tool === "pen" ? "" : undefined}
            onClick={() => setTool("pen")}
          >
            <PencilIcon />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Eraser"
            tooltip="Eraser"
            aria-pressed={tool === "eraser"}
            data-pressed={tool === "eraser" ? "" : undefined}
            onClick={() => setTool("eraser")}
          >
            <EraserIcon />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Undo"
            tooltip="Undo"
            disabled={strokes.length === 0}
            onClick={() => setDrawn((current) => current.slice(0, -1))}
          >
            <Undo2Icon />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Clear drawing"
            tooltip="Clear drawing"
            disabled={strokes.length === 0}
            onClick={() => setDrawn([])}
          >
            <Trash2Icon />
          </Button>
          {circledCount > 0 ? (
            <span
              className="ml-auto truncate pl-2 text-[11px] text-muted-foreground select-none"
              data-testid="device-markup-circled"
            >
              {circledCount === 1 ? "1 element circled" : `${circledCount} elements circled`}
            </span>
          ) : null}
        </div>
        <Input
          size="sm"
          aria-label="Note for the agent"
          placeholder="Add a note (optional)"
          value={note}
          onChange={(event) => setNote(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void attach();
            }
          }}
        />
        <div className="flex items-center justify-end gap-1">
          <Button size="xs" variant="ghost" onClick={props.onCancel}>
            Cancel
          </Button>
          <Button size="xs" disabled={pending} onClick={() => void attach()}>
            <PaperclipIcon />
            Attach to chat
          </Button>
        </div>
      </div>
    </div>
  );
}
