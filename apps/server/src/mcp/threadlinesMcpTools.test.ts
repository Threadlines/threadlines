import {
  AGENT_PAGE_PREVIEW_TOOL_NAME,
  AGENT_PAGE_SHOW_TOOL_NAME,
} from "@threadlines/shared/agentPages";
import { THREADLINES_MCP_TOOL_INVENTORY } from "@threadlines/shared/threadlinesMcpTools";
import { describe, expect, it } from "vite-plus/test";

import { BrowserScreenshotToolkit, BrowserStandardToolkit } from "./browserTools.ts";
import { ASK_USER_TO_RUN_TOOL_NAME } from "./commandTools.ts";
import { DEFERRED_DISPATCH_TOOL_NAMES } from "./deferredToolDispatch.ts";
import { COMPUTER_TOOLS } from "./computerTools.ts";
import { DEVICE_TOOLS } from "./deviceTools.ts";
import { ROOM_TOOL_NAMES, SCHEDULED_RUN_TOOL_NAME } from "./roomToolAccess.ts";
import {
  THEME_FIND_VSCODE_TOOL_NAME,
  THEME_PREVIEW_TOOL_NAME,
  THEME_SHOW_TOOL_NAME,
} from "./themeTools.ts";

describe("THREADLINES_MCP_TOOL_INVENTORY", () => {
  it("matches every tool registered on Threadlines' own MCP servers", () => {
    expect([...THREADLINES_MCP_TOOL_INVENTORY.threadlines_browser].toSorted()).toEqual(
      [
        ...Object.keys(BrowserStandardToolkit.tools),
        ...Object.keys(BrowserScreenshotToolkit.tools),
      ].toSorted(),
    );

    expect([...THREADLINES_MCP_TOOL_INVENTORY.threadlines_room].toSorted()).toEqual(
      [...ROOM_TOOL_NAMES, SCHEDULED_RUN_TOOL_NAME, ...DEFERRED_DISPATCH_TOOL_NAMES].toSorted(),
    );

    expect([...THREADLINES_MCP_TOOL_INVENTORY.threadlines_pages].toSorted()).toEqual(
      [
        AGENT_PAGE_SHOW_TOOL_NAME,
        AGENT_PAGE_PREVIEW_TOOL_NAME,
        THEME_SHOW_TOOL_NAME,
        THEME_PREVIEW_TOOL_NAME,
        THEME_FIND_VSCODE_TOOL_NAME,
        ...DEFERRED_DISPATCH_TOOL_NAMES,
      ].toSorted(),
    );

    expect([...THREADLINES_MCP_TOOL_INVENTORY.threadlines_commands].toSorted()).toEqual([
      ASK_USER_TO_RUN_TOOL_NAME,
    ]);

    expect([...THREADLINES_MCP_TOOL_INVENTORY.threadlines_device].toSorted()).toEqual(
      DEVICE_TOOLS.map((tool) => tool.name).toSorted(),
    );

    expect([...THREADLINES_MCP_TOOL_INVENTORY.threadlines_computer].toSorted()).toEqual(
      COMPUTER_TOOLS.map((tool) => tool.name).toSorted(),
    );
  });
});
