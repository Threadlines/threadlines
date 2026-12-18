import {
  AGENT_PAGE_PREVIEW_TOOL_NAME,
  AGENT_PAGE_SHOW_TOOL_NAME,
} from "@threadlines/shared/agentPages";
import { THREADLINES_MCP_TOOL_INVENTORY } from "@threadlines/shared/threadlinesMcpTools";
import type { Tool } from "effect/ai";
import { describe, expect, it } from "vite-plus/test";

import { BrowserScreenshotToolkit, BrowserStandardToolkit } from "./browserTools.ts";
import { ASK_USER_TO_RUN_TOOL_NAME, AskUserToRunTool } from "./commandTools.ts";
import { COMPUTER_TOOLS } from "./computerTools.ts";
import {
  DEFERRED_DISPATCH_TOOL_NAMES,
  DeferredToolCallTool,
  DeferredToolHelpTool,
} from "./deferredToolDispatch.ts";
import { DEVICE_TOOLS } from "./deviceTools.ts";
import { RoomEndpointToolkit } from "./McpRoomServer.ts";
import { PreviewPageTool, ShowPageTool } from "./pageTools.ts";
import { ROOM_TOOL_NAMES, SCHEDULED_RUN_TOOL_NAME } from "./roomToolAccess.ts";
import {
  FindVsCodeThemeTool,
  PreviewThemeTool,
  ShowThemeTool,
  THEME_FIND_VSCODE_TOOL_NAME,
  THEME_PREVIEW_TOOL_NAME,
  THEME_SHOW_TOOL_NAME,
} from "./themeTools.ts";
import {
  ANTIGRAVITY_ALWAYS_LOAD_META_KEY,
  buildOnDemandToolInstructions,
  CLAUDE_ALWAYS_LOAD_META_KEY,
  isAntigravityLoadedUpFront,
  isLoadedUpFront,
  toolMeta,
} from "./toolLoading.ts";
import { buildComputerInstructions } from "../provider/computerInstructions.ts";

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

  it("annotates every up-front tool with antigravity/alwaysLoad and every on-demand tool with anthropic/alwaysLoad: false", () => {
    const allTools: ReadonlyArray<Tool.Any> = [
      ...Object.values(BrowserStandardToolkit.tools),
      ...Object.values(BrowserScreenshotToolkit.tools),
      ...Object.values(RoomEndpointToolkit.tools),
      ShowPageTool,
      PreviewPageTool,
      ShowThemeTool,
      PreviewThemeTool,
      FindVsCodeThemeTool,
      AskUserToRunTool,
      ...DEVICE_TOOLS,
      ...COMPUTER_TOOLS,
      DeferredToolHelpTool,
      DeferredToolCallTool,
    ];

    // On-demand tools kept eager on Antigravity 1.5.26+ so they bypass
    // `call_mcp_tool` (see toolLoading.ts).
    const antigravityEagerOnDemand = new Set<string>(["thread_start"]);

    for (const tool of allTools) {
      const meta = toolMeta(tool);
      if (isLoadedUpFront(tool)) {
        expect(
          meta?.[ANTIGRAVITY_ALWAYS_LOAD_META_KEY],
          `Up-front tool ${tool.name} must be wrapped in loadedUpFront() so Antigravity 1.5.26+ loads it eagerly`,
        ).toBe(true);
        expect(isAntigravityLoadedUpFront(tool)).toBe(true);
        expect(meta?.[CLAUDE_ALWAYS_LOAD_META_KEY]).not.toBe(false);
      } else {
        expect(
          meta?.[CLAUDE_ALWAYS_LOAD_META_KEY],
          `On-demand tool ${tool.name} must be wrapped in loadedOnDemand()`,
        ).toBe(false);
        if (antigravityEagerOnDemand.has(tool.name)) {
          expect(meta?.[ANTIGRAVITY_ALWAYS_LOAD_META_KEY]).toBe(true);
          expect(isAntigravityLoadedUpFront(tool)).toBe(true);
        } else {
          expect(meta?.[ANTIGRAVITY_ALWAYS_LOAD_META_KEY]).toBeUndefined();
          expect(isAntigravityLoadedUpFront(tool)).toBe(false);
        }
      }
    }
  });

  it("hints at thread actions only for runtimes with access", () => {
    const hint = (roomTools: string[]) =>
      buildOnDemandToolInstructions({
        roomPrefix: "mcp__threadlines_room__",
        roomTools,
      });
    expect(hint(["thread_list"])).not.toContain("thread_request_action");
    expect(hint(["thread_list"])).not.toContain("thread_archived");
    const interactive = hint(["thread_request_action", "thread_archived"]);
    expect(interactive).toContain("mcp__threadlines_room__thread_request_action");
    expect(interactive).toContain("mcp__threadlines_room__thread_archived");
  });

  it("advertises on-demand computer tools in ToolSearch hints and keeps static computer instructions compact", () => {
    const withComputer = buildOnDemandToolInstructions({
      browserPrefix: "mcp__threadlines_browser__",
      computerPrefix: "mcp__threadlines_computer__",
    });
    expect(withComputer).toContain("mcp__threadlines_computer__*");
    expect(withComputer).toContain("opening a new real Chrome tab");
    expect(withComputer).toContain("releasing a Chrome tab");

    const chromeOnlyHint = buildOnDemandToolInstructions({
      browserPrefix: "mcp__threadlines_browser__",
      computerPrefix: "mcp__threadlines_computer__",
      computerCapabilities: { browser: true, nativeApps: false },
    });
    expect(chromeOnlyHint).toContain("real Chrome control");
    expect(chromeOnlyHint).not.toContain("app window actions");

    const nativeOnlyHint = buildOnDemandToolInstructions({
      browserPrefix: "mcp__threadlines_browser__",
      computerPrefix: "mcp__threadlines_computer__",
      computerCapabilities: { browser: false, nativeApps: true },
    });
    expect(nativeOnlyHint).toContain("native app control");
    expect(nativeOnlyHint).not.toContain("Chrome");

    const withoutComputer = buildOnDemandToolInstructions({
      browserPrefix: "mcp__threadlines_browser__",
    });
    expect(withoutComputer).not.toContain("threadlines_computer");

    const staticComputer = buildComputerInstructions(
      "mcp__threadlines_computer__",
      "darwin",
      undefined,
      {
        browser: true,
        nativeApps: true,
      },
    );
    expect(staticComputer).toContain("mcp__threadlines_computer__chrome_connect");
    expect(staticComputer).toContain("mcp__threadlines_computer__chrome_open_tab");
    expect(staticComputer).toContain("mcp__threadlines_computer__computer_apps");
    expect(staticComputer).toContain("mcp__threadlines_computer__computer_snapshot");
    // Deferred action tools belong in entry-tool quickStart responses, not the static prompt.
    expect(staticComputer).not.toContain("chrome_click");
    expect(staticComputer).not.toContain("computer_drag");

    const macChromeOnly = buildComputerInstructions(
      "mcp__threadlines_computer__",
      "darwin",
      undefined,
      {
        browser: true,
        nativeApps: false,
      },
    );
    expect(macChromeOnly).toContain("mcp__threadlines_computer__chrome_connect");
    expect(macChromeOnly).not.toContain("computer_apps");

    const macNativeOnly = buildComputerInstructions(
      "mcp__threadlines_computer__",
      "darwin",
      undefined,
      {
        browser: false,
        nativeApps: true,
      },
    );
    expect(macNativeOnly).toContain("mcp__threadlines_computer__computer_apps");
    expect(macNativeOnly).not.toContain("chrome_connect");

    const linuxChromeOnly = buildComputerInstructions(
      "mcp__threadlines_computer__",
      "linux",
      undefined,
      {
        browser: true,
        nativeApps: true,
      },
    );
    expect(linuxChromeOnly).toContain("mcp__threadlines_computer__chrome_connect");
    expect(linuxChromeOnly).not.toContain("computer_apps");
    expect(linuxChromeOnly).not.toContain("native Mac apps");
  });
});
