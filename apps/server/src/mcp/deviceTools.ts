/**
 * The device tools (docs/design/devices.md), served at `/mcp/device` by
 * McpDeviceServer: list, open, screenshot, close, plus on-demand inspection
 * and control tools (info, accessibility elements, logs, and device actions).
 * Driving the UI (taps, typing, swipes) happens through the `agent-device`
 * launcher `device_open` returns.
 */
import {
  DeviceToolActionInput,
  DeviceToolCloseInput,
  DeviceToolElementsInput,
  DeviceToolElementsResult,
  DeviceToolInfoResult,
  DeviceToolListResult,
  DeviceToolLogsInput,
  DeviceToolLogsResult,
  DeviceToolOpenInput,
  DeviceToolOpenResult,
  DeviceToolScreenshotResult,
  DeviceToolTargetInput,
} from "@threadlines/contracts";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { loadedOnDemand, loadedUpFront } from "./toolLoading.ts";

export const DEVICE_MCP_SERVER_NAME = "threadlines_device";

export const DEVICE_LIST_TOOL_NAME = "device_list";
export const DEVICE_OPEN_TOOL_NAME = "device_open";
export const DEVICE_SCREENSHOT_TOOL_NAME = "device_screenshot";
export const DEVICE_CLOSE_TOOL_NAME = "device_close";
export const DEVICE_INFO_TOOL_NAME = "device_info";
export const DEVICE_ELEMENTS_TOOL_NAME = "device_elements";
export const DEVICE_LOGS_TOOL_NAME = "device_logs";
export const DEVICE_ACTION_TOOL_NAME = "device_action";

/** The tools as Claude names them, for its allow list. */
export const CLAUDE_DEVICE_TOOL_IDS = [
  DEVICE_LIST_TOOL_NAME,
  DEVICE_OPEN_TOOL_NAME,
  DEVICE_SCREENSHOT_TOOL_NAME,
  DEVICE_CLOSE_TOOL_NAME,
  DEVICE_INFO_TOOL_NAME,
  DEVICE_ELEMENTS_TOOL_NAME,
  DEVICE_LOGS_TOOL_NAME,
  DEVICE_ACTION_TOOL_NAME,
].map((name) => `mcp__${DEVICE_MCP_SERVER_NAME}__${name}`);

// An empty struct serializes as `anyOf [object, array]`, which some providers
// reject and then drop every tool on the server with it.
export const DeviceToolListInput = Schema.Struct({
  refresh: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Re-query the device hub instead of using the cached listing.",
    }),
  ),
});

export const DeviceListTool = loadedUpFront(
  Tool.make(DEVICE_LIST_TOOL_NAME, {
    description:
      "List iOS Simulators and Android Emulators on this computer, what it can run, and what is open in this thread's Device tab. Call before `device_open` when you do not know a device id.",
    parameters: DeviceToolListInput,
    success: DeviceToolListResult,
  })
    .annotate(Tool.Title, "List devices")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false),
);

export const DeviceOpenTool = loadedUpFront(
  Tool.make(DEVICE_OPEN_TOOL_NAME, {
    description:
      "Open a simulator or emulator for this thread. Pass `deviceId` from `device_list`. Boots it headless if needed (prefer this over running `emulator` or Simulator.app) and shows it in the user's Device tab. Returns the `agent-device` command bound to that device. Drive the device with that command.",
    parameters: DeviceToolOpenInput,
    success: DeviceToolOpenResult,
  })
    .annotate(Tool.Title, "Open device")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, true),
);

export const DeviceScreenshotTool = loadedUpFront(
  Tool.make(DEVICE_SCREENSHOT_TOOL_NAME, {
    description:
      "Get a PNG of an open device's screen. For taps and text, use the `agent-device` command.",
    parameters: DeviceToolTargetInput,
    success: DeviceToolScreenshotResult,
  })
    .annotate(Tool.Title, "Screenshot device")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, true),
);

export const DeviceCloseTool = loadedUpFront(
  Tool.make(DEVICE_CLOSE_TOOL_NAME, {
    description:
      "Remove a device from this thread's Device tab. `shutdown=true` also turns it off.",
    parameters: DeviceToolCloseInput,
    success: Schema.Struct({}),
  })
    .annotate(Tool.Title, "Close device")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, true),
);

export const DeviceInfoTool = loadedOnDemand(
  Tool.make(DEVICE_INFO_TOOL_NAME, {
    description:
      "Read an open device's current foreground app and settings (appearance, text size, network, accessibility toggles) without starting an `agent-device` session.",
    parameters: DeviceToolTargetInput,
    success: DeviceToolInfoResult,
  })
    .annotate(Tool.Title, "Read device status")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, true),
);

export const DeviceElementsTool = loadedOnDemand(
  Tool.make(DEVICE_ELEMENTS_TOOL_NAME, {
    description:
      "Read an open device's live accessibility tree (roles, labels, resource IDs, flags, bounds) straight from the hub without starting an `agent-device` app session. To tap elements by `@eN` ref, use `agent-device snapshot -i`.",
    parameters: DeviceToolElementsInput,
    success: DeviceToolElementsResult,
  })
    .annotate(Tool.Title, "Inspect device UI tree")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, true),
);

export const DeviceLogsTool = loadedOnDemand(
  Tool.make(DEVICE_LOGS_TOOL_NAME, {
    description:
      "Read recent logs from an open device (Android logcat main+crash or iOS unified log). Filter by `level`, `appId`, `foregroundOnly`, `search`, `limit`, or `sinceSeconds` (iOS lookback).",
    parameters: DeviceToolLogsInput,
    success: DeviceToolLogsResult,
  })
    .annotate(Tool.Title, "Read device logs")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, true),
);

export const DeviceActionTool = loadedOnDemand(
  Tool.make(DEVICE_ACTION_TOOL_NAME, {
    description:
      "Change settings or run app/test actions on an open device (appearance, text size, toggles like networkEnabled/reduceMotion, orientation, GPS location, permissions, openUrl, launchApp, terminateApp, shake, sendPush).",
    parameters: DeviceToolActionInput,
    success: DeviceToolInfoResult,
  })
    .annotate(Tool.Title, "Control device")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, true),
);

export const DEVICE_TOOLS = [
  DeviceListTool,
  DeviceOpenTool,
  DeviceScreenshotTool,
  DeviceCloseTool,
  DeviceInfoTool,
  DeviceElementsTool,
  DeviceLogsTool,
  DeviceActionTool,
];
