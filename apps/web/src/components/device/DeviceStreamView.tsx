// @effect-diagnostics globalTimers:off - Wheel scroll release and tap ring fade run on plain DOM timers.
import type { DevicePlatform } from "@threadlines/contracts";
import {
  type DeviceAxElement,
  deviceAxElementAt,
  type DuoPanelId,
} from "@threadlines/client-runtime/device";
import {
  type CSSProperties,
  type PointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import { CheckIcon, PaperclipIcon, XIcon } from "lucide-react";

import { isInputMethodKey } from "~/lib/inputMethod";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { DeviceBodyView } from "./DeviceBody";
import { DeviceLoadingView } from "./DeviceLoadingView";
import { DeviceDuoControls, DeviceFoldControls } from "./DeviceSideControls";
import {
  bodyBox,
  DEVICE_BUTTON_DEPTH,
  deviceScreenAspect,
  deviceScreenRotation,
  duoLayout,
  duoPanelPoint,
  duoScreenRect,
  duoTouchPoint,
  fitDeviceFrame,
  fitTurned,
  type Rect,
  singleDeviceTurns,
  turnRect,
} from "./deviceFrameLayout";
import { deviceShape } from "./deviceShapes";
import { useAndroidFold } from "./useAndroidFold";
import { useDeviceAccessibility } from "./useDeviceAccessibility";
import { DEVICE_ATTACH_CONFIRM_MS } from "./useDeviceEvidence";
import type { DeviceStream, DeviceStreamState } from "./useDeviceStream";

/** The plain frame's bezel, in px, for a device without a known outline. */
const BEZEL = 6;
/** The bezel and the frame's 1px hairline. */
const FRAME_INSET = BEZEL + 1;
/** Room around a drawn body for its buttons and the focus ring, in px. */
const STAGE_MARGIN = 10;

/** Movement in px before a press switches from pointer cursor to grabbing. */
const DRAG_CURSOR_THRESHOLD_PX = 4;
/** Idle window after the last wheel tick before lifting the virtual scroll touch. */
const WHEEL_END_DELAY_MS = 120;
/** Brief hold before fading out the tap indicator on release so quick taps stay visible. */
const TAP_INDICATOR_HOLD_MS = 90;
/** Keep wheel-emulated touch anchors clear of OS edge gestures (notification shade, back swipe). */
const WHEEL_ANCHOR_MIN = 0.15;
const WHEEL_ANCHOR_MAX = 0.85;
const WHEEL_BOUND_MIN = 0.08;
const WHEEL_BOUND_MAX = 0.92;
const WHEEL_MAX_STEP = 0.25;

const EDITABLE_AX_ROLES = new Set([
  "EditText",
  "AutoCompleteTextView",
  "MultiAutoCompleteTextView",
  "AppCompatEditText",
  "TextInputEditText",
  "TextField",
  "SecureTextField",
  "SearchField",
]);

function isEditableAxElement(element: DeviceAxElement | null, platform: DevicePlatform): boolean {
  if (!element) return false;
  if (EDITABLE_AX_ROLES.has(element.role)) return true;
  if (platform === "ios" && element.role === "TextView") return true;
  return element.role.endsWith("EditText");
}

/** Command shortcuts forwarded to the focused device screen without stealing app/window chords. */
function isDeviceMetaEditChord(event: {
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly key: string;
}): boolean {
  if (!event.metaKey || event.ctrlKey || event.altKey) return false;
  const lower = event.key.toLowerCase();
  if (lower === "a" && !event.shiftKey) return true;
  if (lower === "z") return true;
  if (
    event.key === "ArrowLeft" ||
    event.key === "ArrowRight" ||
    event.key === "ArrowUp" ||
    event.key === "ArrowDown"
  ) {
    return true;
  }
  if (event.key === "Backspace" && !event.shiftKey) return true;
  return false;
}

/** Ctrl shortcuts that Android text editing consumes; other Ctrl chords stay free for app bindings. */
function isAndroidCtrlEditChord(event: {
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly key: string;
}): boolean {
  if (!event.ctrlKey || event.metaKey || event.altKey) return false;
  const lower = event.key.toLowerCase();
  if (lower === "a" && !event.shiftKey) return true;
  if (lower === "z") return true;
  if (lower === "y" && !event.shiftKey) return true;
  if (
    event.key === "ArrowLeft" ||
    event.key === "ArrowRight" ||
    event.key === "ArrowUp" ||
    event.key === "ArrowDown"
  ) {
    return true;
  }
  if ((event.key === "Backspace" || event.key === "Delete") && !event.shiftKey) return true;
  return false;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** Where the user's finger is going: a display and its gesture, or the plain screen. */
type ActivePointer = {
  readonly id: number;
  readonly startClientX: number;
  readonly startClientY: number;
  dragging: boolean;
  x: number;
  y: number;
  /** Visual 0..1 coords on the active screen, for recording Duo gestures. */
  visual?: { readonly x: number; readonly y: number };
  /** iPhone Duo: the display the gesture started on. */
  readonly panel?: DuoPanelId;
};

/** An in-flight wheel/trackpad scroll translated into a virtual touch drag. */
type ActiveWheelScroll = {
  /** Anchor in visual 0..1 screen coords (so Duo scrolls follow screen axes in every rotation). */
  readonly anchorX: number;
  readonly anchorY: number;
  /** Current touch position in visual 0..1 screen coords. */
  readonly vx: number;
  readonly vy: number;
  /** Last raw framebuffer coords sent (equals vx/vy on non-Duo devices). */
  readonly rawX: number;
  readonly rawY: number;
  readonly panel?: DuoPanelId;
  readonly timer: ReturnType<typeof setTimeout> | null;
};

const rectStyle = (rect: Rect): CSSProperties => ({
  left: rect.x,
  top: rect.y,
  width: rect.width,
  height: rect.height,
});

/**
 * The device's live screen in a frame drawn for its model (the plain rounded
 * frame when the model is unknown). Pointer input becomes touches, keys go
 * to the device while the screen has focus, and paste types the clipboard.
 * An iPhone Duo shows the display in front, and both part way open, with its
 * stances beside it; an Android foldable gets fold and unfold. The
 * accessibility overlay draws the element frames over the screen, with the
 * label on hover, or on tap in inspect mode (where taps stay off the device).
 * The frame keeps the last picture while a dropped stream reconnects.
 */
export function DeviceStreamView(props: {
  readonly platform: DevicePlatform;
  readonly deviceName: string;
  readonly deviceDescription: string;
  readonly stream: DeviceStream;
  readonly state: DeviceStreamState;
  readonly deviceId?: string;
  /** `DeviceSummary.model`: picks the frame. */
  readonly model?: string | undefined;
  readonly physical?: boolean;
  /** Draw the accessibility element frames over the screen. */
  readonly axOverlay?: boolean;
  /** With the overlay: a tap shows the element's label instead of reaching the device. */
  readonly axInspect?: boolean;
  /** Inspect mode: attaches the tapped element to the chat; true when it got there. */
  readonly onAttachElement?: (element: DeviceAxElement, note: string) => boolean;
  /** Inspect mode: attaches the whole screen hierarchy. */
  readonly onAttachTree?: () => void;
}) {
  const { stream, state, platform } = props;
  const { client } = stream;
  const streaming = state.status === "streaming";
  // Reads beside the stream (fold, accessibility) run only while it is on screen.
  const live = streaming && state.active;
  const [host, setHost] = useState({ width: 0, height: 0 });
  const hostRef = useCallback((element: HTMLDivElement | null) => {
    if (!element) return;
    const update = () => {
      const rect = element.getBoundingClientRect();
      setHost((current) =>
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
  const mountMainCanvas = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return;
      node.append(stream.canvas);
      return () => stream.canvas.remove();
    },
    [stream.canvas],
  );
  const mountCoverCanvas = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return;
      node.append(stream.panelCanvases.cover);
      return () => stream.panelCanvases.cover.remove();
    },
    [stream.panelCanvases.cover],
  );
  const mountInnerCanvas = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return;
      node.append(stream.panelCanvases.inner);
      return () => stream.panelCanvases.inner.remove();
    },
    [stream.panelCanvases.inner],
  );

  // Android foldables: the fold controls, and the frame follows the posture.
  const fold = useAndroidFold({
    transport: stream.transport,
    deviceId: props.deviceId ?? "",
    active: platform === "android" && !props.physical && !!props.deviceId && live,
    screenKey: state.screen ? `${state.screen.width}x${state.screen.height}` : null,
  });

  const aspect = deviceScreenAspect(platform, state.screen);
  const shape = deviceShape(
    { platform, model: props.model, physical: props.physical ?? false },
    { foldable: fold.fold?.supported === true, portraitAspect: Math.min(aspect, 1 / aspect) },
  );
  const screen = state.screen;
  // The Duo's own drawing needs the helper's hinge and its fixed feeds; otherwise the plain screen.
  const duo =
    shape?.kind === "duo" &&
    platform === "ios" &&
    screen?.supportsHingeAngle === true &&
    state.duoUnavailable === null &&
    state.mode === "video"
      ? { shape, screen }
      : null;
  const duoOn = duo !== null;
  useEffect(() => {
    stream.setDuoPanels(duoOn);
  }, [stream, duoOn]);

  const accessibility = useDeviceAccessibility({
    transport: stream.transport,
    platform,
    deviceId: props.deviceId ?? "",
    enabled: props.axOverlay === true && !!props.deviceId && live,
  });
  const [axFocus, setAxFocus] = useState<{
    readonly element: DeviceAxElement;
    readonly tapped: boolean;
  } | null>(null);
  const axShown = props.axOverlay === true;
  const [prevAxShown, setPrevAxShown] = useState(axShown);
  if (prevAxShown !== axShown) {
    setPrevAxShown(axShown);
    if (!axShown && axFocus !== null) setAxFocus(null);
  }
  // Inspect mode lights the element under the pointer; a tap locks it for the card.
  const [axHoverId, setAxHoverId] = useState<string | null>(null);
  const inspecting = axShown && props.axInspect === true;
  const [prevInspecting, setPrevInspecting] = useState(inspecting);
  if (prevInspecting !== inspecting) {
    setPrevInspecting(inspecting);
    if (axHoverId !== null) setAxHoverId(null);
    if (!inspecting && axFocus?.tapped) setAxFocus(null);
  }
  const heldKeys = useRef(new Map<string, KeyboardEvent>());
  const [screenFocused, setScreenFocused] = useState(false);
  const [dragging, setDragging] = useState(false);
  const touchIndicatorRef = useRef<HTMLSpanElement>(null);
  const touchIndicatorTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wheelScroll = useRef<ActiveWheelScroll | null>(null);

  const showTouchIndicator = (clientX: number, clientY: number) => {
    const layer = layerRef.current;
    const dot = touchIndicatorRef.current;
    if (!layer || !dot) return;
    if (touchIndicatorTimer.current !== null) {
      clearTimeout(touchIndicatorTimer.current);
      touchIndicatorTimer.current = null;
    }
    const rect = layer.getBoundingClientRect();
    dot.style.left = `${clamp(clientX - rect.left, 0, rect.width)}px`;
    dot.style.top = `${clamp(clientY - rect.top, 0, rect.height)}px`;
    dot.style.opacity = "1";
    dot.dataset.active = "true";
  };

  const hideTouchIndicator = useCallback((immediate = false) => {
    if (touchIndicatorTimer.current !== null) {
      clearTimeout(touchIndicatorTimer.current);
      touchIndicatorTimer.current = null;
    }
    const clear = () => {
      const dot = touchIndicatorRef.current;
      if (!dot) return;
      dot.style.opacity = "0";
      delete dot.dataset.active;
    };
    if (immediate) {
      clear();
      return;
    }
    touchIndicatorTimer.current = setTimeout(() => {
      touchIndicatorTimer.current = null;
      clear();
    }, TAP_INDICATOR_HOLD_MS);
  }, []);

  const endWheelScroll = useCallback(() => {
    const active = wheelScroll.current;
    if (!active) return;
    if (active.timer !== null) clearTimeout(active.timer);
    wheelScroll.current = null;
    if (active.panel !== undefined) {
      client.sendRawTouch("end", active.rawX, active.rawY, { x: active.vx, y: active.vy });
    } else {
      client.sendTouch("end", active.rawX, active.rawY);
    }
  }, [client]);

  useEffect(
    () => () => {
      endWheelScroll();
      if (touchIndicatorTimer.current !== null) {
        clearTimeout(touchIndicatorTimer.current);
        touchIndicatorTimer.current = null;
      }
    },
    [endWheelScroll],
  );

  // Lay the drawing out: where it sits, how it turns, and the screen as the user sees it.
  const drawing = (() => {
    if (duo) {
      const layout = duoLayout(duo.screen, duo.shape);
      const fit = fitTurned(layout, layout.turn, host, STAGE_MARGIN + DEVICE_BUTTON_DEPTH);
      const active = duoScreenRect(layout, layout.active);
      return {
        kind: "duo" as const,
        shape: duo.shape,
        layout,
        fit,
        screenRect: active
          ? {
              x: fit.box.x + active.x * fit.scale,
              y: fit.box.y + active.y * fit.scale,
              width: active.width * fit.scale,
              height: active.height * fit.scale,
            }
          : null,
      };
    }
    if (shape?.kind === "single") {
      const body = shape.body;
      const turns = singleDeviceTurns(platform, screen, body.screen.width > body.screen.height);
      const box = bodyBox(body, turns.uprightAspect);
      const fit = fitTurned(box, turns.turn, host, STAGE_MARGIN + DEVICE_BUTTON_DEPTH);
      const visual = turnRect(box.screen, box.width, box.height, turns.turn);
      return {
        kind: "single" as const,
        body,
        box,
        turns,
        fit,
        screenRect: {
          x: fit.box.x + visual.x * fit.scale,
          y: fit.box.y + visual.y * fit.scale,
          width: visual.width * fit.scale,
          height: visual.height * fit.scale,
        },
      };
    }
    const screenBox = fitDeviceFrame(
      aspect,
      Math.max(0, host.width - 2 * FRAME_INSET),
      Math.max(0, host.height - 2 * FRAME_INSET),
    );
    return {
      kind: "plain" as const,
      screenBox,
      rotation: deviceScreenRotation(platform, screen),
      screenRect: {
        x: (host.width - screenBox.width) / 2,
        y: (host.height - screenBox.height) / 2,
        width: screenBox.width,
        height: screenBox.height,
      },
    };
  })();

  // The input layer covers the screen the user sees (the whole drawing on a Duo).
  const layerRect: Rect = drawing.kind === "duo" ? drawing.fit.box : drawing.screenRect;
  const layerOrigin = { x: layerRect.x, y: layerRect.y };

  const activePointer = useRef<ActivePointer | null>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const [layerEl, setLayerEl] = useState<HTMLDivElement | null>(null);
  const bindLayer = useCallback((node: HTMLDivElement | null) => {
    layerRef.current = node;
    setLayerEl(node);
  }, []);
  // After a handoff the input is already on the other display: the stream
  // client lifted or dropped the held touch, so the view just forgets the
  // gesture. Sending its end now would release it on the wrong screen.
  const activeDuoPanel = drawing.kind === "duo" ? drawing.layout.active : null;
  useEffect(() => {
    const pointer = activePointer.current;
    if (pointer?.panel !== undefined && pointer.panel !== activeDuoPanel) {
      activePointer.current = null;
      setDragging(false);
      hideTouchIndicator(true);
    }
    const wheel = wheelScroll.current;
    if (wheel?.panel !== undefined && wheel.panel !== activeDuoPanel) {
      if (wheel.timer !== null) clearTimeout(wheel.timer);
      wheelScroll.current = null;
    }
  }, [activeDuoPanel, hideTouchIndicator]);

  useEffect(() => {
    if (!state.input.connected || (axShown && props.axInspect)) {
      endWheelScroll();
    }
  }, [state.input.connected, axShown, props.axInspect, endWheelScroll]);

  useEffect(() => {
    if (!layerEl) return;
    const onWheel = (event: WheelEvent) => {
      if (
        !state.input.connected ||
        (axShown && props.axInspect) ||
        activePointer.current !== null ||
        event.ctrlKey
      ) {
        return;
      }
      if (event.deltaX === 0 && event.deltaY === 0) return;
      const rect = layerEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height * 0.8 : 1;
      const dx = event.deltaX * unit;
      const dy = event.deltaY * unit;

      if (drawing.kind === "duo") {
        const scale = drawing.fit.scale;
        const screenBox = drawing.screenRect;
        if (scale <= 0 || !screenBox || screenBox.width <= 0 || screenBox.height <= 0) return;
        const point = {
          x: (event.clientX - rect.left) / scale,
          y: (event.clientY - rect.top) / scale,
        };
        const hit = duoTouchPoint(drawing.layout, point.x, point.y);
        if (!hit?.active) return;
        const duoRawAtVisual = (vx: number, vy: number) => {
          const stageX = (screenBox.x - layerOrigin.x + vx * screenBox.width) / scale;
          const stageY = (screenBox.y - layerOrigin.y + vy * screenBox.height) / scale;
          return duoPanelPoint(drawing.layout, hit.panel, stageX, stageY);
        };
        event.preventDefault();
        const stepX = clamp(-dx / screenBox.width, -WHEEL_MAX_STEP, WHEEL_MAX_STEP);
        const stepY = clamp(-dy / screenBox.height, -WHEEL_MAX_STEP, WHEEL_MAX_STEP);
        let active = wheelScroll.current;
        if (active && active.panel !== hit.panel) {
          endWheelScroll();
          active = null;
        }
        if (!active) {
          const anchorX = clamp(
            (event.clientX - rect.left - (screenBox.x - layerOrigin.x)) / screenBox.width,
            WHEEL_ANCHOR_MIN,
            WHEEL_ANCHOR_MAX,
          );
          const anchorY = clamp(
            (event.clientY - rect.top - (screenBox.y - layerOrigin.y)) / screenBox.height,
            WHEEL_ANCHOR_MIN,
            WHEEL_ANCHOR_MAX,
          );
          const raw = duoRawAtVisual(anchorX, anchorY);
          if (!raw) return;
          client.sendRawTouch("begin", raw.x, raw.y, { x: anchorX, y: anchorY });
          active = {
            anchorX,
            anchorY,
            vx: anchorX,
            vy: anchorY,
            rawX: raw.x,
            rawY: raw.y,
            panel: hit.panel,
            timer: null,
          };
          wheelScroll.current = active;
        } else if (active.timer !== null) {
          clearTimeout(active.timer);
        }
        let nextVx = active.vx + stepX;
        let nextVy = active.vy + stepY;
        if (
          nextVx < WHEEL_BOUND_MIN ||
          nextVx > WHEEL_BOUND_MAX ||
          nextVy < WHEEL_BOUND_MIN ||
          nextVy > WHEEL_BOUND_MAX
        ) {
          client.sendRawTouch("end", active.rawX, active.rawY, { x: active.vx, y: active.vy });
          const anchorRaw = duoRawAtVisual(active.anchorX, active.anchorY);
          if (!anchorRaw) {
            wheelScroll.current = null;
            return;
          }
          client.sendRawTouch("begin", anchorRaw.x, anchorRaw.y, {
            x: active.anchorX,
            y: active.anchorY,
          });
          nextVx = clamp(active.anchorX + stepX, WHEEL_BOUND_MIN, WHEEL_BOUND_MAX);
          nextVy = clamp(active.anchorY + stepY, WHEEL_BOUND_MIN, WHEEL_BOUND_MAX);
        }
        const nextRaw = duoRawAtVisual(nextVx, nextVy);
        if (!nextRaw) {
          endWheelScroll();
          return;
        }
        client.sendRawTouch("move", nextRaw.x, nextRaw.y, { x: nextVx, y: nextVy });
        wheelScroll.current = {
          ...active,
          vx: nextVx,
          vy: nextVy,
          rawX: nextRaw.x,
          rawY: nextRaw.y,
          timer: setTimeout(endWheelScroll, WHEEL_END_DELAY_MS),
        };
        return;
      }

      event.preventDefault();
      const stepX = clamp(-dx / rect.width, -WHEEL_MAX_STEP, WHEEL_MAX_STEP);
      const stepY = clamp(-dy / rect.height, -WHEEL_MAX_STEP, WHEEL_MAX_STEP);
      let active = wheelScroll.current;
      if (active && active.panel !== undefined) {
        endWheelScroll();
        active = null;
      }
      if (!active) {
        const anchorX = clamp(
          (event.clientX - rect.left) / rect.width,
          WHEEL_ANCHOR_MIN,
          WHEEL_ANCHOR_MAX,
        );
        const anchorY = clamp(
          (event.clientY - rect.top) / rect.height,
          WHEEL_ANCHOR_MIN,
          WHEEL_ANCHOR_MAX,
        );
        client.sendTouch("begin", anchorX, anchorY);
        active = {
          anchorX,
          anchorY,
          vx: anchorX,
          vy: anchorY,
          rawX: anchorX,
          rawY: anchorY,
          timer: null,
        };
        wheelScroll.current = active;
      } else if (active.timer !== null) {
        clearTimeout(active.timer);
      }
      let nextX = active.vx + stepX;
      let nextY = active.vy + stepY;
      if (
        nextX < WHEEL_BOUND_MIN ||
        nextX > WHEEL_BOUND_MAX ||
        nextY < WHEEL_BOUND_MIN ||
        nextY > WHEEL_BOUND_MAX
      ) {
        client.sendTouch("end", active.rawX, active.rawY);
        client.sendTouch("begin", active.anchorX, active.anchorY);
        nextX = clamp(active.anchorX + stepX, WHEEL_BOUND_MIN, WHEEL_BOUND_MAX);
        nextY = clamp(active.anchorY + stepY, WHEEL_BOUND_MIN, WHEEL_BOUND_MAX);
      }
      client.sendTouch("move", nextX, nextY);
      wheelScroll.current = {
        ...active,
        vx: nextX,
        vy: nextY,
        rawX: nextX,
        rawY: nextY,
        timer: setTimeout(endWheelScroll, WHEEL_END_DELAY_MS),
      };
    };
    layerEl.addEventListener("wheel", onWheel, { passive: false });
    return () => layerEl.removeEventListener("wheel", onWheel);
  }, [
    layerEl,
    state.input.connected,
    axShown,
    props.axInspect,
    drawing,
    layerOrigin.x,
    layerOrigin.y,
    client,
    endWheelScroll,
  ]);

  /** 0..1 of the screen the user sees, for the plain and single frames and the overlay. */
  const screenPoint = (event: PointerEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const x = (event.clientX - rect.left) / rect.width;
    const y = (event.clientY - rect.top) / rect.height;
    return { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) };
  };
  /** A point in the Duo drawing's points, from the stage the layer covers. */
  const duoPoint = (event: PointerEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const scale = drawing.kind === "duo" ? drawing.fit.scale : 0;
    if (rect.width <= 0 || rect.height <= 0 || scale <= 0) return null;
    return { x: (event.clientX - rect.left) / scale, y: (event.clientY - rect.top) / scale };
  };
  /** Visual 0..1 coords inside the active screen rect (for AX overlay and Duo recording). */
  const visualScreenPoint = (event: PointerEvent<HTMLElement>) => {
    const rect = drawing.screenRect;
    const layer = layerRef.current?.getBoundingClientRect();
    if (!rect || !layer || rect.width <= 0 || rect.height <= 0) return undefined;
    const x = (event.clientX - layer.left - (rect.x - layerOrigin.x)) / rect.width;
    const y = (event.clientY - layer.top - (rect.y - layerOrigin.y)) / rect.height;
    return { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) };
  };
  /** The overlay's element under a pointer, in the active screen's fractions. */
  const axElementUnder = (event: PointerEvent<HTMLElement>) => {
    const point = visualScreenPoint(event);
    if (!point) return null;
    return deviceAxElementAt(accessibility.elements, point.x, point.y);
  };

  const begin = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || activePointer.current !== null) return;
    (event.currentTarget.closest("[role=application]") as HTMLElement | null)?.focus();
    if (axShown && props.axInspect) {
      const element = axElementUnder(event);
      setAxFocus(element ? { element, tapped: true } : null);
      return;
    }
    if (!state.input.connected) return;
    endWheelScroll();
    if (drawing.kind === "duo") {
      const point = duoPoint(event);
      if (!point) return;
      const hit = duoTouchPoint(drawing.layout, point.x, point.y);
      // Touches on the display not in front never reach the device.
      if (!hit?.active) return;
      const visual = visualScreenPoint(event);
      event.currentTarget.setPointerCapture(event.pointerId);
      activePointer.current = {
        id: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        dragging: false,
        x: hit.x,
        y: hit.y,
        ...(visual ? { visual } : {}),
        panel: hit.panel,
      };
      showTouchIndicator(event.clientX, event.clientY);
      client.sendRawTouch("begin", hit.x, hit.y, visual);
      return;
    }
    const point = screenPoint(event);
    if (!point) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    activePointer.current = {
      id: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      dragging: false,
      x: point.x,
      y: point.y,
    };
    showTouchIndicator(event.clientX, event.clientY);
    client.sendTouch("begin", point.x, point.y);
  };
  const move = (event: PointerEvent<HTMLDivElement>) => {
    const pointer = activePointer.current;
    if (axShown && !props.axInspect && pointer === null) {
      const element = axElementUnder(event);
      setAxFocus(element ? { element, tapped: false } : null);
    }
    if (inspecting) {
      const id = axElementUnder(event)?.id ?? null;
      setAxHoverId((current) => (current === id ? current : id));
    }
    if (pointer?.id !== event.pointerId) return;
    if (
      !pointer.dragging &&
      Math.hypot(event.clientX - pointer.startClientX, event.clientY - pointer.startClientY) >
        DRAG_CURSOR_THRESHOLD_PX
    ) {
      pointer.dragging = true;
      setDragging(true);
    }
    if (pointer.panel !== undefined && drawing.kind === "duo") {
      const point = duoPoint(event);
      if (!point) return;
      // A drag that reaches the other display ends where it left this one: it never continues there.
      const over = duoTouchPoint(drawing.layout, point.x, point.y);
      if (over && over.panel !== pointer.panel) {
        activePointer.current = null;
        setDragging(false);
        hideTouchIndicator(true);
        client.sendRawTouch("end", pointer.x, pointer.y, pointer.visual);
        return;
      }
      const raw = duoPanelPoint(drawing.layout, pointer.panel, point.x, point.y);
      if (!raw) return;
      const visual = visualScreenPoint(event);
      pointer.x = raw.x;
      pointer.y = raw.y;
      if (visual) pointer.visual = visual;
      showTouchIndicator(event.clientX, event.clientY);
      client.sendRawTouch("move", raw.x, raw.y, visual);
      return;
    }
    const point = screenPoint(event);
    if (!point) return;
    pointer.x = point.x;
    pointer.y = point.y;
    showTouchIndicator(event.clientX, event.clientY);
    client.sendTouch("move", point.x, point.y);
  };
  const end = (event: PointerEvent<HTMLDivElement>) => {
    const pointer = activePointer.current;
    if (pointer?.id !== event.pointerId) return;
    activePointer.current = null;
    if (pointer.dragging) setDragging(false);
    hideTouchIndicator(event.type === "pointercancel" || event.type === "lostpointercapture");
    if (pointer.panel !== undefined) {
      let { x, y } = pointer;
      let visual = pointer.visual;
      if (event.type !== "lostpointercapture" && drawing.kind === "duo") {
        const point = duoPoint(event);
        const raw = point ? duoPanelPoint(drawing.layout, pointer.panel, point.x, point.y) : null;
        if (raw) ({ x, y } = raw);
        visual = visualScreenPoint(event) ?? visual;
      }
      client.sendRawTouch("end", x, y, visual);
      return;
    }
    const point = event.type === "lostpointercapture" ? pointer : (screenPoint(event) ?? pointer);
    client.sendTouch("end", point.x, point.y);
  };

  const loadingRect = drawing.kind === "duo" ? drawing.fit.box : drawing.screenRect;
  const ax = axShown && drawing.screenRect ? drawing.screenRect : null;
  // A tapped label belongs to inspect mode; the element is looked up again in each fresh read.
  // A tapped one stays as tapped when a fresh read misses it, so the card under the user holds.
  const label =
    axShown && axFocus && (!axFocus.tapped || props.axInspect)
      ? (accessibility.elements.find((element) => element.id === axFocus.element.id) ??
        (axFocus.tapped ? axFocus.element : null))
      : null;
  const inspected = inspecting && axFocus?.tapped ? label : null;

  const loading = !streaming ? (
    <div className="absolute z-10 overflow-hidden rounded-md" style={rectStyle(loadingRect)}>
      <DeviceLoadingView
        name={props.deviceName}
        description={props.deviceDescription}
        message={
          state.status === "error"
            ? (state.detail ?? "The stream stopped.")
            : (state.detail ?? "Connecting to the screen…")
        }
        error={state.status === "error"}
      >
        {state.status === "error" ? (
          <Button size="sm" variant="outline" onClick={stream.reconnect}>
            Reconnect
          </Button>
        ) : null}
      </DeviceLoadingView>
    </div>
  ) : null;

  const frameFocused = screenFocused && state.input.connected;
  const touchCursor =
    props.axInspect && axShown
      ? "cursor-help"
      : !state.input.connected
        ? "cursor-default"
        : dragging
          ? "cursor-grabbing"
          : axShown && isEditableAxElement(axFocus?.element ?? null, platform)
            ? "cursor-text"
            : "cursor-pointer";

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <div
        ref={hostRef}
        className={cn(
          "relative min-h-0 min-w-0 flex-1 overflow-hidden outline-none",
          // Fall back to a container focus ring when the device frame itself cannot show focus.
          !state.input.connected &&
            "after:pointer-events-none after:absolute after:inset-0 after:z-20 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring",
        )}
        tabIndex={0}
        role="application"
        aria-label={platform === "ios" ? "iOS Simulator screen" : "Android Emulator screen"}
        data-testid="device-screen"
        data-focused={frameFocused ? "" : undefined}
        onFocus={(event) => {
          if (event.target === event.currentTarget) setScreenFocused(true);
        }}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          // Escape lets go of the inspected element before anything reaches the device.
          if (inspected && event.key === "Escape" && !event.shiftKey) {
            event.preventDefault();
            event.stopPropagation();
            setAxFocus(null);
            return;
          }
          // Shift+Escape releases keyboard focus from the device screen (no keyboard trap).
          if (event.shiftKey && event.key === "Escape") {
            event.preventDefault();
            event.currentTarget.blur();
            return;
          }
          if (event.metaKey) {
            if (!isDeviceMetaEditChord(event)) return;
            event.preventDefault();
            client.sendKey(event.nativeEvent, "down");
            return;
          }
          // Let paste chords fire the paste event.
          if (
            (event.ctrlKey && (event.key === "v" || event.key === "V")) ||
            (event.shiftKey && event.key === "Insert")
          ) {
            return;
          }
          // Leave unrelated Ctrl chords (e.g. Ctrl+1, Ctrl+Tab) uncanceled on Android.
          if (platform === "android" && event.ctrlKey && !isAndroidCtrlEditChord(event)) {
            return;
          }
          event.preventDefault();
          if (platform === "ios") heldKeys.current.set(event.code, event.nativeEvent);
          client.sendKey(event.nativeEvent, "down");
        }}
        onKeyUp={(event) => {
          if (event.target !== event.currentTarget) return;
          const hadKey = heldKeys.current.delete(event.code);
          if (platform === "ios" && !hadKey) return;
          if (event.metaKey && !hadKey) return;
          if (
            !hadKey &&
            ((event.ctrlKey && (event.key === "v" || event.key === "V")) ||
              (event.shiftKey && event.key === "Insert"))
          ) {
            return;
          }
          client.sendKey(event.nativeEvent, "up");
        }}
        onBlur={(event) => {
          if (event.target !== event.currentTarget) return;
          setScreenFocused(false);
          for (const key of heldKeys.current.values()) client.sendKey(key, "up");
          heldKeys.current.clear();
        }}
        onPaste={(event) => {
          if (event.target !== event.currentTarget) return;
          event.preventDefault();
          client.sendText(event.clipboardData.getData("text/plain"));
        }}
      >
        {drawing.kind === "plain" ? (
          <div
            data-testid="device-frame"
            data-frame="plain"
            className={cn(
              "absolute rounded-4xl border bg-muted transition-colors duration-150",
              frameFocused ? "border-primary-readable/60" : "border-border",
            )}
            style={{
              left: drawing.screenRect.x - FRAME_INSET,
              top: drawing.screenRect.y - FRAME_INSET,
              padding: BEZEL,
            }}
          >
            <div
              className="relative overflow-hidden rounded-3xl bg-background select-none"
              style={{ width: drawing.screenBox.width, height: drawing.screenBox.height }}
            >
              <div
                ref={mountMainCanvas}
                className="absolute top-0 left-0"
                style={
                  drawing.rotation === 90 || drawing.rotation === -90
                    ? {
                        width: drawing.screenBox.height,
                        height: drawing.screenBox.width,
                        left: (drawing.screenBox.width - drawing.screenBox.height) / 2,
                        top: (drawing.screenBox.height - drawing.screenBox.width) / 2,
                        transform: `rotate(${drawing.rotation}deg)`,
                      }
                    : {
                        width: drawing.screenBox.width,
                        height: drawing.screenBox.height,
                        ...(drawing.rotation
                          ? { transform: `rotate(${drawing.rotation}deg)` }
                          : {}),
                      }
                }
              />
            </div>
          </div>
        ) : (
          <div
            data-testid="device-frame"
            data-frame={drawing.kind === "duo" ? "duo" : (props.model ?? "generic")}
            className="absolute"
            style={rectStyle(drawing.fit.box)}
          >
            {(() => {
              const size =
                drawing.kind === "duo"
                  ? { width: drawing.layout.width, height: drawing.layout.height }
                  : drawing.box;
              const turn = drawing.kind === "duo" ? drawing.layout.turn : drawing.turns.turn;
              const { scale, box } = drawing.fit;
              return (
                <div
                  className="absolute"
                  style={{
                    left: (box.width - size.width * scale) / 2,
                    top: (box.height - size.height * scale) / 2,
                    width: size.width * scale,
                    height: size.height * scale,
                    ...(turn ? { transform: `rotate(${turn}deg)` } : {}),
                  }}
                >
                  {drawing.kind === "duo" ? (
                    drawing.layout.panels.map((panel) => (
                      <DeviceBodyView
                        key={panel.id}
                        testId={panel.id === 1 ? "device-duo-cover" : "device-duo-inner"}
                        body={panel.id === 1 ? drawing.shape.cover : drawing.shape.inner}
                        box={panel.box}
                        scale={scale}
                        x={panel.x}
                        y={panel.y}
                        canvasTurn={panel.canvasTurn}
                        hinge={panel.id === 3}
                        inactive={panel.id !== drawing.layout.active}
                        focused={frameFocused}
                        mountCanvas={panel.id === 1 ? mountCoverCanvas : mountInnerCanvas}
                      />
                    ))
                  ) : (
                    <DeviceBodyView
                      body={drawing.body}
                      box={drawing.box}
                      scale={scale}
                      x={0}
                      y={0}
                      canvasTurn={drawing.turns.canvasTurn}
                      focused={frameFocused}
                      mountCanvas={mountMainCanvas}
                    />
                  )}
                </div>
              );
            })()}
          </div>
        )}
        <div
          ref={bindLayer}
          data-testid="device-touch-layer"
          className={cn("absolute z-10 touch-none select-none", touchCursor)}
          style={rectStyle(layerRect)}
          onPointerDown={begin}
          onPointerMove={move}
          onPointerLeave={() => {
            setAxFocus((current) => (current?.tapped && props.axInspect ? current : null));
            setAxHoverId(null);
          }}
          onPointerUp={end}
          onPointerCancel={end}
          onLostPointerCapture={end}
        >
          <span
            ref={touchIndicatorRef}
            aria-hidden
            data-testid="device-touch-indicator"
            className="pointer-events-none absolute z-20 size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border border-white/80 bg-white/25 opacity-0 outline-1 outline-black/45 transition-opacity duration-150"
          />
          {ax ? (
            <div
              aria-hidden
              data-testid="device-ax-overlay"
              className="pointer-events-none absolute"
              style={rectStyle({
                x: ax.x - layerOrigin.x,
                y: ax.y - layerOrigin.y,
                width: ax.width,
                height: ax.height,
              })}
            >
              {accessibility.elements.map((element) => (
                <div
                  key={element.id}
                  className={cn(
                    "absolute border",
                    label?.id === element.id || axHoverId === element.id
                      ? "border-info bg-info/20"
                      : "border-info/70 bg-info/8",
                  )}
                  style={{
                    left: `${element.x * 100}%`,
                    top: `${element.y * 100}%`,
                    width: `${element.width * 100}%`,
                    height: `${element.height * 100}%`,
                  }}
                />
              ))}
            </div>
          ) : null}
        </div>
        {ax && inspected ? (
          <AxInspectCard
            key={inspected.id}
            element={inspected}
            screen={ax}
            host={host}
            onAttach={props.onAttachElement}
            onAttachTree={props.onAttachTree}
            onDismiss={() => setAxFocus(null)}
          />
        ) : ax && label ? (
          <AxLabel element={label} screen={ax} host={host} />
        ) : null}
        {loading}
        {streaming && !state.input.connected ? (
          <p
            role="status"
            className="pointer-events-none absolute inset-x-0 bottom-1 z-10 truncate px-3 text-center text-xs text-muted-foreground"
          >
            {state.input.detail
              ? `Touch is reconnecting (${state.input.detail}).`
              : "Touch is reconnecting…"}
          </p>
        ) : axShown && accessibility.error ? (
          <p
            role="status"
            className="pointer-events-none absolute inset-x-0 bottom-1 z-10 truncate px-3 text-center text-xs text-muted-foreground"
          >
            Accessibility frames are unavailable: {accessibility.error}
          </p>
        ) : null}
      </div>
      {duo ? (
        <DeviceDuoControls
          screen={duo.screen}
          control={state.duo}
          enabled={state.input.connected}
          onCommand={(command) => client.controlDuo(command)}
        />
      ) : platform === "android" ? (
        <DeviceFoldControls fold={fold} enabled={streaming} />
      ) : null}
    </div>
  );
}

/** The element's label and role, beside its frame, kept inside the panel. */
function AxLabel(props: {
  readonly element: DeviceAxElement;
  readonly screen: Rect;
  readonly host: { readonly width: number; readonly height: number };
}) {
  const { element, screen } = props;
  const top = screen.y + element.y * screen.height;
  const bottom = top + element.height * screen.height;
  const left = screen.x + element.x * screen.width;
  const above = top > 28;
  const text = element.label || "No label";
  return (
    <div
      role="status"
      data-testid="device-ax-label"
      className="pointer-events-none absolute z-20 max-w-60 truncate rounded-md bg-popover px-2 py-1 text-xs text-popover-foreground elevate-popover"
      style={{
        left: Math.max(4, Math.min(left, props.host.width - 244)),
        ...(above ? { bottom: props.host.height - top + 4 } : { top: bottom + 4 }),
      }}
    >
      <span className={element.label ? undefined : "text-muted-foreground"}>{text}</span>
      {element.role ? (
        <span className="ml-1.5 font-mono text-[10.5px] text-muted-foreground">{element.role}</span>
      ) : null}
    </div>
  );
}

/** Room the inspect card takes, for placing it beside the element. */
const INSPECT_CARD_WIDTH = 256;
const INSPECT_CARD_HEIGHT = 132;

/**
 * The tapped element in inspect mode: what it is, a note, and attach. Sits
 * beside the element's frame, inside the screen's panel.
 */
function AxInspectCard(props: {
  readonly element: DeviceAxElement;
  readonly screen: Rect;
  readonly host: { readonly width: number; readonly height: number };
  readonly onAttach: ((element: DeviceAxElement, note: string) => boolean) | undefined;
  readonly onAttachTree: (() => void) | undefined;
  readonly onDismiss: () => void;
}) {
  const { element, screen, host } = props;
  const [note, setNote] = useState("");
  const [attached, setAttached] = useState(false);
  useEffect(() => {
    if (!attached) return;
    const timer = setTimeout(() => setAttached(false), DEVICE_ATTACH_CONFIRM_MS);
    return () => clearTimeout(timer);
  }, [attached]);

  const top = screen.y + element.y * screen.height;
  const bottom = top + element.height * screen.height;
  const left = screen.x + element.x * screen.width;
  const width = Math.max(160, Math.min(INSPECT_CARD_WIDTH, host.width - 8));
  const below = host.height - bottom >= INSPECT_CARD_HEIGHT + 8;
  const above = top >= INSPECT_CARD_HEIGHT + 8;
  const y = below
    ? bottom + 4
    : above
      ? top - INSPECT_CARD_HEIGHT - 4
      : Math.max(4, host.height - INSPECT_CARD_HEIGHT - 4);
  const x = Math.max(4, Math.min(left, host.width - width - 4));
  const size = element.bounds
    ? `${Math.round(element.bounds.width)}×${Math.round(element.bounds.height)}`
    : null;
  const detail = [element.role || null, size].filter(Boolean).join(" · ");

  const attach = () => {
    if (!props.onAttach) return;
    if (props.onAttach(element, note)) {
      setAttached(true);
      setNote("");
    }
  };

  return (
    <div
      role="dialog"
      aria-label="Inspected element"
      data-testid="device-ax-inspect"
      className="absolute z-30 flex flex-col gap-1.5 rounded-lg bg-popover p-2 text-xs text-popover-foreground elevate-popover"
      style={{ left: x, top: y, width }}
    >
      <div className="flex min-w-0 items-start gap-1">
        <div className="min-w-0 flex-1 select-none">
          <p
            className={cn(
              "truncate text-[13px] font-medium",
              element.label ? undefined : "text-muted-foreground",
            )}
          >
            {element.label || "No label"}
          </p>
          {detail ? (
            <p className="truncate font-mono text-[10.5px] text-muted-foreground">{detail}</p>
          ) : null}
          {element.resourceId ? (
            <p className="truncate font-mono text-[10.5px] text-muted-foreground">
              {element.resourceId}
            </p>
          ) : null}
        </div>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Close inspected element"
          className="-mt-0.5 -mr-0.5"
          onClick={props.onDismiss}
        >
          <XIcon />
        </Button>
      </div>
      {props.onAttach ? (
        <>
          <Input
            size="sm"
            aria-label="Note about this element"
            placeholder="Add a note (optional)"
            value={note}
            onChange={(event) => setNote(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !isInputMethodKey(event.nativeEvent)) {
                event.preventDefault();
                attach();
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                props.onDismiss();
              }
            }}
          />
          <div className="flex items-center justify-end gap-1">
            {props.onAttachTree ? (
              <Button size="xs" variant="ghost" onClick={props.onAttachTree}>
                Attach UI tree
              </Button>
            ) : null}
            <Button size="xs" onClick={attach}>
              {attached ? <CheckIcon /> : <PaperclipIcon />}
              {attached ? "Attached" : "Attach to chat"}
            </Button>
          </div>
        </>
      ) : null}
    </div>
  );
}
