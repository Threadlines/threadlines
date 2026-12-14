/**
 * Canned answers for the tools Threadlines gives agents, so an eval sees how a
 * model uses them without anything real happening: no thread starts, no
 * setting changes. Each call is logged for the graders. Answers are typed by
 * the real tools, so they stay valid when a tool's result changes.
 */
import { AGENT_PAGE_AUTHORING_GUIDE, findViewportHeightUnit } from "@threadlines/shared/agentPages";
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
  pageAssetsDir,
  readPageAssetFile,
} from "../../src/pages/PageStore.ts";

export interface ToolCall {
  readonly tool: string;
  readonly input: Record<string, unknown>;
  readonly outcome?: string;
  /** Resolved HTML published by `show_page`, including `path` and `previewId` calls. */
  readonly resolvedHtml?: string;
}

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
  ) => ResultOf<K>;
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
  answers: CannedAnswers = {},
  caller: { readonly runtimeMode: RuntimeMode },
) {
  let started = 0;
  const startedThreads: Array<{ threadId: string; title: string }> = [];
  const answer = <K extends keyof typeof RoomEndpointToolkit.tools>(
    tool: K,
    fallback: (input: Parameters<HandlerOf<K>>[0]) => ResultOf<K>,
  ) =>
    ((input: Parameters<HandlerOf<K>>[0]) =>
      Effect.sync(() => {
        calls.push({ tool, input: input as Record<string, unknown> });
        return (answers[tool] as typeof fallback | undefined)?.(input) ?? fallback(input);
      })) as unknown as HandlerOf<K>;

  return RoomEndpointToolkit.toLayer({
    setup_status: answer("setup_status", () => ({ status: "none" })),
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
  const app = { bundleId: "com.apple.TextEdit", pid: 4242, windowId: 101 };
  return Layer.mock(ComputerControlService)({
    supportsNativeApps: true,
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
    invokeChromeOp: (_, id, op) =>
      Effect.sync(() => {
        calls.push({ tool: `chrome_${op.op}`, input: { grantId: id, ...op } });
        if (id === grantId && op.op === "snapshot")
          return {
            documentGeneration: 1,
            snapshot: '- heading "Weekly orders" [level=1] [ref=e1]',
          };
        if (id === grantId && op.op === "release") return { released: true };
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

/** Serve a fixed page for snapshot checks. Refuse all other browser actions. */
export function makeCannedBrowserHandlers(calls: Array<ToolCall>) {
  return {
    standard: BrowserStandardToolkit.toLayer({
      ...(Object.fromEntries(
        Object.keys(BrowserStandardToolkit.tools).map((tool) => [tool, notInEvals(calls, tool)]),
      ) as unknown as Toolkit.HandlersFrom<typeof BrowserStandardToolkit.tools>),
      browser_snapshot: (input) =>
        Effect.sync(() => {
          calls.push({ tool: "browser_snapshot", input: { ...input } });
          return {
            tabId: "eval-tab",
            url: "https://example.test/",
            title: "Events",
            loading: false,
            width: 1024,
            height: 768,
            page: '- heading "Summer schedule" [level=1] [ref=e1]',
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
export function makeCannedPagesLayer(calls: Array<ToolCall>) {
  let previewCount = 0;
  let versionCount = 0;
  const previews = new Map<
    string,
    { readonly kind: "html" | "markdown"; readonly content: string }
  >();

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
      if (input.html !== undefined) return { kind: "html" as const, content: input.html };
      if (input.markdown !== undefined)
        return { kind: "markdown" as const, content: input.markdown };
      const assetsRoot = yield* ensurePageAssetsDir(threadId);
      return yield* readPageAssetFile({ assetsRoot, path: path! });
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
          calls.push({ tool: "preview_page", input: { ...input }, outcome: "refused" });
          return { outcome: "refused" as const, detail: source.refused };
        }
        if (source.kind === "html") {
          const unit = findViewportHeightUnit(source.content);
          if (unit !== undefined) {
            calls.push({ tool: "preview_page", input: { ...input }, outcome: "refused" });
            return {
              outcome: "refused" as const,
              detail: `The page uses a viewport height unit (${unit}). Let content set the height.`,
            };
          }
        }
        const previewId = `preview-eval-${++previewCount}`;
        previews.set(previewId, source);
        calls.push({ tool: "preview_page", input: { ...input }, outcome: "previewed" });
        return {
          outcome: "previewed" as const,
          previewId,
          preview: {
            png: CANNED_PREVIEW_PNG,
            width: input.width ?? 832,
            contentHeight: 420,
            capturedHeight: 420,
            consoleMessages: [],
          },
        };
      }),
    show: (scope, input: ShowPageInput) =>
      Effect.gen(function* () {
        const previewId = input.previewId?.trim();
        const hasPreviewId = previewId !== undefined && previewId.length > 0;
        let source:
          | { readonly kind: "html" | "markdown"; readonly content: string }
          | { readonly refused: string };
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
          calls.push({ tool: "show_page", input: { ...input }, outcome: "refused" });
          return { outcome: "refused" as const, detail: source.refused };
        }
        if (source.kind === "html") {
          const unit = findViewportHeightUnit(source.content);
          if (unit !== undefined) {
            calls.push({ tool: "show_page", input: { ...input }, outcome: "refused" });
            return {
              outcome: "refused" as const,
              detail: `The page uses a viewport height unit (${unit}). Let content set the height.`,
            };
          }
        }
        const version = ++versionCount;
        calls.push({
          tool: "show_page",
          input: { ...input },
          outcome: "shown",
          ...(source.kind === "html" ? { resolvedHtml: source.content } : {}),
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
