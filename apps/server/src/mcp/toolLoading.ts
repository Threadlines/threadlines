/**
 * Which Threadlines tools hold their schemas in the prompt from the first turn,
 * and which stay on demand until the model looks them up.
 *
 * Every tool definition in the prompt is sent with every request of every
 * thread. All of them together were about 24,000 tokens, most of it for tools
 * a thread rarely calls (scheduling, themes, starting other threads).
 *
 * Providers differ in their defaults, so each tool declares its loading mode:
 * - Claude Code keeps tools on `alwaysLoad` servers up front unless the server
 *   marks a tool with `_meta: { "anthropic/alwaysLoad": false }` (`loadedOnDemand`).
 * - Antigravity CLI 1.5.26+ loads ACP client-configured MCP tools lazily by
 *   default unless the server marks a tool with `_meta: { "antigravity/alwaysLoad": true }`
 *   (`loadedUpFront`).
 *
 * Older Claude Code and other providers ignore unknown `_meta` keys.
 *
 * Keep a tool up front when a model that cannot see it does the wrong thing
 * instead of looking for it (the browser's entry tools, `show_page`,
 * `ask_user_to_run`, `room_ask`), or when a locked-down side answer needs it:
 * a side answer has no ToolSearch (`room_history`, `room_diff`, `app_guide`).
 * What is loaded up front is pinned by agentContextBudget.test.ts.
 *
 * @module toolLoading
 */
import * as Context from "effect/Context";
import { Tool } from "effect/ai";

/** The `_meta` key Claude Code reads to keep a tool in or out of the prompt. */
export const CLAUDE_ALWAYS_LOAD_META_KEY = "anthropic/alwaysLoad";

/** The `_meta` key Antigravity CLI 1.5.26+ reads to load a tool eagerly instead of lazily. */
export const ANTIGRAVITY_ALWAYS_LOAD_META_KEY = "antigravity/alwaysLoad";

/**
 * Marks a tool loaded when the model looks it up, not up front.
 *
 * Pass `{ antigravityUpFront: true }` to keep Claude Code (and other
 * `anthropic/alwaysLoad` readers) on demand while loading the tool eagerly on
 * Antigravity 1.5.26+ (`antigravity/alwaysLoad: true`). Use this when
 * Antigravity's untyped lazy `call_mcp_tool` wrapper trips upstream mid-stream
 * 400 errors on nested or array arguments (`antigravity-cli` #2310).
 */
export const loadedOnDemand = <T extends Tool.Any>(
  tool: T,
  options?: { readonly antigravityUpFront?: boolean | undefined },
): T =>
  tool.annotate(Tool.Meta, {
    [CLAUDE_ALWAYS_LOAD_META_KEY]: false,
    ...(options?.antigravityUpFront === true ? { [ANTIGRAVITY_ALWAYS_LOAD_META_KEY]: true } : {}),
  }) as T;

/** Marks an up-front tool eager for providers whose MCP tools default to lazy (Antigravity 1.5.26+). */
export const loadedUpFront = <T extends Tool.Any>(tool: T): T =>
  tool.annotate(Tool.Meta, { [ANTIGRAVITY_ALWAYS_LOAD_META_KEY]: true }) as T;

/**
 * The `_meta` of a tool, for a server that registers it by hand. A toolkit
 * passes it on by itself.
 */
export const toolMeta = (tool: Tool.Any): Record<string, unknown> | undefined =>
  Context.getOrUndefined(tool.annotations, Tool.Meta);

/** Whether this tool is held in the prompt from the first turn. */
export const isLoadedUpFront = (tool: Tool.Any): boolean =>
  toolMeta(tool)?.[CLAUDE_ALWAYS_LOAD_META_KEY] !== false;

/** Whether Antigravity 1.5.26+ loads this tool eagerly instead of behind `call_mcp_tool`. */
export const isAntigravityLoadedUpFront = (tool: Tool.Any): boolean =>
  toolMeta(tool)?.[ANTIGRAVITY_ALWAYS_LOAD_META_KEY] === true;

/**
 * What a Claude session is told about the tools it has to look up: a line for
 * each group with what it is for, since a deferred tool shows the model only
 * its name. Scheduling, settings and themes are named in their own sections
 * (scheduleTools.ts, guideTools.ts, pageTools.ts), so they are not repeated.
 * Empty when the session has none of these tools.
 */
export function buildOnDemandToolInstructions(input: {
  /** `mcp__<server>__` for the browser tools, when the session has them. */
  readonly browserPrefix?: string | undefined;
  /** `mcp__<server>__` for the computer/Chrome tools, when the session has them. */
  readonly computerPrefix?: string | undefined;
  /** Which computer-control families are active for this session (defaults to both when omitted). */
  readonly computerCapabilities?:
    | { readonly browser: boolean; readonly nativeApps: boolean }
    | undefined;
  /** `mcp__<server>__` for the room endpoint's tools, when it is attached. */
  readonly roomPrefix?: string | undefined;
  /** The room endpoint's tools this session may call. */
  readonly roomTools?: ReadonlyArray<string> | undefined;
  /** The tool that finds a VS Code theme, by its full name, when the session has the page tools. */
  readonly vsCodeThemeTool?: string | undefined;
}): string {
  const room = new Set(input.roomPrefix !== undefined ? (input.roomTools ?? []) : []);
  const named = (tools: ReadonlyArray<string>) =>
    tools
      .filter((tool) => room.has(tool))
      .map((tool) => `\`${input.roomPrefix}${tool}\``)
      .join(", ");
  const threads = named([
    "thread_start",
    "thread_send",
    "thread_peer_send",
    "thread_peer_inbox",
    "thread_list",
    "thread_stop",
    "thread_wrap",
    "thread_move",
    "thread_agents",
  ]);
  const chats = named(["thread_search", "thread_read"]);
  const agents = named(["room_invite", "room_review", "room_hand_off", "room_available_agents"]);
  const actions = named(["thread_request_action", "thread_archived"]);
  const alert = named(["alert_assistants"]);
  const choice = named(["ask_choice"]);
  const watch = named(["pr_watch"]);
  const computerBrowser = input.computerCapabilities?.browser ?? true;
  const computerNative = input.computerCapabilities?.nativeApps ?? true;
  const computerHint =
    input.computerPrefix === undefined || (!computerBrowser && !computerNative)
      ? []
      : computerBrowser && computerNative
        ? [
            `- The rest of real Chrome and native app control (\`${input.computerPrefix}*\`): opening a new real Chrome tab, clicking, typing, key presses, scrolling, dragging, selecting, screenshots, same-origin navigation, app window actions, and releasing a Chrome tab.`,
          ]
        : computerBrowser
          ? [
              `- The rest of real Chrome control (\`${input.computerPrefix}*\`): opening a new real Chrome tab, clicking, typing, key presses, scrolling, selecting, screenshots, same-origin navigation, and releasing a Chrome tab.`,
            ]
          : [
              `- The rest of native app control (\`${input.computerPrefix}*\`): clicking, typing, key presses, scrolling, dragging, screenshots, and app window actions.`,
            ];
  const lines = [
    ...(watch ? [`- Resume on GitHub PR checks or merge results without polling (${watch}).`] : []),
    ...(choice
      ? [`- Ask a choice or typed-answer question while you keep working (${choice}).`]
      : []),
    ...(input.browserPrefix !== undefined
      ? [
          `- The rest of the browser panel (\`${input.browserPrefix}*\`): tabs, scrolling, key presses, hover, drag, waiting for the page, viewport size, light and dark, page status and running JavaScript.`,
        ]
      : []),
    ...computerHint,
    ...(threads.length > 0
      ? [
          `- Work with other threads: start and manage child threads, request a message to an independent thread, or read quiet messages addressed to you (${threads}).`,
        ]
      : []),
    ...(chats.length > 0
      ? [`- Find and read the user's other chats, in any project or linked computer (${chats}).`]
      : []),
    ...(actions.length > 0
      ? [`- Only when asked, request archive, restore or deletion (${actions}).`]
      : []),
    ...(agents.length > 0
      ? [
          `- Other agents in this thread: bring one in, get an independent review, or hand over the next turn (${agents}).`,
        ]
      : []),
    ...(input.vsCodeThemeTool !== undefined
      ? [`- A VS Code color theme by name, as a Threadlines theme (\`${input.vsCodeThemeTool}\`).`]
      : []),
    ...(alert.length > 0
      ? [
          `- Alerting the user's always-on assistants about this thread, only when asked (${alert}).`,
        ]
      : []),
  ];
  if (lines.length === 0) return "";
  return `<threadlines_tools>
Some Threadlines tools are not loaded until you look them up: they are listed by name only, and ToolSearch (\`select:<name>\`) loads one before its first call.
${lines.join("\n")}
</threadlines_tools>`;
}
