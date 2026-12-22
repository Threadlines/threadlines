// @effect-diagnostics globalTimers:off - The attach confirmation clears on a plain timer.
/**
 * What the Device tab and the floating device window send to the chat: the
 * screen, a marked-up screen, the screen hierarchy, recent logs, an inspected
 * element, and a before/after pair. Both surfaces use this one hook so a
 * device floated over the chat keeps every tool the docked tab has.
 */
import type {
  DeviceForegroundApp,
  DeviceSummary,
  EnvironmentId,
  ScopedThreadRef,
} from "@threadlines/contracts";
import {
  captureDeviceScreenshot,
  type DeviceAxElement,
  type DeviceHubTransport,
  readDeviceAxElements,
  readDeviceAxTree,
} from "@threadlines/client-runtime/device";
import { useCallback, useEffect, useRef, useState } from "react";

import { blobToDataUrl } from "~/lib/pictureBytes";
import type { PinnedBeforeCapture, VisualDiffComparison } from "../browser/BrowserVisualDiff";
import { openExpandedImagePreview } from "../chat/ExpandedImagePreview";
import { toastManager } from "../ui/toast";
import {
  attachDeviceDrawingToComposer,
  attachDeviceElementToComposer,
  attachDeviceScreenshotToComposer,
  attachDeviceTextToComposer,
  attachDeviceVisualDiffPairToComposer,
  type DeviceComposerAttachResult,
  deviceContextUrl,
  downloadDeviceScreenshot,
  formatDeviceAxTreeForAttachment,
  formatDeviceLogsForAttachment,
} from "./deviceComposerHandoff";
import { deviceErrorText, readDeviceLogs, useDeviceLogsSupported } from "./deviceState";
import { deviceVisualDiffKey, useDeviceVisualDiffStore } from "./deviceVisualDiffStore";

/** How long a control shows its check after something reached the chat. */
export const DEVICE_ATTACH_CONFIRM_MS = 1_400;

/** A frozen frame to draw on, with the elements that were on screen when it was taken. */
export interface DeviceMarkupFrame {
  readonly dataUrl: string;
  readonly width: number;
  readonly height: number;
  readonly elements: ReadonlyArray<DeviceAxElement>;
}

export type DeviceEvidenceTask =
  | "screenshot"
  | "save"
  | "markup"
  | "hierarchy"
  | "logs"
  | "pin"
  | "compare"
  | "pair";

/** Which control nods after a success: the camera, or the menu the action came from. */
export type DeviceEvidenceConfirm = "screenshot" | "menu";

const reachedChat = (result: DeviceComposerAttachResult) => result.status !== "declined";

async function frameOf(blob: Blob): Promise<{ dataUrl: string; width: number; height: number }> {
  const [dataUrl, size] = await Promise.all([
    blobToDataUrl(blob),
    createImageBitmap(blob)
      .then((bitmap) => {
        const next = { width: bitmap.width, height: bitmap.height };
        bitmap.close();
        return next;
      })
      .catch(() => ({ width: 0, height: 0 })),
  ]);
  return { dataUrl, ...size };
}

export function useDeviceEvidence(input: {
  readonly environmentId: EnvironmentId;
  readonly device: DeviceSummary;
  readonly transport: DeviceHubTransport;
  readonly threadKey: string;
  readonly threadRef: ScopedThreadRef;
  readonly foregroundApp: DeviceForegroundApp | null;
  /** The device's screen size in its own pixels, for element sizes without raw bounds. */
  readonly screenSize: { readonly width: number; readonly height: number } | null;
  readonly onComposerHandoff?: (() => void) | undefined;
}) {
  const { environmentId, device, transport, threadKey, threadRef, foregroundApp, screenSize } =
    input;
  const onComposerHandoff = input.onComposerHandoff;
  const logsSupported = useDeviceLogsSupported(environmentId);
  const [busy, setBusy] = useState<DeviceEvidenceTask | null>(null);
  const busyRef = useRef(false);
  const [confirmed, setConfirmed] = useState<DeviceEvidenceConfirm | null>(null);
  const confirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [markup, setMarkup] = useState<DeviceMarkupFrame | null>(null);
  const [comparison, setComparison] = useState<VisualDiffComparison | null>(null);
  const pinKey = deviceVisualDiffKey(threadKey, device.id);
  const pinned = useDeviceVisualDiffStore((state) => state.pinnedByKey[pinKey] ?? null);

  useEffect(
    () => () => {
      if (confirmTimer.current !== null) clearTimeout(confirmTimer.current);
    },
    [],
  );

  const confirm = useCallback((which: DeviceEvidenceConfirm) => {
    if (confirmTimer.current !== null) clearTimeout(confirmTimer.current);
    setConfirmed(which);
    confirmTimer.current = setTimeout(() => {
      confirmTimer.current = null;
      setConfirmed(null);
    }, DEVICE_ATTACH_CONFIRM_MS);
  }, []);

  /** One capture or read at a time; each always finishes, even if the view hides meanwhile. */
  const run = useCallback((task: DeviceEvidenceTask, work: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(task);
    setError(null);
    work()
      .catch((cause: unknown) => setError(deviceErrorText(cause)))
      .finally(() => {
        busyRef.current = false;
        setBusy(null);
      });
  }, []);

  const target = { platform: device.platform, deviceId: device.id } as const;
  const capture = () => captureDeviceScreenshot(transport, target);
  const capturePinnable = async (): Promise<PinnedBeforeCapture> => {
    const frame = await frameOf(await capture());
    return {
      dataUrl: frame.dataUrl,
      width: frame.width,
      height: frame.height,
      url: deviceContextUrl(device, foregroundApp),
      capturedAt: new Date().toISOString(),
    };
  };
  const handoff = { threadKey, threadRef, onComposerHandoff };

  const attachScreenshot = () =>
    run("screenshot", async () => {
      const blob = await capture();
      const result = await attachDeviceScreenshotToComposer({ ...handoff, blob, device });
      // Only a screenshot the draft keeps through a reload gets the nod.
      if (result.status === "attached") confirm("screenshot");
    });

  const saveScreenshot = () =>
    run("save", async () => {
      downloadDeviceScreenshot(await capture(), device.name);
    });

  const attachText = async (
    file: { readonly name: string; readonly text: string },
    label: string,
  ): Promise<DeviceComposerAttachResult> =>
    attachDeviceTextToComposer({ ...handoff, name: file.name, text: file.text, label });

  const attachHierarchy = () =>
    run("hierarchy", async () => {
      const snapshot = await readDeviceAxTree(transport, target);
      const result = await attachText(
        formatDeviceAxTreeForAttachment(snapshot, device, foregroundApp),
        "the screen hierarchy",
      );
      if (result.status === "attached") confirm("menu");
    });

  /** The current app's recent logs; only when no app is in front, falls back to device-wide warnings. */
  const attachRecentLogs = () =>
    run("logs", async () => {
      let result = await readDeviceLogs(environmentId, {
        deviceId: device.id,
        foregroundOnly: true,
      });
      if (result.foregroundApp === null && result.entries.length === 0) {
        result = await readDeviceLogs(environmentId, { deviceId: device.id, level: "warn" });
      }
      if (result.entries.length === 0) {
        const scope = result.foregroundApp
          ? (result.foregroundApp.name ?? result.foregroundApp.id)
          : device.name;
        toastManager.add({
          type: "info",
          title: `No recent logs for ${scope}`,
          description: "Open Logs to broaden filters or inspect all device logs.",
        });
        return;
      }
      const attached = await attachText(
        formatDeviceLogsForAttachment(result, device),
        "the device logs",
      );
      if (attached.status === "attached") confirm("menu");
    });

  const openMarkup = () =>
    run("markup", async () => {
      // The elements are read beside the shot so circling one can name it; a failed read names none.
      const [blob, elements] = await Promise.all([
        capture(),
        readDeviceAxElements(transport, target).catch(() => [] as ReadonlyArray<DeviceAxElement>),
      ]);
      const frame = await frameOf(blob);
      setMarkup({ ...frame, elements });
    });

  /** Keeps the markup open when the chat declined it, so the strokes and note survive. */
  const attachMarkup = async (drawing: {
    readonly dataUrl: string;
    readonly note: string;
    readonly circled: ReadonlyArray<DeviceAxElement>;
  }): Promise<DeviceComposerAttachResult> => {
    const result = await attachDeviceDrawingToComposer({
      ...handoff,
      device,
      imageDataUrl: drawing.dataUrl,
      foregroundApp,
      note: drawing.note,
      circledElements: drawing.circled,
      screenSize: markup ? { width: markup.width, height: markup.height } : screenSize,
    });
    if (reachedChat(result)) setMarkup(null);
    return result;
  };

  const attachElement = (element: DeviceAxElement, note: string): boolean => {
    attachDeviceElementToComposer({
      threadRef,
      device,
      element,
      foregroundApp,
      screenSize,
      note,
      onComposerHandoff,
    });
    return true;
  };

  const pinBefore = () =>
    run("pin", async () => {
      useDeviceVisualDiffStore.getState().pinBefore(pinKey, await capturePinnable());
      setComparison(null);
    });

  const clearBefore = () => {
    useDeviceVisualDiffStore.getState().clearBefore(pinKey);
    setComparison(null);
  };

  /** Takes the After now and shows the comparison in place. */
  const compare = () =>
    run("compare", async () => {
      const before = useDeviceVisualDiffStore.getState().pinnedByKey[pinKey];
      if (!before) return;
      setComparison({ before, after: await capturePinnable() });
    });

  /** The small floating window opens the comparison full screen instead of squeezing it in. */
  const compareFullScreen = () =>
    run("compare", async () => {
      const before = useDeviceVisualDiffStore.getState().pinnedByKey[pinKey];
      if (!before) return;
      const after = await capturePinnable();
      // Keep the reviewed After capture so "Attach before/after pair" sends this exact pair.
      setComparison({ before, after });
      const opened = openExpandedImagePreview({
        images: [
          {
            name: "Before and after",
            detail: device.name,
            src: after.dataUrl,
            before: { load: async () => before.dataUrl },
            startOn: "after",
          },
        ],
        index: 0,
      });
      if (!opened) {
        toastManager.add({ type: "error", title: "Couldn't open the comparison here" });
      }
    });

  /** Attaches the pinned Before with the shown After, or a fresh After when none is shown. */
  const attachPair = (confirmOn: DeviceEvidenceConfirm = "menu") =>
    run("pair", async () => {
      const before = useDeviceVisualDiffStore.getState().pinnedByKey[pinKey];
      if (!before) return;
      const after = comparison?.after ?? (await capturePinnable());
      const result = await attachDeviceVisualDiffPairToComposer({
        ...handoff,
        device,
        beforeDataUrl: before.dataUrl,
        afterDataUrl: after.dataUrl,
      });
      if (reachedChat(result)) setComparison(null);
      if (result.status === "attached") confirm(confirmOn);
    });

  return {
    busy,
    confirmed,
    error,
    clearError: () => setError(null),
    logsSupported,
    attachScreenshot,
    saveScreenshot,
    attachText,
    attachHierarchy,
    attachRecentLogs,
    markup,
    openMarkup,
    closeMarkup: () => setMarkup(null),
    attachMarkup,
    attachElement,
    pinned,
    pinBefore,
    clearBefore,
    comparison,
    compare,
    compareFullScreen,
    closeComparison: () => setComparison(null),
    attachPair,
    confirm,
  };
}

export type DeviceEvidence = ReturnType<typeof useDeviceEvidence>;
