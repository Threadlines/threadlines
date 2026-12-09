/**
 * Press and drag on a header control that is also a button or link (the project
 * name, the thread title, header badges, the app wordmark) moves the desktop
 * window; a plain click still does what the control does. Interactive controls
 * can't sit in the window's native drag area, so the desktop app moves the
 * window itself while the page says a drag is on (`setWindowDragging` on the
 * desktop bridge).
 *
 * A primary non-touch press is captured, so moves keep coming outside the
 * control. Past DRAG_START_PX it becomes a drag: the desktop app starts
 * following the cursor, and the click that ends it is swallowed so the control
 * does not activate. Its release, a cancel, losing capture, or unmounting the
 * control stops the move. When `onCapturedClick` is given, the press prevents
 * compatibility mousedown so a menu that opens on mousedown waits for the
 * click instead; other controls keep normal mousedown focus behavior. The
 * keyboard, touch presses, and Ctrl+clicks (macOS context menus) are left
 * untouched.
 *
 * @module windowDragPress
 */

/** How far a press moves before it is a drag rather than a click, in CSS px. */
export const DRAG_START_PX = 4;

interface PressEvent {
  readonly pointerId: number;
  readonly clientX: number;
  readonly clientY: number;
}

interface PointerDownEvent extends PressEvent {
  readonly button: number;
  readonly isPrimary: boolean;
  readonly ctrlKey?: boolean;
  readonly pointerType?: string;
  readonly currentTarget: { setPointerCapture: (pointerId: number) => void };
  preventDefault: () => void;
}

interface ClickEvent {
  preventDefault: () => void;
  stopPropagation: () => void;
}

export interface WindowDragPressHandlers {
  readonly onPointerDown: (event: PointerDownEvent) => void;
  readonly onPointerMove: (event: PressEvent) => void;
  readonly onPointerUp: (event: PressEvent) => void;
  readonly onPointerCancel: (event: PressEvent) => void;
  readonly onLostPointerCapture: (event: PressEvent) => void;
  readonly onClickCapture: (event: ClickEvent) => void;
}

export interface WindowDragPressOptions {
  /** Runs when a press crosses DRAG_START_PX and starts moving the window. */
  readonly onDragStart?: (() => void) | undefined;
  /** Runs when an active drag stops (release, cancel, lost capture, or cancel()). */
  readonly onDragEnd?: (() => void) | undefined;
  /**
   * Runs on the click that ends a captured non-drag press. When provided,
   * pointerdown prevents default so Base UI MenuTriggers (which open on
   * mousedown) wait for the click instead; controls without it keep normal
   * mousedown focus behavior.
   */
  readonly onCapturedClick?: (() => void) | undefined;
}

export interface WindowDragPressController {
  readonly handlers: WindowDragPressHandlers;
  /** Updates callbacks without discarding an in-flight press or drag. */
  readonly setOptions: (options?: WindowDragPressOptions) => void;
  /** Stops any in-flight drag and forgets pending post-release click state. */
  readonly cancel: () => void;
}

/** The handlers and controller for one control; `setDragging` is the desktop bridge's. */
export function createWindowDragPress(
  setDragging: (dragging: boolean) => Promise<void>,
  initialOptions?: WindowDragPressOptions,
): WindowDragPressController {
  let options = initialOptions;
  let press: {
    pointerId: number;
    x: number;
    y: number;
    dragging: boolean;
    suppressedMouseDown: boolean;
  } | null = null;
  // Post-release state consumed by the synchronous click following pointerup,
  // or cleared on the next macrotask if the browser did not dispatch a click.
  let pendingClick: "swallow" | "captured" | null = null;
  let pendingClickTimer: ReturnType<typeof setTimeout> | null = null;

  const tell = (dragging: boolean) => {
    void setDragging(dragging).catch(() => undefined);
  };

  const clearPendingClick = () => {
    pendingClick = null;
    if (pendingClickTimer !== null) {
      clearTimeout(pendingClickTimer);
      pendingClickTimer = null;
    }
  };

  const armPendingClick = (kind: "swallow" | "captured") => {
    clearPendingClick();
    pendingClick = kind;
    pendingClickTimer = setTimeout(() => {
      pendingClickTimer = null;
      pendingClick = null;
    }, 0);
  };

  const end = (event: PressEvent, { released }: { readonly released: boolean }) => {
    if (press === null || press.pointerId !== event.pointerId) return;
    const { dragging: wasDragging, suppressedMouseDown } = press;
    press = null;
    if (wasDragging) {
      tell(false);
      options?.onDragEnd?.();
      // Only a release is followed by a click.
      if (released) armPendingClick("swallow");
      return;
    }
    if (released && suppressedMouseDown) {
      armPendingClick("captured");
    }
  };

  const cancel = () => {
    clearPendingClick();
    const wasDragging = press?.dragging === true;
    press = null;
    if (wasDragging) {
      tell(false);
      options?.onDragEnd?.();
    }
  };

  const setOptions = (nextOptions?: WindowDragPressOptions) => {
    options = nextOptions;
  };

  const handlers: WindowDragPressHandlers = {
    onPointerDown: (event) => {
      if (
        event.button !== 0 ||
        !event.isPrimary ||
        event.ctrlKey === true ||
        event.pointerType === "touch"
      ) {
        return;
      }
      clearPendingClick();
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        return;
      }
      const suppressedMouseDown = options?.onCapturedClick !== undefined;
      if (suppressedMouseDown) {
        event.preventDefault();
      }
      press = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        dragging: false,
        suppressedMouseDown,
      };
    },
    onPointerMove: (event) => {
      if (press === null || press.dragging || press.pointerId !== event.pointerId) return;
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) <= DRAG_START_PX) return;
      press.dragging = true;
      options?.onDragStart?.();
      tell(true);
    },
    onPointerUp: (event) => end(event, { released: true }),
    onPointerCancel: (event) => end(event, { released: false }),
    onLostPointerCapture: (event) => end(event, { released: false }),
    onClickCapture: (event) => {
      const pending = pendingClick;
      if (pending === null) return;
      clearPendingClick();
      if (pending === "swallow") {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      options?.onCapturedClick?.();
    },
  };

  return { handlers, setOptions, cancel };
}
