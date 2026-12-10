/**
 * The on-screen accessibility elements, for the Device tab's frame overlay
 * and full UI-tree capture: serve-sim's `/helper/<id>/ax` tree on iOS,
 * serve-emu's `/api/accessibility` node list on Android. Read-only.
 */
import type { DevicePlatform } from "@threadlines/contracts";
import {
  type DeviceAxBounds,
  type DeviceAxElement,
  type DeviceAxNode,
  type DeviceAxTreeSnapshot,
  deviceAxElementAt,
  filterDeviceAxSnapshot,
  flattenIosAxTree,
  formatDeviceAxTreeText,
  parseAndroidAxNodes,
  parseAndroidAxTree,
  parseIosAxTree,
} from "@threadlines/shared/deviceAccessibility";

import type { DeviceHubTransport } from "./hubTransport.ts";

export {
  deviceAxElementAt,
  filterDeviceAxSnapshot,
  flattenIosAxTree,
  formatDeviceAxTreeText,
  parseAndroidAxNodes,
  parseAndroidAxTree,
  parseIosAxTree,
  type DeviceAxBounds,
  type DeviceAxElement,
  type DeviceAxNode,
  type DeviceAxTreeSnapshot,
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const errorOf = (payload: unknown) =>
  isRecord(payload) && typeof payload.error === "string" ? payload.error : null;

async function fetchRawDeviceAxPayload(
  transport: DeviceHubTransport,
  target: { readonly platform: DevicePlatform; readonly deviceId: string },
  signal?: AbortSignal,
): Promise<ReadonlyArray<unknown>> {
  const device = encodeURIComponent(target.deviceId);
  const response = await transport.fetch(
    target.platform === "ios"
      ? `/vendor/serve-sim/helper/${device}/ax`
      : `/vendor/serve-emu/api/accessibility?device=${device}`,
    signal ? { signal } : {},
  );
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause;
  }
  if (!response.ok) throw new Error(errorOf(payload) ?? `Accessibility ${response.status}`);
  if (target.platform === "ios") {
    if (!Array.isArray(payload))
      throw new Error(errorOf(payload) ?? "Unexpected accessibility reply.");
    return payload;
  }
  if (!isRecord(payload) || !Array.isArray(payload.nodes)) {
    throw new Error(errorOf(payload) ?? "Unexpected accessibility reply.");
  }
  return payload.nodes;
}

/** Reads the elements on screen now for overlay hit-testing. Throws with the hub's reason when it has none to give. */
export async function readDeviceAxElements(
  transport: DeviceHubTransport,
  target: { readonly platform: DevicePlatform; readonly deviceId: string },
  signal?: AbortSignal,
): Promise<ReadonlyArray<DeviceAxElement>> {
  const raw = await fetchRawDeviceAxPayload(transport, target, signal);
  return target.platform === "ios" ? flattenIosAxTree(raw) : parseAndroidAxNodes(raw);
}

/** Reads the full accessibility tree snapshot (including containers, scrollables, resource IDs, and truncation metadata). */
export async function readDeviceAxTree(
  transport: DeviceHubTransport,
  target: { readonly platform: DevicePlatform; readonly deviceId: string },
  options?: { readonly limit?: number; readonly signal?: AbortSignal },
): Promise<DeviceAxTreeSnapshot> {
  const raw = await fetchRawDeviceAxPayload(transport, target, options?.signal);
  return target.platform === "ios"
    ? parseIosAxTree(raw, options)
    : parseAndroidAxTree(raw, options);
}
