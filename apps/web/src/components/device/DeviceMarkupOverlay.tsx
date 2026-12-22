/**
 * Draw on a frozen device frame and send it to the chat with a note. Elements
 * a closed stroke goes round travel with the picture.
 */
import type { DeviceAxElement } from "@threadlines/client-runtime/device";

import { type MarkupStroke, PictureMarkup } from "../markup/PictureMarkup";
import type { DeviceComposerAttachResult } from "./deviceComposerHandoff";
import type { DeviceMarkupFrame } from "./useDeviceEvidence";

/** Elements one drawing names at most. */
const MAX_CIRCLED = 8;

/** A stroke counts as going round something when it ends near where it began. */
function closedStroke(stroke: MarkupStroke): boolean {
  if (stroke.length < 8) return false;
  const xs = stroke.map((point) => point.x);
  const ys = stroke.map((point) => point.y);
  const span = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
  const first = stroke[0]!;
  const last = stroke.at(-1)!;
  return span > 0 && Math.hypot(last.x - first.x, last.y - first.y) <= span * 0.35;
}

function inside(stroke: MarkupStroke, x: number, y: number): boolean {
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
  strokes: ReadonlyArray<MarkupStroke>,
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
  return (
    <PictureMarkup
      picture={{ src: frame.dataUrl, width: frame.width, height: frame.height }}
      name={props.deviceName}
      alt={`Screenshot of ${props.deviceName}`}
      status={(strokes) => {
        const count = circledDeviceElements(strokes, frame.elements, frame).length;
        return count > 0 ? (
          <span
            className="ml-auto truncate pl-2 text-[11px] text-muted-foreground select-none"
            data-testid="device-markup-circled"
          >
            {count === 1 ? "1 element circled" : `${count} elements circled`}
          </span>
        ) : null;
      }}
      onCancel={props.onCancel}
      onAttach={({ dataUrl, note, strokes }) =>
        props.onAttach({
          dataUrl,
          note,
          circled: circledDeviceElements(strokes, frame.elements, frame),
        })
      }
      testId="device-markup"
      className={props.className}
    />
  );
}
