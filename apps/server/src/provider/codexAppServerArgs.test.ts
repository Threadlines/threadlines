import { assert, it } from "@effect/vitest";

import { CODEX_BROWSER_TOOL_TIMEOUT_SEC, codexAppServerArgs } from "./codexAppServerArgs.ts";

it("approves the page tools without asking, and only them", () => {
  const args = codexAppServerArgs({
    browser: { url: "http://127.0.0.1:1/mcp", serverName: "threadlines_browser" },
    pages: { url: "http://127.0.0.1:1/mcp/pages", serverName: "threadlines_pages" },
  });
  assert.include(args, 'mcp_servers.threadlines_pages.default_tools_approval_mode="approve"');
  assert.notInclude(args, 'mcp_servers.threadlines_browser.default_tools_approval_mode="approve"');
  assert.include(
    args,
    `mcp_servers.threadlines_browser.tool_timeout_sec=${CODEX_BROWSER_TOOL_TIMEOUT_SEC}`,
  );
});
