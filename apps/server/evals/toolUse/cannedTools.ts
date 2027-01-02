/**
 * Canned answers for the tools Threadlines gives agents, so an eval sees how a
 * model uses them without anything real happening: no thread starts, no
 * setting changes. Each call is logged for the graders. Answers are typed by
 * the real tools, so they stay valid when a tool's result changes.
 */
import {
  AGENT_PAGE_AUTHORING_GUIDE,
  AGENT_PAGE_FALLBACK_THEMES,
  agentPageTheme,
  settleViewportHeights,
} from "@threadlines/shared/agentPages";
import { buildAgentPageDocument } from "@threadlines/shared/agentPageDocument";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { Toolkit } from "effect/ai";

import type { RuntimeMode } from "@threadlines/contracts";

import { ComputerControlService } from "../../src/computerUse/ComputerControlService.ts";
import { RoomEndpointToolkit } from "../../src/mcp/McpRoomServer.ts";
import { launchAccess, lowerAccessNote, startedDetail } from "../../src/mcp/threadToolHandlers.ts";
import { BrowserScreenshotToolkit, BrowserStandardToolkit } from "../../src/mcp/browserTools.ts";
import {
  AgentPages,
  type PreviewPageInput,
  type ShowPageInput,
} from "../../src/pages/AgentPages.ts";
import {
  ensurePageAssetsDir,
  inlinePageImages,
  pageAssetsDir,
  readPageAssetFile,
} from "../../src/pages/PageStore.ts";

export interface ToolCall {
  readonly tool: string;
  readonly input: Record<string, unknown>;
  readonly outcome?: string;
  /** Why the tool refused, as the agent was told. */
  readonly detail?: string;
  /** Resolved HTML published by `show_page`, including `path` and `previewId` calls. */
  readonly resolvedHtml?: string;
  /** With a renderer: the page `show_page` published as the user sees it, a base64 PNG. */
  readonly rendered?: string;
}

/** Draws a page document at a width; absent, previews answer with an empty image. */
export type RenderPage = (input: {
  readonly document: string;
  readonly width: number;
}) => Promise<{ readonly png: string; readonly contentHeight: number }>;

type RoomHandlers = Parameters<typeof RoomEndpointToolkit.toLayer>[0];
type HandlerOf<K extends keyof typeof RoomEndpointToolkit.tools> = Extract<
  RoomHandlers,
  Record<string, unknown>
>[K];
type ResultOf<K extends keyof typeof RoomEndpointToolkit.tools> = Effect.Success<
  ReturnType<HandlerOf<K>>
>;

/** A case's own answers, by tool; any tool left out answers with the default below. */
export type CannedAnswers = {
  readonly [K in keyof typeof RoomEndpointToolkit.tools]?: (
    input: Parameters<HandlerOf<K>>[0],
  ) => ResultOf<K> | Effect.Effect<ResultOf<K>>;
};

/** The other agent in the room, when a case sets one up. */
export const ROOM_PEER = { key: "peer", name: "GPT-6.1-Sol" } as const;

const AGENTS = [
  {
    instanceId: "claudeAgent",
    name: "Claude",
    billing: "Claude subscription",
    models: [
      { model: "claude-opus-5-5", name: "Claude Opus 5.5", reasoning: ["low", "medium", "high"] },
      { model: "claude-sonnet-5", name: "Claude Sonnet 5", reasoning: ["low", "medium", "high"] },
    ],
  },
  {
    instanceId: "codex",
    name: "Codex",
    billing: "ChatGPT plan",
    models: [
      { model: "gpt-6.1-sol", name: "GPT-6.1 Sol", reasoning: ["low", "medium", "high", "xhigh"] },
    ],
  },
];

/** Builds the room endpoint's handlers for one case, logging into `calls`. */
export function makeCannedRoomHandlers(
  calls: Array<ToolCall>,
  answers: CannedAnswers | (() => CannedAnswers) = {},
  caller: { readonly runtimeMode: RuntimeMode },
) {
  let resolved: CannedAnswers | undefined;
  const caseAnswers = () => (resolved ??= typeof answers === "function" ? answers() : answers);
  let started = 0;
  const startedThreads: Array<{ threadId: string; title: string }> = [];
  const answer = <K extends keyof typeof RoomEndpointToolkit.tools>(
    tool: K,
    fallback: (input: Parameters<HandlerOf<K>>[0]) => ResultOf<K>,
  ) =>
    ((input: Parameters<HandlerOf<K>>[0]) =>
      Effect.suspend(() => {
        const at = calls.push({ tool, input: input as Record<string, unknown> }) - 1;
        const own = caseAnswers()[tool] as
          | ((asked: typeof input) => ResultOf<K> | Effect.Effect<ResultOf<K>>)
          | undefined;
        const answered = own?.(input);
        // Undefined: the case leaves this call to the default.
        if (answered === undefined) return Effect.succeed(fallback(input));
        return (Effect.isEffect(answered) ? answered : Effect.succeed(answered)).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              const { outcome, detail } = result as { outcome?: string; detail?: string };
              calls[at] = {
                ...calls[at]!,
                ...(outcome === undefined ? {} : { outcome }),
                ...(detail === undefined ? {} : { detail }),
              };
            }),
          ),
        );
      })) as unknown as HandlerOf<K>;

  return RoomEndpointToolkit.toLayer({
    setup_status: answer("setup_status", () => ({ status: "none" })),
    pr_watch: answer("pr_watch", () => ({
      outcome: "watching",
      detail: "Threadlines will send the pull request result when you are free.",
    })),
    room_agents: answer("room_agents", () => ({
      outcome: "ok",
      agents: [
        {
          key: "primary",
          participantId: null,
          name: "You",
          model: "your model",
          status: "working",
          canAnswer: true,
          canReview: true,
          roomTools: "attached",
          you: true,
        },
        {
          key: ROOM_PEER.key,
          participantId: ROOM_PEER.key,
          name: ROOM_PEER.name,
          model: "gpt-6.1-sol",
          status: "idle",
          canAnswer: true,
          canReview: true,
          roomTools: "next_turn",
          you: false,
        },
      ],
    })),
    room_ask: answer("room_ask", () => ({
      outcome: "answered",
      agent: ROOM_PEER,
      answer: "Looks fine to me.",
    })),
    room_review: answer("room_review", () => ({
      outcome: "answered",
      agent: ROOM_PEER,
      answer: "No problems found.",
    })),
    room_hand_off: answer("room_hand_off", () => ({ outcome: "queued", agent: ROOM_PEER })),
    room_history: answer("room_history", () => ({ outcome: "ok", messages: [], before: null })),
    room_diff: answer("room_diff", () => ({ outcome: "ok", output: "" })),
    room_available_agents: answer("room_available_agents", () => ({
      outcome: "ok",
      providers: [],
    })),
    room_invite: answer("room_invite", () => ({ outcome: "asked_user" })),
    thread_agents: answer("thread_agents", () => ({
      outcome: "ok",
      approval: "auto",
      agents: AGENTS,
      unavailable: [],
    })),
    // As production answers: its own wording, and each thread's real access.
    thread_start: answer("thread_start", (input) => {
      const launches = input.threads.map((thread) => ({
        runtimeMode: launchAccess({ access: thread.access }, caller),
      }));
      return {
        outcome: "started",
        detail: `${startedDetail({
          outcome: "started",
          count: input.threads.length,
          reportBack: input.reportBack ?? true,
          sharedFolder: false,
        })}${lowerAccessNote(
          input.threads.map((thread) => ({ title: thread.title, access: thread.access })),
          launches,
        )}`,
        threads: input.threads.map((thread, index) => {
          started += 1;
          const threadId = `thread-eval-${started}`;
          startedThreads.push({ threadId, title: thread.title });
          return {
            threadId,
            title: thread.title,
            model: thread.agent?.model ?? "your model",
            workspace: "worktree" as const,
            access: launches[index]!.runtimeMode,
          };
        }),
      };
    }),
    thread_list: answer("thread_list", () => ({
      outcome: "ok",
      threads: startedThreads.map((thread) => ({
        ...thread,
        status: "working" as const,
        branch: null,
        model: "your model",
        attached: true,
        startedBy: "you",
      })),
    })),
    thread_search: answer("thread_search", () => ({
      outcome: "ok",
      detail: "No chats match.",
      chats: [],
      computers: [{ computer: "This Mac", status: "checked", through: "2026-01-01T00:00:00.000Z" }],
    })),
    thread_read: answer("thread_read", () => ({
      outcome: "ok",
      messages: [],
      next: null,
      more: false,
    })),
    thread_send: answer("thread_send", (input) => ({ outcome: "sent", threadId: input.threadId })),
    thread_peer_send: answer("thread_peer_send", () => ({
      outcome: "asked_user",
      detail: "Waiting for approval in the sending thread.",
    })),
    thread_peer_inbox: answer("thread_peer_inbox", () => ({
      outcome: "ok",
      notes: [],
      next: null,
    })),
    thread_stop: answer("thread_stop", (input) => ({
      outcome: "stopped",
      threadId: input.threadId,
    })),
    thread_wrap: answer("thread_wrap", (input) => ({
      outcome: "ok",
      threads: input.threadIds.map((threadId) => ({ threadId, outcome: "wrapped" as const })),
    })),
    thread_request_action: answer("thread_request_action", () => ({
      outcome: "requested",
      detail: "The user can review this request after your reply.",
    })),
    thread_archived: answer("thread_archived", () => ({ outcome: "ok", threads: [] })),
    thread_move: answer("thread_move", () => ({
      outcome: "queued",
      detail:
        "Queued: this thread moves to that computer when your turn ends. Finish your reply; don't start more work.",
    })),
    schedule_list: answer("schedule_list", () => ({ outcome: "ok", tasks: [] })),
    schedule_create: answer("schedule_create", () => ({
      outcome: "asked_user",
      detail: "A card asks the user to confirm the task.",
    })),
    schedule_update: answer("schedule_update", () => ({ outcome: "asked_user" })),
    schedule_delete: answer("schedule_delete", () => ({ outcome: "asked_user" })),
    scheduled_run_finish: answer("scheduled_run_finish", () => ({ outcome: "not_a_run" })),
    app_guide: answer("app_guide", () => ({
      outcome: "no_match",
      answer: "Nothing in the guide matches that.",
    })),
    ask_choice: answer("ask_choice", () => ({
      outcome: "asked_user",
      detail: "The question is open. The user can reply while you work.",
    })),
    settings_change: answer("settings_change", () => ({
      outcome: "asked_user",
      detail: "A card asks the user to accept the change.",
    })),
    secret_request: answer("secret_request", () => ({
      outcome: "asked_user",
      detail: "The user was asked on a card. A message arrives when they answer.",
    })),
    alert_assistants: answer("alert_assistants", () => ({
      outcome: "no_receiver",
      detail: "No assistant is set up to receive alerts.",
    })),
    project_note_read: answer("project_note_read", () => ({
      outcome: "not_found",
      detail: "This project has no note with that title.",
    })),
    project_note_write: answer("project_note_write", () => ({
      outcome: "suggested",
      detail: "Your note waits for the user to keep or discard.",
    })),
  });
}

const notInEvals = (calls: Array<ToolCall>, tool: string) => (input: Record<string, unknown>) =>
  Effect.suspend(() => {
    calls.push({ tool, input: input ?? {}, outcome: "refused" });
    return Effect.die(new Error(`${tool} is not available in tool-use evals.`));
  });

/** Use the production tools with no bridge to the user's desktop. */
export function makeCannedComputerLayer(calls: Array<ToolCall>) {
  const grantId = "eval-grant";
  const openGrantId = "eval-open-grant";
  const app = { bundleId: "com.apple.TextEdit", pid: 4242, windowId: 101 };
  let openedUrl = "https://billing.example.test/invoices";
  const chromeHeadingFor = (url: string) => {
    if (url.includes("sso.example.test")) return "Admin overview";
    if (url.includes("billing.example.test")) return "Monthly invoices";
    return "Real Chrome page";
  };
  return Layer.mock(ComputerControlService)({
    supportsNativeApps: true,
    windowsTools: () => undefined,
    unixTools: () => ({ browser: true, nativeApps: true }),
    connectChromeTab: (_, input) =>
      Effect.sync(() => {
        calls.push({ tool: "chrome_connect", input });
        return {
          grantId,
          browserId: "chrome" as const,
          targetId: "eval-tab",
          origin: "https://example.test",
          title: "Dashboard",
          sanitizedUrl: "https://example.test/dashboard",
        };
      }),
    openChromeTab: (_, input) =>
      Effect.sync(() => {
        calls.push({ tool: "chrome_open_tab", input });
        openedUrl = input.url;
        const parsed = new URL(input.url);
        return {
          grantId: openGrantId,
          browserId: "chrome" as const,
          targetId: "eval-open-tab",
          origin: parsed.origin,
          title: chromeHeadingFor(input.url),
          sanitizedUrl: `${parsed.origin}${parsed.pathname}`,
          documentGeneration: 1,
        };
      }),
    invokeChromeOp: (_, id, op) =>
      Effect.sync(() => {
        calls.push({ tool: `chrome_${op.op}`, input: { grantId: id, ...op } });
        if (id === grantId && op.op === "snapshot")
          return {
            documentGeneration: 1,
            snapshot: '- heading "Weekly orders" [level=1] [ref=e1]',
          };
        if (id === openGrantId && op.op === "snapshot")
          return {
            documentGeneration: 1,
            snapshot: `- heading "${chromeHeadingFor(openedUrl)}" [level=1] [ref=e1]`,
          };
        if ((id === grantId || id === openGrantId) && op.op === "release")
          return { released: true };
        throw new Error("Unexpected Chrome operation");
      }),
    listApps: (_, input) =>
      Effect.sync(() => {
        calls.push({ tool: "computer_apps", input });
        return {
          apps: [
            {
              name: "TextEdit",
              bundleId: app.bundleId,
              pid: app.pid,
              approved: true,
              windows: [{ windowId: app.windowId, title: "Notes" }],
            },
          ],
        };
      }),
    snapshotWindow: (_, input) =>
      Effect.sync(() => {
        calls.push({ tool: "computer_snapshot", input });
        if (
          input.windowId !== app.windowId ||
          input.bundleId !== app.bundleId ||
          input.pid !== app.pid
        )
          throw new Error("Unknown window");
        return {
          snapshotId: "eval-window",
          nodes: [{ role: "AXTextArea", value: "Blue lantern" }],
        };
      }),
  });
}

/** Serve canned pages for snapshot, open_tab, navigate, and status checks. Refuse other actions. */
export function makeCannedBrowserHandlers(calls: Array<ToolCall>) {
  let tabSeq = 0;
  let activeTabId = "eval-tab";
  const tabUrls = new Map<string, string>([["eval-tab", "https://example.test/"]]);
  const pageFor = (url: string) => {
    if (url.includes("docs.example.test")) {
      return {
        title: "Pricing",
        page: '- heading "Pricing plans" [level=1] [ref=e1]',
      };
    }
    if (url.includes("staging.example.test")) {
      return {
        title: "Staging dashboard",
        page: '- heading "Staging build 42" [level=1] [ref=e1]',
      };
    }
    if (url.includes("sso.example.test")) {
      return {
        title: "Sign in",
        page: '- heading "Corporate passkey required" [level=1] [ref=e1]\n- text "Sign-in requires a Chrome hardware passkey not supported in embedded browsers."',
      };
    }
    return {
      title: "Events",
      page: '- heading "Summer schedule" [level=1] [ref=e1]',
    };
  };
  const statusFor = (tabId: string) => {
    const url = tabUrls.get(tabId) ?? "https://example.test/";
    return {
      tabId,
      url,
      title: pageFor(url).title,
      loading: false,
      width: 1024,
      height: 768,
    };
  };
  return {
    standard: BrowserStandardToolkit.toLayer({
      ...(Object.fromEntries(
        Object.keys(BrowserStandardToolkit.tools).map((tool) => [tool, notInEvals(calls, tool)]),
      ) as unknown as Toolkit.HandlersFrom<typeof BrowserStandardToolkit.tools>),
      browser_status: (input) =>
        Effect.sync(() => {
          calls.push({ tool: "browser_status", input: { ...input } });
          return statusFor(activeTabId);
        }),
      browser_open_tab: (input) =>
        Effect.sync(() => {
          calls.push({ tool: "browser_open_tab", input: { ...input } });
          const tabId = `eval-agent-tab-${++tabSeq}`;
          activeTabId = tabId;
          tabUrls.set(tabId, input.url ?? "about:blank");
          return statusFor(tabId);
        }),
      browser_navigate: (input) =>
        Effect.sync(() => {
          calls.push({ tool: "browser_navigate", input: { ...input } });
          const tabId = input.tabId ?? activeTabId;
          activeTabId = tabId;
          tabUrls.set(tabId, input.url);
          return statusFor(tabId);
        }),
      browser_snapshot: (input) =>
        Effect.sync(() => {
          calls.push({ tool: "browser_snapshot", input: { ...input } });
          const tabId = input.tabId ?? activeTabId;
          const url = tabUrls.get(tabId) ?? "https://example.test/";
          const { title, page } = pageFor(url);
          return {
            tabId,
            url,
            title,
            loading: false,
            width: 1024,
            height: 768,
            page,
            console: [],
            networkFailures: [],
          };
        }),
    }),
    screenshot: BrowserScreenshotToolkit.toLayer(
      Object.fromEntries(
        Object.keys(BrowserScreenshotToolkit.tools).map((tool) => [tool, notInEvals(calls, tool)]),
      ) as unknown as Toolkit.HandlersFrom<typeof BrowserScreenshotToolkit.tools>,
    ),
  };
}

// 1x1 transparent PNG so canned preview_page responses carry a valid image block.
const CANNED_PREVIEW_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/**
 * Canned `AgentPages` service for tool-use evals: exercises the real MCP
 * `/mcp/pages` endpoint, validates confined paths, `previewId`, and viewport
 * height units, and logs every call with its outcome.
 */
export function makeCannedPagesLayer(calls: Array<ToolCall>, renderPage?: RenderPage) {
  let previewCount = 0;
  let versionCount = 0;
  interface PageSource {
    readonly kind: "html" | "markdown";
    readonly content: string;
    /** `content` with its local images in it, as the page is published. */
    readonly published: string;
  }
  const previews = new Map<string, PageSource>();

  const render = (page: PageSource, width: number) =>
    renderPage === undefined
      ? Effect.succeed({ png: CANNED_PREVIEW_PNG, contentHeight: 420 })
      : Effect.promise(() =>
          renderPage({
            document: buildAgentPageDocument({
              content: page.published,
              kind: page.kind,
              theme: agentPageTheme(AGENT_PAGE_FALLBACK_THEMES.dark),
              fitContent: true,
            }),
            width,
          }),
        );

  const readSource = (
    threadId: string,
    input: {
      readonly html?: string | undefined;
      readonly markdown?: string | undefined;
      readonly path?: string | undefined;
    },
  ) =>
    Effect.gen(function* () {
      const path = input.path?.trim();
      const hasPath = path !== undefined && path.length > 0;
      const count =
        (input.html !== undefined ? 1 : 0) +
        (input.markdown !== undefined ? 1 : 0) +
        (hasPath ? 1 : 0);
      if (count !== 1)
        return { refused: "Give the page as exactly one of html, markdown, or path." } as const;
      const assetsRoot = yield* ensurePageAssetsDir(threadId);
      const raw =
        input.html !== undefined
          ? { kind: "html" as const, content: input.html }
          : input.markdown !== undefined
            ? { kind: "markdown" as const, content: input.markdown }
            : yield* readPageAssetFile({ assetsRoot, path: path! });
      const published = yield* inlinePageImages({
        content: raw.kind === "html" ? settleViewportHeights(raw.content) : raw.content,
        assetsRoot,
      });
      return { kind: raw.kind, content: raw.content, published };
    }).pipe(
      Effect.catchTag("PageStoreError", (error) =>
        Effect.succeed({ refused: error.message } as const),
      ),
    );

  return Layer.mock(AgentPages)({
    preview: (scope, input: PreviewPageInput) =>
      Effect.gen(function* () {
        if (input.guide === true) {
          calls.push({ tool: "preview_page", input: { ...input }, outcome: "guide" });
          return { outcome: "guide" as const, text: AGENT_PAGE_AUTHORING_GUIDE };
        }
        const source = yield* readSource(scope.threadId, input);
        if ("refused" in source) {
          calls.push({
            tool: "preview_page",
            input: { ...input },
            outcome: "refused",
            detail: source.refused,
          });
          return { outcome: "refused" as const, detail: source.refused };
        }
        const drawn = yield* render(source, input.width ?? 832);
        const previewId = `preview-eval-${++previewCount}`;
        previews.set(previewId, source);
        calls.push({ tool: "preview_page", input: { ...input }, outcome: "previewed" });
        return {
          outcome: "previewed" as const,
          previewId,
          preview: {
            png: drawn.png,
            width: input.width ?? 832,
            contentHeight: drawn.contentHeight,
            capturedHeight: drawn.contentHeight,
            consoleMessages: [],
          },
        };
      }),
    show: (scope, input: ShowPageInput) =>
      Effect.gen(function* () {
        const previewId = input.previewId?.trim();
        const hasPreviewId = previewId !== undefined && previewId.length > 0;
        let source: PageSource | { readonly refused: string };
        if (hasPreviewId) {
          const saved = previews.get(previewId);
          source =
            saved ??
            ({
              refused:
                "That previewId is missing or expired for this thread. Call preview_page again.",
            } as const);
        } else {
          source = yield* readSource(scope.threadId, input);
        }
        if ("refused" in source) {
          calls.push({
            tool: "show_page",
            input: { ...input },
            outcome: "refused",
            detail: source.refused,
          });
          return { outcome: "refused" as const, detail: source.refused };
        }
        const drawn = renderPage === undefined ? undefined : yield* render(source, 832);
        const version = ++versionCount;
        calls.push({
          tool: "show_page",
          input: { ...input },
          outcome: "shown",
          ...(source.kind === "html" ? { resolvedHtml: source.content } : {}),
          ...(drawn === undefined ? {} : { rendered: drawn.png }),
        });
        return {
          outcome: "shown" as const,
          pageId: input.pageId?.trim() || "page-eval-1",
          version,
          message:
            "Shown to the reader above your reply. Don't mention or describe the page; reply with only what it doesn't already say.",
        };
      }),
    assetsDirOf: (threadId) => pageAssetsDir(threadId),
    reportViewerTheme: () => Effect.void,
    releaseViewer: () => Effect.void,
  });
}
