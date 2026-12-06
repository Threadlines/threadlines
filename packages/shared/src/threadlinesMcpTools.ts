/**
 * Canonical inventory of Threadlines' own MCP servers and tools, plus shared
 * display names for common third-party MCP servers.
 *
 * The server tests verify this list matches every registered Threadlines MCP
 * tool, and the web tests verify every entry has plain-English wording so new
 * tools cannot ship with raw internal names.
 */

export const THREADLINES_MCP_TOOL_INVENTORY = {
  threadlines_browser: [
    "browser_snapshot",
    "browser_screenshot",
    "browser_status",
    "browser_tabs",
    "browser_open_tab",
    "browser_close_tab",
    "browser_select_tab",
    "browser_navigate",
    "browser_history",
    "browser_click",
    "browser_move",
    "browser_drag",
    "browser_type",
    "browser_select",
    "browser_upload",
    "browser_press",
    "browser_scroll",
    "browser_wait_for",
    "browser_evaluate",
    "browser_resize",
    "browser_set_appearance",
    "browser_dialog",
    "browser_console",
    "browser_network",
    "browser_servers",
  ],
  threadlines_room: [
    "room_agents",
    "room_ask",
    "room_review",
    "room_hand_off",
    "room_history",
    "room_diff",
    "room_available_agents",
    "room_invite",
    "thread_agents",
    "thread_start",
    "thread_list",
    "thread_read",
    "thread_send",
    "thread_stop",
    "thread_wrap",
    "thread_move",
    "schedule_list",
    "schedule_create",
    "schedule_update",
    "scheduled_run_finish",
    "app_guide",
    "settings_change",
    "secret_request",
    "alert_assistants",
    "project_note_read",
    "project_note_write",
    "tool_help",
    "tool_call",
  ],
  threadlines_pages: [
    "show_page",
    "preview_page",
    "preview_theme",
    "show_theme",
    "find_vscode_theme",
    "tool_help",
    "tool_call",
  ],
  threadlines_commands: ["ask_user_to_run"],
  threadlines_device: ["device_list", "device_open", "device_screenshot", "device_close"],
  threadlines: ["mark_long_running"],
} as const;

export type ThreadlinesMcpServerName = keyof typeof THREADLINES_MCP_TOOL_INVENTORY;

export const COMPACT_DISPATCH_MCP_SERVERS: ReadonlySet<string> = new Set([
  "threadlines_room",
  "threadlines_pages",
]);

export const COMPACT_DISPATCH_TOOL_HELP = "tool_help";
export const COMPACT_DISPATCH_TOOL_CALL = "tool_call";

/** Brand casing for individual words in third-party MCP server names. */
export const KNOWN_MCP_BRAND_WORDS: Readonly<Record<string, string>> = {
  aws: "AWS",
  cloudflare: "Cloudflare",
  context7: "Context7",
  datadog: "Datadog",
  figma: "Figma",
  firebase: "Firebase",
  gcp: "GCP",
  github: "GitHub",
  gitlab: "GitLab",
  gmail: "Gmail",
  google: "Google",
  graphql: "GraphQL",
  jira: "Jira",
  linear: "Linear",
  mcp: "MCP",
  mongodb: "MongoDB",
  mysql: "MySQL",
  nextjs: "Next.js",
  notion: "Notion",
  openai: "OpenAI",
  playwright: "Playwright",
  postgres: "Postgres",
  postgresql: "PostgreSQL",
  posthog: "PostHog",
  redis: "Redis",
  sentry: "Sentry",
  slack: "Slack",
  sqlite: "SQLite",
  stripe: "Stripe",
  supabase: "Supabase",
  vercel: "Vercel",
  vscode: "VS Code",
};
