import { scopeThreadRef } from "@threadlines/client-runtime";
import type {
  DeviceSummary,
  EnvironmentId,
  ScopedThreadRef,
  ThreadId,
} from "@threadlines/contracts";
import {
  activeAgentDeviceStatus,
  threadDeviceSessions,
} from "@threadlines/client-runtime/deviceState";
import {
  CameraIcon,
  CheckIcon,
  Columns2Icon,
  DownloadIcon,
  EllipsisIcon,
  GripVerticalIcon,
  ListTreeIcon,
  MousePointerClickIcon,
  PanelRightIcon,
  PaperclipIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  ScrollTextIcon,
  XIcon,
} from "lucide-react";
import {
  type PointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";

import { useIsMobile } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import {
  DEVICE_FLOAT_DEFAULT_WIDTH,
  DEVICE_FLOAT_HEADER_HEIGHT,
  DEVICE_FLOAT_MARGIN,
  type DeviceFloatEdge,
  type DeviceFloatRect,
  dragDeviceFloat,
  fitDeviceFloat,
  resizeDeviceFloat,
} from "./deviceFloatLayout";
import { deviceScreenAspect } from "./deviceFrameLayout";
import { useDevicesSupported, useDeviceState } from "./deviceState";
import { DeviceStreamView } from "./DeviceStreamView";
import {
  dockDeviceFloat,
  placeDeviceFloat,
  useDeviceFloat,
  useThreadDeviceViews,
} from "./deviceViewStore";
import { DeviceLogsPanel } from "./DeviceLogsPanel";
import { DeviceMarkupOverlay } from "./DeviceMarkupOverlay";
import { useDeviceEvidence } from "./useDeviceEvidence";
import { useDeviceStream } from "./useDeviceStream";

/** Below the chat header, clear of the window's right edge, when first floated. */
const DEFAULT_TOP_OFFSET = 52;

/**
 * The device floating over a thread's chat, when the phone layout is not in
 * use: the phone layout has no room for one, so there the device stays in
 * the Device tab.
 */
export function useFloatingDevice(threadKey: string | null) {
  const float = useDeviceFloat(threadKey);
  const phone = useIsMobile();
  return phone ? null : float;
}

const subscribeViewport = (listener: () => void) => {
  window.addEventListener("resize", listener);
  return () => window.removeEventListener("resize", listener);
};
const readViewportWidth = () => window.innerWidth;
const readViewportHeight = () => window.innerHeight;

/**
 * The floating device window (docs/design/devices.md, "Float the device over
 * the chat"). Render it inside the chat column; it measures the column for
 * its first spot and draws in a layer over the app, kept inside the window.
 * It streams and takes touch while the thread is on screen, whatever the
 * right panel shows. Drag it by its title strip, resize it from its sides
 * and bottom. "Open in right panel" docks it; close dismisses the float and
 * leaves the device running.
 */
export function DeviceFloatingWindow(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly threadKey: string;
  readonly onOpenInPanel: (deviceId: string) => void;
  readonly onComposerHandoff?: (() => void) | undefined;
}) {
  const { environmentId, threadId, threadKey } = props;
  const float = useFloatingDevice(threadKey);
  const supported = useDevicesSupported(environmentId);
  const state = useDeviceState(environmentId, supported && float !== null);
  const views = useThreadDeviceViews(threadKey);
  const threadRef = useMemo(
    () => scopeThreadRef(environmentId, threadId),
    [environmentId, threadId],
  );
  // The chat column this renders in, known once mounted; the float's first spot comes from it.
  const [column, setColumn] = useState<HTMLElement | null>(null);
  const measureColumn = useCallback((node: HTMLSpanElement | null) => {
    setColumn(node?.parentElement ?? null);
  }, []);

  const session =
    float && state
      ? threadDeviceSessions(state, threadId).find((entry) => entry.deviceId === float.deviceId)
      : undefined;
  const device =
    session && state ? state.devices.find((entry) => entry.id === session.deviceId) : undefined;
  // A device closed or gone (here, by an agent, or on another client) takes its float with it.
  const gone = float !== null && state !== null && (!supported || !session);
  useEffect(() => {
    if (gone) dockDeviceFloat(threadKey);
  }, [gone, threadKey]);

  const agentStatus = state ? activeAgentDeviceStatus(state, threadId) : null;
  const agentActivityLabel =
    agentStatus !== null &&
    agentStatus.phase === "running" &&
    device !== undefined &&
    agentStatus.deviceId === device.id
      ? agentStatus.label
      : null;

  return (
    <>
      <span ref={measureColumn} hidden />
      {float && device && column
        ? createPortal(
            <FloatingDevice
              key={`${threadKey}\u0000${device.id}`}
              environmentId={environmentId}
              threadKey={threadKey}
              threadRef={threadRef}
              onComposerHandoff={props.onComposerHandoff}
              device={device}
              name={views.names[device.id] ?? device.name}
              agentActivityLabel={agentActivityLabel}
              position={float.position}
              width={float.width}
              column={column}
              onOpenInPanel={() => props.onOpenInPanel(device.id)}
            />,
            document.body,
          )
        : null}
    </>
  );
}

type Gesture =
  | { readonly kind: "drag"; readonly pointerId: number; readonly x: number; readonly y: number }
  | {
      readonly kind: "resize";
      readonly edge: DeviceFloatEdge;
      readonly pointerId: number;
      readonly x: number;
      readonly y: number;
    };

const EDGES: ReadonlyArray<{ readonly edge: DeviceFloatEdge; readonly className: string }> = [
  { edge: "left", className: "top-7 bottom-3 -left-1 w-2 cursor-ew-resize" },
  { edge: "right", className: "top-7 bottom-3 -right-1 w-2 cursor-ew-resize" },
  { edge: "bottom", className: "inset-x-3 -bottom-1 h-2 cursor-ns-resize" },
  { edge: "bottomLeft", className: "-bottom-1 -left-1 size-4 cursor-nesw-resize" },
  { edge: "bottomRight", className: "-right-1 -bottom-1 size-4 cursor-nwse-resize" },
];

function FloatingDevice(props: {
  readonly environmentId: EnvironmentId;
  readonly threadKey: string;
  readonly threadRef: ScopedThreadRef;
  readonly onComposerHandoff: (() => void) | undefined;
  readonly device: DeviceSummary;
  readonly name: string;
  readonly agentActivityLabel: string | null;
  readonly position: { readonly x: number; readonly y: number } | null;
  readonly width: number | null;
  readonly column: HTMLElement;
  readonly onOpenInPanel: () => void;
}) {
  const { device, threadKey } = props;
  const { stream, state } = useDeviceStream({
    environmentId: props.environmentId,
    platform: device.platform,
    deviceId: device.id,
    active: true,
  });
  const evidence = useDeviceEvidence({
    environmentId: props.environmentId,
    device,
    transport: stream.transport,
    threadKey,
    threadRef: props.threadRef,
    foregroundApp: null,
    screenSize: state.screen ? { width: state.screen.width, height: state.screen.height } : null,
    onComposerHandoff: props.onComposerHandoff,
  });
  // Inspect turns the frames on with it: the float has no room for two toggles.
  const [inspect, setInspect] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const streaming = state.status === "streaming";
  const busy = evidence.busy !== null;
  const viewport = {
    width: useSyncExternalStore(subscribeViewport, readViewportWidth, readViewportWidth),
    height: useSyncExternalStore(subscribeViewport, readViewportHeight, readViewportHeight),
  };
  const aspect = deviceScreenAspect(device.platform, state.screen);
  // First placement: the top right of the chat column, under its header.
  const [initial] = useState(() => {
    const column = props.column.getBoundingClientRect();
    const width = props.width ?? DEVICE_FLOAT_DEFAULT_WIDTH;
    return {
      x: column.right - width - 2 * DEVICE_FLOAT_MARGIN,
      y: column.top + DEFAULT_TOP_OFFSET,
    };
  });
  // Held while a gesture runs, so the store only hears where it ends.
  const [live, setLive] = useState<DeviceFloatRect | null>(null);
  const liveRef = useRef<DeviceFloatRect | null>(null);
  const rect =
    live ??
    fitDeviceFloat({
      position: props.position ?? initial,
      width: props.width ?? DEVICE_FLOAT_DEFAULT_WIDTH,
      aspect,
      viewport,
    });
  const gesture = useRef<{ readonly start: DeviceFloatRect; readonly gesture: Gesture } | null>(
    null,
  );

  const begin = (event: PointerEvent<HTMLElement>, next: Gesture) => {
    if (event.button !== 0) return;
    // A press on a header control is the control's, never the start of a drag. Presses in
    // portaled popups (the menu) bubble here through React too; they are not on the handle.
    if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
    if (event.target instanceof Element && event.target.closest("[data-float-control]")) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    gesture.current = { start: rect, gesture: next };
  };
  const move = (event: PointerEvent<HTMLElement>) => {
    const held = gesture.current;
    if (!held || held.gesture.pointerId !== event.pointerId) return;
    const dx = event.clientX - held.gesture.x;
    const dy = event.clientY - held.gesture.y;
    const nextRect =
      held.gesture.kind === "drag"
        ? dragDeviceFloat(held.start, dx, dy, aspect, viewport)
        : resizeDeviceFloat(held.start, held.gesture.edge, dx, dy, aspect, viewport);
    liveRef.current = nextRect;
    setLive(nextRect);
  };
  const end = (event: PointerEvent<HTMLElement>) => {
    const held = gesture.current;
    if (!held || held.gesture.pointerId !== event.pointerId) return;
    gesture.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    const settled = liveRef.current;
    liveRef.current = null;
    if (settled) {
      placeDeviceFloat(threadKey, device.id, {
        position: { x: settled.x, y: settled.y },
        width: settled.width,
      });
    }
    setLive(null);
  };
  const gestureHandlers = {
    onPointerMove: move,
    onPointerUp: end,
    onPointerCancel: end,
    onLostPointerCapture: end,
  };

  return (
    <section
      aria-label={`${props.name}, floating`}
      data-testid="device-float"
      className={cn(
        // Under toasts (z-45), which land in the same corner it first floats to.
        "fixed z-40 flex flex-col rounded-xl bg-popover text-popover-foreground ring-1 ring-border elevate-overlay",
        live && "select-none",
      )}
      style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
    >
      <div
        data-testid="device-float-handle"
        className="flex shrink-0 cursor-grab touch-none items-center gap-1 pr-1 pl-1.5 active:cursor-grabbing"
        style={{ height: DEVICE_FLOAT_HEADER_HEIGHT }}
        onPointerDown={(event) =>
          begin(event, {
            kind: "drag",
            pointerId: event.pointerId,
            x: event.clientX,
            y: event.clientY,
          })
        }
        {...gestureHandlers}
      >
        <GripVerticalIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
        {props.agentActivityLabel !== null ? (
          <span
            role="status"
            aria-label={`Agent ${props.agentActivityLabel}`}
            data-testid="device-float-agent-indicator"
            className="size-1.5 shrink-0 rounded-full bg-primary-readable"
          />
        ) : null}
        <p className="min-w-0 flex-1 truncate text-xs font-medium select-none">{props.name}</p>
        <FloatButton
          label={
            evidence.busy === "screenshot"
              ? "Attaching screenshot…"
              : evidence.confirmed === "screenshot"
                ? "Screenshot attached"
                : "Attach screenshot to chat"
          }
          disabled={!streaming || busy}
          onClick={evidence.attachScreenshot}
        >
          {evidence.confirmed === "screenshot" ? (
            <CheckIcon className="text-primary-readable" />
          ) : (
            <CameraIcon />
          )}
        </FloatButton>
        <FloatButton
          label={evidence.markup ? "Close markup" : "Mark up screenshot"}
          pressed={evidence.markup !== null}
          disabled={!streaming || (busy && evidence.markup === null)}
          onClick={() => {
            if (evidence.markup) {
              evidence.closeMarkup();
            } else {
              setLogsOpen(false);
              evidence.openMarkup();
            }
          }}
        >
          <PencilIcon />
        </FloatButton>
        <FloatButton
          label={inspect ? "Stop inspecting" : "Inspect elements"}
          pressed={inspect}
          disabled={!streaming}
          onClick={() => setInspect((on) => !on)}
        >
          <MousePointerClickIcon />
        </FloatButton>
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label="More device actions"
                tooltip="More"
                // Not stopped here: the menu watches the whole press to tell a click from a drag-select.
                data-float-control=""
              />
            }
          >
            {evidence.confirmed === "menu" ? (
              <CheckIcon className="text-primary-readable" />
            ) : (
              <EllipsisIcon />
            )}
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem disabled={!streaming || busy} onClick={evidence.attachHierarchy}>
              <ListTreeIcon />
              Attach screen hierarchy
            </MenuItem>
            {evidence.logsSupported ? (
              <>
                <MenuItem
                  onClick={() => {
                    evidence.closeMarkup();
                    setLogsOpen(true);
                  }}
                >
                  <ScrollTextIcon />
                  View logs
                </MenuItem>
                <MenuItem disabled={busy} onClick={evidence.attachRecentLogs}>
                  <PaperclipIcon />
                  Attach recent logs
                </MenuItem>
              </>
            ) : null}
            <MenuSeparator />
            {evidence.pinned ? (
              <>
                <MenuItem disabled={!streaming || busy} onClick={evidence.compareFullScreen}>
                  <Columns2Icon />
                  Compare before/after
                </MenuItem>
                <MenuItem disabled={!streaming || busy} onClick={() => evidence.attachPair()}>
                  <PaperclipIcon />
                  Attach before/after pair
                </MenuItem>
                <MenuItem disabled={!streaming || busy} onClick={evidence.pinBefore}>
                  <PinIcon />
                  Replace before capture
                </MenuItem>
                <MenuItem onClick={evidence.clearBefore}>
                  <PinOffIcon />
                  Clear before capture
                </MenuItem>
              </>
            ) : (
              <MenuItem disabled={!streaming || busy} onClick={evidence.pinBefore}>
                <PinIcon />
                Pin before capture
              </MenuItem>
            )}
            <MenuSeparator />
            <MenuItem disabled={!streaming || busy} onClick={evidence.saveScreenshot}>
              <DownloadIcon />
              Save screenshot
            </MenuItem>
          </MenuPopup>
        </Menu>
        <FloatButton label="Open in right panel" onClick={props.onOpenInPanel}>
          <PanelRightIcon />
        </FloatButton>
        <FloatButton label="Close floating device" onClick={() => dockDeviceFloat(threadKey)}>
          <XIcon />
        </FloatButton>
      </div>
      {evidence.error ? (
        <p role="alert" className="line-clamp-2 px-2.5 pb-1 text-xs text-destructive-foreground">
          {evidence.error}
        </p>
      ) : null}
      <div className="relative flex min-h-0 flex-1 px-1.5 pb-1.5">
        <DeviceStreamView
          platform={device.platform}
          deviceName={props.name}
          deviceDescription={device.version}
          stream={stream}
          state={state}
          deviceId={device.id}
          model={device.model}
          physical={device.physical}
          axOverlay={inspect}
          axInspect={inspect}
          onAttachElement={evidence.attachElement}
          onAttachTree={evidence.attachHierarchy}
        />
        {evidence.markup ? (
          <DeviceMarkupOverlay
            frame={evidence.markup}
            deviceName={props.name}
            onCancel={evidence.closeMarkup}
            onAttach={evidence.attachMarkup}
            className="rounded-b-xl"
          />
        ) : logsOpen ? (
          <DeviceLogsPanel
            environmentId={props.environmentId}
            device={device}
            supported={evidence.logsSupported}
            attachText={evidence.attachText}
            onClose={() => setLogsOpen(false)}
            className="absolute inset-0 z-30 rounded-b-xl"
          />
        ) : null}
      </div>
      {EDGES.map(({ edge, className }) => (
        <div
          key={edge}
          role="presentation"
          data-device-float-edge={edge}
          className={cn("absolute touch-none", className)}
          onPointerDown={(event) =>
            begin(event, {
              kind: "resize",
              edge,
              pointerId: event.pointerId,
              x: event.clientX,
              y: event.clientY,
            })
          }
          {...gestureHandlers}
        />
      ))}
    </section>
  );
}

/** A header control: a press on it never starts a drag. */
function FloatButton(props: {
  readonly label: string;
  readonly disabled?: boolean;
  readonly pressed?: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Button
      size="icon-xs"
      variant="ghost"
      aria-label={props.label}
      tooltip={props.label}
      aria-pressed={props.pressed}
      data-pressed={props.pressed ? "" : undefined}
      disabled={props.disabled}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={props.onClick}
    >
      {props.children}
    </Button>
  );
}
