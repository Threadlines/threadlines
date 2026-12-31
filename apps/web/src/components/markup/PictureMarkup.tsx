/**
 * Draw on a picture and send it to the chat with a note: one blue pen, as in
 * the browser panel's drawing, and an eraser that lifts whole strokes. The
 * Device tab draws on a frozen screen with it, the picture viewer on whatever
 * picture is open.
 */
import { EraserIcon, PaperclipIcon, PencilIcon, Trash2Icon, Undo2Icon } from "lucide-react";
import { type PointerEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";

import { isInputMethodKey } from "~/lib/inputMethod";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

/** The browser drawing's ink and width, in CSS px on screen. */
const INK = "#4c8dff";
const INK_WIDTH = 3;
/** How near, in CSS px, the eraser must pass to lift a stroke. */
const ERASE_RADIUS = 10;
const STAGE_PADDING = 8;

export type MarkupPoint = { readonly x: number; readonly y: number };
/** A line as drawn, in the picture's own pixels. */
export type MarkupStroke = ReadonlyArray<MarkupPoint>;
type DrawnStroke = { readonly id: number; readonly points: MarkupStroke };

/** The picture drawn on, and its size in its own pixels. */
export interface MarkupPicture {
  readonly src: string;
  readonly width: number;
  readonly height: number;
}

function pathOf(stroke: MarkupStroke): string {
  return stroke.map((point, index) => `${index === 0 ? "M" : "L"}${point.x} ${point.y}`).join(" ");
}

async function composite(
  picture: MarkupPicture,
  strokes: ReadonlyArray<MarkupStroke>,
  lineWidth: number,
): Promise<string> {
  const image = new Image();
  image.src = picture.src;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = picture.width || image.naturalWidth;
  canvas.height = picture.height || image.naturalHeight;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not draw the marked-up picture.");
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

export function PictureMarkup(props: {
  readonly picture: MarkupPicture;
  /** What is drawn on, as in "Mark up iPhone 17". */
  readonly name: string;
  readonly alt: string;
  readonly initialNote?: string | undefined;
  /** Said at the end of the tool row about what is drawn so far. */
  readonly status?: ((strokes: ReadonlyArray<MarkupStroke>) => ReactNode) | undefined;
  readonly onCancel: () => void;
  /** Hands the drawing over. A refused one stays open; the parent closes it once it is taken. */
  readonly onAttach: (drawing: {
    readonly dataUrl: string;
    readonly note: string;
    readonly strokes: ReadonlyArray<MarkupStroke>;
  }) => Promise<unknown>;
  readonly testId: string;
  readonly className?: string | undefined;
}) {
  const { picture } = props;
  const [drawn, setDrawn] = useState<ReadonlyArray<DrawnStroke>>([]);
  const strokes = drawn.map((stroke) => stroke.points);
  const nextStrokeId = useRef(0);
  const [tool, setTool] = useState<"pen" | "eraser">("pen");
  const [note, setNote] = useState(props.initialNote ?? "");
  const [pending, setPending] = useState(false);
  const [stage, setStage] = useState({ width: 0, height: 0 });
  const live = useRef<{ readonly pointerId: number; points: MarkupPoint[] } | null>(null);
  const [draft, setDraft] = useState<MarkupStroke | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  // Cancelled while the picture is being made: nothing is attached.
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);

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

  // The picture fitted inside the stage; strokes are kept in its own pixels.
  const aspect =
    picture.width > 0 && picture.height > 0 ? picture.width / picture.height : 9 / 19.5;
  const roomW = Math.max(0, stage.width - 2 * STAGE_PADDING);
  const roomH = Math.max(0, stage.height - 2 * STAGE_PADDING);
  const shown =
    roomW / Math.max(roomH, 1) > aspect
      ? { width: roomH * aspect, height: roomH }
      : { width: roomW, height: roomW / aspect };
  const pixelsPerCss = shown.width > 0 ? (picture.width || shown.width) / shown.width : 1;
  const viewW = picture.width || shown.width || 1;
  const viewH = picture.height || shown.height || 1;

  const pointOf = (event: PointerEvent<SVGSVGElement>): MarkupPoint => {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) / Math.max(rect.width, 1)) * viewW,
      y: ((event.clientY - rect.top) / Math.max(rect.height, 1)) * viewH,
    };
  };
  const erase = (point: MarkupPoint) => {
    const reach = ERASE_RADIUS * pixelsPerCss;
    setDrawn((current) => {
      const kept = current.filter(
        (stroke) => !stroke.points.some((p) => Math.hypot(p.x - point.x, p.y - point.y) <= reach),
      );
      return kept.length === current.length ? current : kept;
    });
  };
  const undo = () => setDrawn((current) => current.slice(0, -1));

  const attach = async () => {
    if (pending) return;
    setPending(true);
    try {
      const dataUrl = await composite(picture, strokes, Math.max(2, INK_WIDTH * pixelsPerCss));
      if (open.current) await props.onAttach({ dataUrl, note, strokes });
    } finally {
      setPending(false);
    }
  };

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      role="dialog"
      aria-label={`Mark up ${props.name}`}
      data-testid={props.testId}
      className={cn(
        "absolute inset-0 z-30 flex flex-col bg-background outline-none",
        props.className,
      )}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          props.onCancel();
          return;
        }
        // In the note, undo is the text's own.
        const undoKey = event.key.toLowerCase() === "z" && (event.metaKey || event.ctrlKey);
        if (undoKey && !event.shiftKey && !(event.target instanceof HTMLInputElement)) {
          event.preventDefault();
          event.stopPropagation();
          undo();
        }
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
              src={picture.src}
              alt={props.alt}
              draggable={false}
              className="absolute inset-0 size-full select-none"
            />
            <svg
              data-testid={`${props.testId}-canvas`}
              aria-label="Drawing area"
              role="img"
              viewBox={`0 0 ${viewW} ${viewH}`}
              preserveAspectRatio="none"
              className={cn(
                "absolute inset-0 size-full touch-none",
                tool === "pen" ? "cursor-crosshair" : "cursor-cell",
              )}
              onPointerDown={(event) => {
                // One finger draws; a second one down meanwhile is not a new line.
                if (event.button !== 0 || pending || live.current) return;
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
              onPointerCancel={(event) => {
                if (live.current?.pointerId !== event.pointerId) return;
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
      <div className="mx-auto flex w-full max-w-xl shrink-0 flex-col gap-1.5 px-2 pt-1 pb-2">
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
            onClick={undo}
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
          {props.status?.(strokes)}
        </div>
        <Input
          size="sm"
          aria-label="Note for the agent"
          placeholder="Add a note (optional)"
          value={note}
          onChange={(event) => setNote(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !isInputMethodKey(event.nativeEvent)) {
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
