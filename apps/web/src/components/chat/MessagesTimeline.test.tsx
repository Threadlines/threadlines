import {
  EnvironmentId,
  MessageId,
  type MessageSentFrom,
  ProviderDriverKind,
  RoomAgentRequestId,
  SideTurnId,
  ThreadParticipantId,
  TurnId,
} from "@threadlines/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type ComponentProps, createRef, type ReactElement, type ReactNode, type Ref } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { LegendListRef } from "@legendapp/list/react";

import type { ChatMessage } from "../../types";

vi.mock("@legendapp/list/react", async () => {
  const legendListTestId = "legend-list";

  const LegendList = (props: {
    data: Array<{ id: string }>;
    keyExtractor: (item: { id: string }) => string;
    renderItem: (args: { item: { id: string } }) => ReactNode;
    ListHeaderComponent?: ReactNode;
    ListFooterComponent?: ReactNode;
    ref?: Ref<LegendListRef>;
  }) => (
    <div data-testid={legendListTestId}>
      {props.ListHeaderComponent}
      {props.data.map((item) => (
        <div key={props.keyExtractor(item)}>{props.renderItem({ item })}</div>
      ))}
      {props.ListFooterComponent}
    </div>
  );

  return { LegendList };
});

/** The "Fold agent updates" setting. Off, every stretch of steps is a group of
 *  its own (ActivityGroup); on, a Feed draws them. */
const notes = vi.hoisted(() => ({ fold: true }));
vi.mock("../../hooks/useSettings", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../hooks/useSettings")>();
  type Settings = ReturnType<typeof original.useSettings>;
  return {
    ...original,
    useSettings: (selector?: (settings: Settings) => unknown) =>
      original.useSettings((settings) => {
        const current = { ...settings, foldProgressNotes: notes.fold };
        return selector ? selector(current) : current;
      }),
  };
});
afterEach(() => {
  notes.fold = true;
});

function matchMedia() {
  return {
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

beforeAll(() => {
  const classList = {
    add: () => {},
    remove: () => {},
    toggle: () => {},
    contains: () => false,
  };

  vi.stubGlobal("localStorage", {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
    clear: () => {},
  });
  vi.stubGlobal("window", {
    matchMedia,
    addEventListener: () => {},
    removeEventListener: () => {},
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      callback(0);
      return 0;
    },
    cancelAnimationFrame: () => {},
    desktopBridge: undefined,
  });
  vi.stubGlobal("document", {
    documentElement: {
      classList,
      offsetHeight: 0,
    },
  });
});

const ACTIVE_THREAD_ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const MESSAGE_CREATED_AT = "2026-03-17T19:12:28.000Z";

// User rows resolve attachment previews through react-query, so timeline
// renders need the provider the app root supplies.
const renderTimelineQueryClient = new QueryClient();

function renderTimeline(element: ReactElement): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={renderTimelineQueryClient}>{element}</QueryClientProvider>,
  );
}

function buildProps() {
  return {
    isWorking: false,
    activeTurnInProgress: false,
    activeTurnId: null,
    activeTurnStartedAt: null,
    listRef: createRef<LegendListRef | null>(),
    turnDiffSummaryByAssistantMessageId: new Map(),
    routeThreadKey: "environment-local:thread-1",
    onOpenTurnDiff: () => {},
    revertTurnCountByUserMessageId: new Map(),
    onRevertUserMessage: () => {},
    isRevertingCheckpoint: false,
    onImageExpand: () => {},
    onPreviewFile: () => {},
    activeThreadEnvironmentId: ACTIVE_THREAD_ENVIRONMENT_ID,
    markdownCwd: undefined,
    resolvedTheme: "light" as const,
    timestampFormat: "locale" as const,
    workspaceRoot: undefined,
    onIsAtEndChange: () => {},
  };
}

/** A stretch the agent is still on stays open, one line per step; a settled
 *  stretch folds into one line. */
const OPEN_STRETCH = { isWorking: true, activeTurnInProgress: true } as const;

function buildLongUserMessageText(tail = "deep hidden detail only after expand") {
  return Array.from({ length: 9 }, (_, index) =>
    index === 8 ? tail : `Line ${index + 1}: ${"verbose prompt content ".repeat(8).trim()}`,
  ).join("\n");
}

function buildUserTimelineEntry(text: string, sentFrom?: MessageSentFrom) {
  return {
    id: "entry-1",
    kind: "message" as const,
    createdAt: MESSAGE_CREATED_AT,
    message: {
      id: MessageId.make("message-1"),
      role: "user" as const,
      text,
      createdAt: MESSAGE_CREATED_AT,
      streaming: false,
      ...(sentFrom !== undefined ? { sentFrom } : {}),
    },
  };
}

describe("MessagesTimeline", () => {
  it("renders collapse controls for long user messages", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[buildUserTimelineEntry(buildLongUserMessageText())]}
      />,
    );

    expect(markup).toContain("Show full message");
    expect(markup).toContain('data-user-message-collapsed="true"');
    expect(markup).toContain('data-user-message-fade="true"');
    expect(markup).toContain('data-user-message-footer="true"');
  }, 60_000);

  it("does not render collapse controls for short user messages", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[buildUserTimelineEntry("Short prompt.")]}
      />,
    );

    expect(markup).not.toContain("Show full message");
    expect(markup).toContain('data-user-message-collapsible="false"');
  });

  it("marks a message sent from a phone, and none sent from a computer", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const fromPhone = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          buildUserTimelineEntry("On my way.", { kind: "phone", name: "iPhone", os: "iOS" }),
        ]}
      />,
    );
    const fromComputer = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[buildUserTimelineEntry("At my desk.", { kind: "computer", os: "macOS" })]}
      />,
    );

    expect(fromPhone).toContain('aria-label="Sent from iPhone"');
    expect(fromComputer).not.toContain("Sent from");
  });

  it("renders inline terminal labels with the composer chip UI", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          buildUserTimelineEntry(
            [
              buildLongUserMessageText("yoo what's @terminal-1:1-5 mean"),
              "",
              "<terminal_context>",
              "- Terminal 1 lines 1-5:",
              "  1 | julius@mac effect-http-ws-cli % bun i",
              "  2 | bun install v1.3.9 (cf6cdbbb)",
              "</terminal_context>",
            ].join("\n"),
          ),
        ]}
      />,
    );

    expect(markup).toContain("Terminal 1 lines 1-5");
    expect(markup).toContain("lucide-terminal");
    expect(markup).toContain("yoo what&#x27;s ");
    expect(markup).toContain("Show full message");
  }, 20_000);

  it("renders trailing picked-element blocks as chips instead of raw text", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          buildUserTimelineEntry(
            [
              "Move this below the heading",
              "",
              "<selected_element>",
              "note: Lets move this below the DOJO STORM Heading",
              "tag: p",
              "role: paragraph",
              "name: Facility Services",
              "selector: #top > div:nth-of-type(1) > p:nth-of-type(1)",
              "size: 477x49",
              "url: http://localhost:4321/",
              "</selected_element>",
            ].join("\n"),
          ),
        ]}
      />,
    );

    expect(markup).toContain("Move this below the heading");
    // The chip names the element; the serialized block stays out of the text.
    expect(markup).toContain("paragraph &quot;Facility Services&quot;");
    expect(markup).not.toContain("selected_element");
    expect(markup).not.toContain("selector: #top");
  });

  it("keeps the copy button for collapsed long user messages", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[buildUserTimelineEntry(buildLongUserMessageText())]}
      />,
    );

    expect(markup).toContain('aria-label="Copy link"');
    expect(markup).toContain('data-user-message-collapsed="true"');
    expect(markup).toContain('data-user-message-footer="true"');
  });

  it("renders context compaction entries in the normal work log", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "entry-1",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "work-1",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "Context compacted",
              tone: "info",
            },
          },
        ]}
      />,
    );

    expect(markup).toContain("Context compacted");
    expect(markup).toContain('data-activity-line="true"');
  });

  it("folds looking-around commands into one plain sentence", async () => {
    notes.fold = false;
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          "git status --short",
          'rg -n "isWorking" apps/web/src',
          "Get-Content -Path apps/web/src/session-logic.ts",
          "git diff --stat",
        ].map((command, index) => ({
          id: `entry-${index}`,
          kind: "work" as const,
          createdAt: `2026-03-17T19:12:2${index}.000Z`,
          entry: {
            id: `work-${index}`,
            createdAt: `2026-03-17T19:12:2${index}.000Z`,
            label: "Ran command",
            tone: "tool" as const,
            requestKind: "command" as const,
            executionState: "completed" as const,
            command,
          },
        }))}
      />,
    );

    expect(markup).toContain('data-activity-summary="true"');
    expect(markup).toContain("Read session-logic.ts, searched once, and checked git");
    expect(markup).not.toContain('data-activity-line="true"');
    // The exact commands stay one click away, not on screen.
    expect(markup).not.toContain("git status --short");
    expect(markup).not.toContain("apps/web/src/session-logic.ts");
  });

  it("gives each command that changes something a line of its own", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        {...OPEN_STRETCH}
        timelineEntries={[
          'Remove-Item "C:\\repo\\activity-feed-scratch.md"',
          "rm -rf .tmp-scratch",
        ].map((command, index) => ({
          id: `entry-${index}`,
          kind: "work" as const,
          createdAt: `2026-03-17T19:12:2${index}.000Z`,
          entry: {
            id: `work-${index}`,
            createdAt: `2026-03-17T19:12:2${index}.000Z`,
            label: "Ran command",
            tone: "tool" as const,
            requestKind: "command" as const,
            executionState: "completed" as const,
            command,
          },
        }))}
      />,
    );

    expect(markup).not.toContain('data-activity-summary="true"');
    expect(markup.match(/data-activity-line="true"/gu)).toHaveLength(2);
    expect(markup).toContain("Deleted activity-feed-scratch.md");
    expect(markup).toContain("Deleted .tmp-scratch");
  });

  it("shows the newest lines of a long open stretch and folds the earlier ones above them", async () => {
    notes.fold = false;
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        {...OPEN_STRETCH}
        timelineEntries={Array.from({ length: 6 }, (_, index) => ({
          id: `entry-${index}`,
          kind: "work" as const,
          createdAt: `2026-03-17T19:12:2${index}.000Z`,
          entry: {
            id: `work-${index}`,
            createdAt: `2026-03-17T19:12:2${index}.000Z`,
            label: "Ran command",
            tone: "tool" as const,
            requestKind: "command" as const,
            executionState: "completed" as const,
            command: `rm -rf .scratch-${index}`,
          },
        }))}
      />,
    );

    expect(markup.match(/data-activity-line="true"/gu)).toHaveLength(4);
    expect(markup).toContain('data-activity-earlier="true"');
    expect(markup).toContain("Ran 2 commands");
    expect(markup).not.toContain("Deleted .scratch-0");
    expect(markup).toContain("Deleted .scratch-5");
  });

  it("shows looking around as it happens in the stretch the agent is on", async () => {
    notes.fold = false;
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        {...OPEN_STRETCH}
        timelineEntries={Array.from({ length: 6 }, (_, index) => ({
          id: `entry-${index}`,
          kind: "work" as const,
          createdAt: `2026-03-17T19:12:2${index}.000Z`,
          entry: {
            id: `work-${index}`,
            createdAt: `2026-03-17T19:12:2${index}.000Z`,
            label: "Ran command",
            tone: "tool" as const,
            requestKind: "command" as const,
            executionState: "completed" as const,
            command: `cat src/file-${index}.ts`,
          },
        }))}
      />,
    );

    // The newest four reads each take a line; the two before them are the
    // sentence above.
    expect(markup.match(/data-activity-line="true"/gu)).toHaveLength(4);
    expect(markup).toContain("Read file-5.ts");
    expect(markup).toContain("Read 2 files");
    expect(markup).not.toContain("Read file-1.ts");
  });

  it("shows a file edited again as the newest step of the stretch the agent is on", async () => {
    notes.fold = false;
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const edit = {
      label: "File change",
      itemType: "file_change" as const,
      changedFiles: ["src/a.ts"],
    };
    const read = (name: string) => ({
      label: "Ran command",
      requestKind: "command" as const,
      command: `cat src/${name}.ts`,
    });
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        {...OPEN_STRETCH}
        timelineEntries={[edit, read("b"), read("c"), read("d"), read("e"), edit].map(
          (step, index) => ({
            id: `entry-${index}`,
            kind: "work" as const,
            createdAt: `2026-03-17T19:12:2${index}.000Z`,
            entry: {
              id: `work-${index}`,
              createdAt: `2026-03-17T19:12:2${index}.000Z`,
              tone: "tool" as const,
              executionState: "completed" as const,
              ...step,
            },
          }),
        )}
      />,
    );

    // The two edits are one step, placed where the file was last edited:
    // after the reads, not folded away above them.
    expect(markup.match(/Edited a\.ts/gu)).toHaveLength(1);
    expect(markup.indexOf("Edited a.ts")).toBeGreaterThan(markup.indexOf("Read e.ts"));
    expect(markup.match(/data-activity-line="true"/gu)).toHaveLength(4);
  });

  it("folds a finished stretch into one line that says what it did", async () => {
    notes.fold = false;
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          { command: "cat src/a.ts", executionState: "completed" as const },
          {
            command: "pnpm exec vp run test",
            executionState: "failed" as const,
            outputPreview: "Tests  1 failed | 11 passed (12)",
          },
        ].map((step, index) => ({
          id: `entry-${index}`,
          kind: "work" as const,
          createdAt: `2026-03-17T19:12:2${index}.000Z`,
          entry: {
            id: `work-${index}`,
            createdAt: `2026-03-17T19:12:2${index}.000Z`,
            label: "Ran command",
            tone: "tool" as const,
            requestKind: "command" as const,
            ...step,
          },
        }))}
      />,
    );

    expect(markup).toContain('data-activity-folded="true"');
    expect(markup).not.toContain('data-activity-line="true"');
    // A failure folds too. It stays red and leads, where a phone cannot cut it off.
    expect(markup).toMatch(/text-destructive-foreground">1 of 12 tests failed.*read a\.ts/u);
  });

  it("surfaces the first error line and output toggle on failed commands", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "entry-1",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "work-1",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "Command failed",
              tone: "tool",
              requestKind: "command",
              executionState: "failed",
              command: 'Remove-Item "C:\\repo\\activity-feed-scratch.md"',
              outputPreview:
                "Remove-Item : Cannot find path 'C:\\repo\\activity-feed-scratch.md' because it does not exist.\nAt line:1 char:1",
              exitCode: 1,
            },
          },
        ]}
      />,
    );

    // Static markup escapes the apostrophe.
    expect(markup).toContain("Couldn&#x27;t delete activity-feed-scratch.md");
    expect(markup).toContain('data-activity-tone="fail"');
    expect(markup).toContain('data-activity-note="true"');
    expect(markup).toContain("Cannot find path");
    // The command and its output open on click.
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).not.toContain('data-activity-detail="true"');
  });

  it("renders provider authentication errors with terminal sign-in guidance", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        onRunProviderAuthReconnect={() => {}}
        timelineEntries={[
          {
            id: "entry-auth",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "work-auth",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "Authentication required",
              detail: "Failed to authenticate. API Error: 401 Invalid authentication credentials",
              tone: "error",
              authReconnect: {
                provider: ProviderDriverKind.make("claudeAgent"),
                command: "claude auth login",
                message:
                  "Failed to authenticate. API Error: 401 Invalid authentication credentials",
              },
            },
          },
        ]}
      />,
    );

    expect(markup).toContain('data-provider-auth-reconnect="true"');
    expect(markup).toContain("Claude needs sign in");
    expect(markup).toContain("claude auth login");
    expect(markup).toContain("Sign in in terminal");
    expect(markup).toContain("complete the browser sign-in");
  });

  it("renders explicit MCP auth reconnect actions with an inline authorize action", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        onRunMcpAuthReconnect={() => {}}
        timelineEntries={[
          {
            id: "entry-mcp-auth",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "work-mcp-auth",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "MCP startup failed",
              detail: "The supabase MCP server is not logged in.",
              tone: "warning",
              mcpAuthReconnect: {
                provider: ProviderDriverKind.make("codex"),
                serverName: "supabase",
                serverLabel: "Supabase",
                intent: "authorize",
                actionLabel: "Authorize",
                message: "The supabase MCP server is not logged in.",
                terminalCommand: "codex mcp login supabase",
              },
            },
          },
        ]}
      />,
    );

    expect(markup).toContain('data-mcp-auth-reconnect="true"');
    expect(markup).toContain('data-mcp-auth-reconnect-status="idle"');
    expect(markup).toContain("Supabase MCP needs login");
    expect(markup).toContain("Authorize");
    expect(markup).not.toContain("codex mcp login supabase");
  });

  it("marks explicit MCP auth reconnect actions authorized after OAuth completes", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        onRunMcpAuthReconnect={() => {}}
        mcpAuthReconnectStatusByServerName={new Map([["supabase", "completed"]])}
        timelineEntries={[
          {
            id: "entry-mcp-auth",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "work-mcp-auth",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "MCP startup failed",
              detail: "The supabase MCP server is not logged in.",
              tone: "warning",
              mcpAuthReconnect: {
                provider: ProviderDriverKind.make("codex"),
                serverName: "supabase",
                serverLabel: "Supabase",
                intent: "authorize",
                actionLabel: "Authorize",
                message: "The supabase MCP server is not logged in.",
                terminalCommand: "codex mcp login supabase",
              },
            },
          },
        ]}
      />,
    );

    expect(markup).toContain('data-mcp-auth-reconnect="true"');
    expect(markup).toContain('data-mcp-auth-reconnect-status="completed"');
    expect(markup).toContain("Supabase MCP authorized");
    expect(markup).toContain("Authorized");
    expect(markup).not.toContain(">Authorize<");
  });

  it("marks provider authentication errors resolved after a later assistant response succeeds", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        onRunProviderAuthReconnect={() => {}}
        timelineEntries={[
          {
            id: "entry-auth",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "work-auth",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "Authentication required",
              detail: "Failed to authenticate. API Error: 401 Invalid authentication credentials",
              tone: "error",
              authReconnect: {
                provider: ProviderDriverKind.make("claudeAgent"),
                command: "claude auth login",
                message:
                  "Failed to authenticate. API Error: 401 Invalid authentication credentials",
              },
            },
          },
          {
            id: "entry-success-message",
            kind: "message",
            createdAt: "2026-03-17T19:13:28.000Z",
            message: {
              id: MessageId.make("message-success"),
              role: "assistant",
              text: "Hi! I'm here and working.",
              createdAt: "2026-03-17T19:13:28.000Z",
              completedAt: "2026-03-17T19:13:30.000Z",
              streaming: false,
            },
          },
        ]}
      />,
    );

    expect(markup).toContain('data-provider-auth-reconnect="true"');
    expect(markup).toContain('data-provider-auth-reconnect-resolved="true"');
    expect(markup).toContain("Claude sign-in refreshed");
    expect(markup).toContain("A later response succeeded");
    expect(markup).toContain("Resolved");
    expect(markup).not.toContain("Sign in in terminal");
  });

  it("turns a sign-in step green only when the agent that failed replies again", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const signInError = "Failed to authenticate. API Error: 401 Invalid authentication credentials";
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        onRunProviderAuthReconnect={() => {}}
        timelineEntries={[
          {
            id: "entry-auth-step",
            kind: "work",
            createdAt: "2026-10-25T21:19:00.000Z",
            entry: {
              id: "work-auth",
              createdAt: "2026-10-25T21:19:00.000Z",
              label: "Authentication required",
              detail: signInError,
              tone: "error",
              authReconnect: {
                provider: ProviderDriverKind.make("claudeAgent"),
                command: "claude auth login",
                message: signInError,
              },
            },
          },
          {
            id: "entry-review",
            kind: "message",
            createdAt: "2026-10-25T21:28:21.000Z",
            message: {
              id: MessageId.make("side-answer:review"),
              role: "assistant",
              text: "Found one defect.",
              participantId: ThreadParticipantId.make("participant-sol"),
              sideTurnId: SideTurnId.make("side-turn-review"),
              createdAt: "2026-10-25T21:28:21.000Z",
              completedAt: "2026-10-25T21:28:30.000Z",
              streaming: false,
            },
          },
          {
            id: "entry-room-auth-step",
            kind: "work",
            createdAt: "2026-10-25T21:29:00.000Z",
            entry: {
              id: "work-room-auth",
              createdAt: "2026-10-25T21:29:00.000Z",
              label: "Authentication required",
              detail: "Not logged in",
              tone: "error",
              authReconnect: {
                provider: ProviderDriverKind.make("codex"),
                command: "codex login",
                message: "Not logged in",
                participantId: ThreadParticipantId.make("participant-sol"),
              },
            },
          },
          {
            id: "entry-room-turn",
            kind: "message",
            createdAt: "2026-10-25T21:30:00.000Z",
            message: {
              id: MessageId.make("message-room-turn"),
              role: "assistant",
              text: "Took over the turn and finished it.",
              participantId: ThreadParticipantId.make("participant-sol"),
              turnId: TurnId.make("turn-room"),
              createdAt: "2026-10-25T21:30:00.000Z",
              completedAt: "2026-10-25T21:30:05.000Z",
              streaming: false,
            },
          },
        ]}
      />,
    );

    // The thread's own step stays open: the reviewer's side answer and its
    // turn are its own. The reviewer's step is resolved by its later reply.
    expect(markup.match(/data-provider-auth-reconnect-resolved="false"/g)).toHaveLength(1);
    expect(markup.match(/data-provider-auth-reconnect-resolved="true"/g)).toHaveLength(1);
    expect(markup).toContain("Codex sign-in refreshed");
  });

  it("keeps a sign-in step and its button out of the fold until it is resolved", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const signInError = "Your access token could not be refreshed. Please sign in again.";
    const stretch: ComponentProps<typeof MessagesTimeline>["timelineEntries"] = [
      {
        id: "entry-resend-note",
        kind: "work",
        createdAt: "2026-11-02T07:18:52.000Z",
        entry: {
          id: "work-resend-note",
          createdAt: "2026-11-02T07:18:52.000Z",
          label: "Restarted Codex and sent your message again",
          tone: "info",
        },
      },
      {
        id: "entry-auth-step",
        kind: "work",
        createdAt: "2026-11-02T07:18:54.000Z",
        entry: {
          id: "work-auth",
          createdAt: "2026-11-02T07:18:54.000Z",
          label: "Authentication required",
          detail: signInError,
          tone: "error",
          authReconnect: {
            provider: ProviderDriverKind.make("codex"),
            command: "codex login",
            message: signInError,
          },
        },
      },
    ];
    const signInStep = 'data-provider-auth-reconnect-resolved="false"';

    const waiting = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        onRunProviderAuthReconnect={() => {}}
        timelineEntries={stretch}
      />,
    );
    expect(waiting).toContain(signInStep);

    // Once the agent replies, the stretch folds like any other.
    const answered = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        onRunProviderAuthReconnect={() => {}}
        timelineEntries={[
          ...stretch,
          {
            id: "entry-reply",
            kind: "message",
            createdAt: "2026-11-02T07:19:30.000Z",
            message: {
              id: MessageId.make("message-reply"),
              role: "assistant",
              text: "Signed in now, here is the fix.",
              turnId: TurnId.make("turn-after-sign-in"),
              createdAt: "2026-11-02T07:19:30.000Z",
              completedAt: "2026-11-02T07:19:35.000Z",
              streaming: false,
            },
          },
        ]}
      />,
    );
    expect(answered).not.toContain(signInStep);
  });

  it("names the running step on the working line while the steps before it show above", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        isWorking
        activeTurnStartedAt="2026-03-17T19:12:21.000Z"
        timelineEntries={[
          ...[
            "git status --short",
            'rg -n "isWorking" apps/web/src',
            "Get-Content -Path apps/web/src/session-logic.ts",
            "git diff --stat",
          ].map((command, index) => ({
            id: `entry-${index}`,
            kind: "work" as const,
            createdAt: `2026-03-17T19:12:2${index}.000Z`,
            entry: {
              id: `work-${index}`,
              createdAt: `2026-03-17T19:12:2${index}.000Z`,
              label: "Ran command",
              tone: "tool" as const,
              requestKind: "command" as const,
              executionState: "completed" as const,
              command,
            },
          })),
          {
            id: "entry-running",
            kind: "work" as const,
            createdAt: "2026-03-17T19:12:29.000Z",
            entry: {
              id: "work-running",
              createdAt: "2026-03-17T19:12:29.000Z",
              label: "Running command",
              tone: "tool" as const,
              requestKind: "command" as const,
              executionState: "running" as const,
              command: "bun typecheck",
            },
          },
        ]}
      />,
    );

    // The agent is still on this update, so its newest finished steps show.
    expect(markup.match(/data-activity-line="true"/gu)).toHaveLength(3);
    expect(markup).toContain("Searched for isWorking");
    expect(markup).toContain("Read session-logic.ts");
    expect(markup).not.toContain("git status --short");
    expect(markup).not.toContain("rg -n");
    // The running typecheck lives on the working line, not in the group, so it
    // never reads as passed before it finishes.
    expect(markup).not.toContain("Typecheck passed");
    expect(markup).toContain('data-turn-working-anchor="true"');
    // The anchor's three dots and the shimmering word are the "alive" signal,
    // so no halo pulses anywhere in the timeline.
    expect(markup).toContain(
      'class="working-dots relative -top-px -mr-0.5 shrink-0" data-state="working"',
    );
    expect(markup).toContain(
      '<span class="working-shimmer min-w-0 truncate" data-turn-working-label="true">Typechecking<span class="working-shimmer-mask" aria-hidden="true"><span class="working-shimmer-glint" data-shimmer="Typechecking"></span></span></span>',
    );
    expect(markup).not.toContain("text-warning-foreground");
    expect((markup.match(/class="thread-halo /gu) ?? []).length).toBe(0);
  });

  it("gives the working anchor the label's dot motion and turns amber when waiting on the user", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        isWorking
        activeTurnInProgress
        activeTurnId={TurnId.make("turn-1")}
        activeStatusLabel="Waiting for approval"
        activeTurnStartedAt="2026-03-17T19:12:21.000Z"
        timelineEntries={[]}
      />,
    );

    expect(markup).toContain('data-turn-working-anchor="true"');
    expect(markup).toContain('data-state="approval"');
    expect(markup).toContain("text-warning-foreground");
    expect(markup).toContain(
      '<span class="working-shimmer min-w-0 truncate" data-tone="warning" data-turn-working-label="true">Waiting for approval<span class="working-shimmer-mask" aria-hidden="true"><span class="working-shimmer-glint" data-shimmer="Waiting for approval"></span></span></span>',
    );
  });

  it("puts warnings and errors on tinted lines of their own", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        {...OPEN_STRETCH}
        timelineEntries={[
          {
            id: "entry-warning",
            kind: "work" as const,
            createdAt: "2026-03-17T19:12:29.000Z",
            entry: {
              id: "work-warning",
              createdAt: "2026-03-17T19:12:29.000Z",
              label: "Claude API connection issue, retrying in 1s (attempt 1/10)",
              tone: "warning" as const,
            },
          },
          {
            id: "entry-error",
            kind: "work" as const,
            createdAt: "2026-03-17T19:12:30.000Z",
            entry: {
              id: "work-error",
              createdAt: "2026-03-17T19:12:30.000Z",
              label: "Runtime error",
              detail:
                "[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use",
              tone: "error" as const,
            },
          },
        ]}
      />,
    );

    expect(markup).toContain("Claude API connection issue");
    expect(markup).toContain("Runtime error");
    expect(markup).toContain('data-activity-tone="warning"');
    expect(markup).toContain('data-activity-tone="fail"');
    // An error's detail shows without a click.
    expect(markup).toContain("[ede_diagnostic] result_type=user");
  });

  it("keeps a reasoning step with nothing to say off the chat", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const turnId = TurnId.make("turn-1");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        isWorking
        activeTurnInProgress
        activeTurnId={turnId}
        activeStatusLabel="Working"
        activeTurnStartedAt="2026-03-17T19:12:21.000Z"
        timelineEntries={[
          {
            id: "entry-think",
            kind: "work" as const,
            createdAt: "2026-03-17T19:12:25.000Z",
            entry: {
              id: "work-think",
              createdAt: "2026-03-17T19:12:25.000Z",
              label: "Thinking",
              tone: "thinking" as const,
              detail: "Working through the next step",
            },
          },
        ]}
      />,
    );

    expect(markup).not.toContain('data-activity-group="true"');
    expect(markup).not.toContain("Working through the next step");
    expect(markup).toContain('data-turn-working-anchor="true"');
    expect(markup).toContain('class="working-dots');
  });

  it("renders unpaired output-only command activity as inactive progress", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        isWorking
        timelineEntries={[
          {
            id: "entry-output-only-command",
            kind: "work" as const,
            createdAt: "2026-03-17T19:12:29.000Z",
            entry: {
              id: "work-output-only-command",
              createdAt: "2026-03-17T19:12:29.000Z",
              label: "Command output",
              tone: "tool" as const,
              itemType: "command_execution" as const,
              detail: "2 output lines",
            },
          },
        ]}
      />,
    );

    expect(markup).toContain("Ran a command");
    expect(markup).not.toContain("Running a command");
    expect(markup).not.toContain("Command output");
  });

  it("reports verification commands by their result", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        {...OPEN_STRETCH}
        timelineEntries={[
          "bun run test src/components/chat/MessagesTimeline.test.tsx",
          "bun lint",
          "bun typecheck",
        ].map((command, index) => ({
          id: `entry-verify-${index}`,
          kind: "work" as const,
          createdAt: `2026-03-17T19:13:2${index}.000Z`,
          entry: {
            id: `work-verify-${index}`,
            createdAt: `2026-03-17T19:13:2${index}.000Z`,
            label: "Ran command",
            tone: "tool" as const,
            requestKind: "command" as const,
            executionState: "completed" as const,
            command,
          },
        }))}
      />,
    );

    expect(markup).toContain("Tests passed");
    expect(markup).toContain("Lint passed");
    expect(markup).toContain("Typecheck passed");
    expect(markup.match(/data-activity-tone="pass"/gu)).toHaveLength(3);
    expect(markup).not.toContain("MessagesTimeline.test.tsx");
  });

  it("keeps agent lifecycle rows out of the conversation and out of its counts", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    // Codex: the spawn itself, then the polls that wait on it. Neither carries a
    // source agent thread id, which is why filtering on attribution alone left
    // them in the chat.
    const lifecycleEntries = (
      [
        ["spawn", "reviewer: Inspect timeline rendering", "delegation"],
        ["wait", "wait", "coordination"],
        ["send-input", "sendInput", "coordination"],
      ] as const
    ).map(([id, detail, operation], index) => ({
      id: `entry-${id}`,
      kind: "work" as const,
      createdAt: `2026-03-17T19:12:2${index}.000Z`,
      entry: {
        id: `work-${id}`,
        createdAt: `2026-03-17T19:12:2${index}.000Z`,
        label: "Subagent task",
        detail,
        tone: "tool" as const,
        itemType: "collab_agent_tool_call" as const,
        subagentOperation: operation,
        executionState: "completed" as const,
      },
    }));
    // Claude reports the same lifecycle through its own task stream instead.
    const taskStreamEntry = {
      id: "entry-task-progress",
      kind: "work" as const,
      createdAt: "2026-03-17T19:12:23.000Z",
      entry: {
        id: "work-task-progress",
        createdAt: "2026-03-17T19:12:23.000Z",
        label: "Subagent task",
        detail: "Reading the timeline",
        tone: "thinking" as const,
        activityKind: "task.progress" as const,
        subagentTask: { subagentType: "code-reviewer", toolUseId: "toolu_spawn_1" },
        executionState: "completed" as const,
      },
    };
    // The main model's own tool calls stay, and the receipt counts only them.
    const mainAgentEntries = ["context7", "playwright", "figma"].map((tool, index) => ({
      id: `entry-tool-${tool}`,
      kind: "work" as const,
      createdAt: `2026-03-17T19:12:3${index}.000Z`,
      entry: {
        id: `work-tool-${tool}`,
        createdAt: `2026-03-17T19:12:3${index}.000Z`,
        label: `Used ${tool}`,
        tone: "tool" as const,
        itemType: "mcp_tool_call" as const,
        executionState: "completed" as const,
      },
    }));

    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[...lifecycleEntries, taskStreamEntry, ...mainAgentEntries]}
      />,
    );

    // Nothing about running an agent narrates itself in the chat any more.
    expect(markup).not.toContain("Subagent task");
    expect(markup).not.toContain("Spawned subagent");
    expect(markup).not.toContain("Finished subagent task");
    expect(markup).not.toContain("Delegated work");
    expect(markup).not.toContain("subagent tasks");
    expect(markup).not.toContain("Inspect timeline rendering");
    expect(markup).not.toContain("Reading the timeline");
    // The steps are counted from what is left.
    expect(markup).toContain(">3 steps<");
    expect(markup).not.toContain("Used Used");
  });

  it("renders a finished subagent as a compact receipt and drops live commentary", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const opus = {
      name: "Opus 5.5",
      modelName: "Opus 5.5",
      role: null,
      left: false,
      guest: false,
      reasoning: "High",
      entry: undefined,
    };
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        onOpenAgentsPanel={vi.fn()}
        ownAgentLabels={{ byTurn: new Map(), unrecorded: opus, latest: opus }}
        timelineEntries={[
          {
            id: "subagent-live:turn-1:agent-1",
            kind: "subagent-live",
            createdAt: "2026-03-17T19:12:20.000Z",
            live: {
              id: "subagent-live:turn-1:agent-1",
              createdAt: "2026-03-17T19:12:20.000Z",
              turnId: TurnId.make("turn-1"),
              agentThreadId: "agent-1",
              label: "Reviewer subagent",
              nickname: "Heisenberg",
              role: "reviewer",
              objective: "Inspect timeline rendering",
              body: "I’m tracing the Codex child events now.",
              model: "gpt-5.5",
              reasoningEffort: "medium",
            },
          },
          {
            id: "subagent-result:turn-1:agent-1",
            kind: "subagent-result",
            createdAt: "2026-03-17T19:12:30.000Z",
            result: {
              id: "subagent-result:turn-1:agent-1",
              createdAt: "2026-03-17T19:12:30.000Z",
              turnId: TurnId.make("turn-1"),
              agentThreadId: "agent-1",
              label: "Reviewer subagent",
              nickname: "Heisenberg",
              role: "reviewer",
              objective: "Inspect timeline rendering",
              status: "completed",
              body: "## Findings\n\n**Finding:** subagent output is visible.",
              model: "gpt-5.5",
              reasoningEffort: "medium",
            },
          },
        ]}
      />,
    );

    expect(markup).toContain('data-subagent-receipt-row="true"');
    expect(markup).toContain('data-subagent-receipt-open="true"');
    // A turn that delegated before writing starts its line at the receipt,
    // which names the agent.
    expect(markup.indexOf(">Opus 5.5</span>")).toBeGreaterThan(
      markup.indexOf('data-subagent-receipt-row="true"'),
    );
    expect(markup).toContain("Heisenberg");
    expect(markup).toContain("Findings");
    expect(markup).toContain('data-subagent-receipt-outcome="completed"');
    expect(markup).toContain("gpt-5.5");
    // The report itself stays in the rail: no card, no inlined body.
    expect(markup).not.toContain('data-subagent-result-body="true"');
    expect(markup).not.toContain("subagent output is visible");
    // Nothing renders for a still-running agent.
    expect(markup).not.toContain('data-subagent-live-row="true"');
    expect(markup).not.toContain("tracing the Codex child events now");
  });

  it("marks agent response bodies without changing markdown rendering", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "assistant-entry",
            kind: "message",
            createdAt: "2026-03-17T19:12:28.000Z",
            message: {
              id: MessageId.make("assistant-entry"),
              role: "assistant",
              text: "Subagent review complete.",
              createdAt: "2026-03-17T19:12:28.000Z",
              completedAt: "2026-03-17T19:12:30.000Z",
              streaming: false,
            },
          },
        ]}
      />,
    );

    expect(markup).toContain('data-agent-response-body="true"');
    expect(markup).toContain('data-assistant-message-body="true"');
    expect(markup).not.toContain("agent-response-reveal");
    expect(markup).not.toContain("--agent-response-reveal-duration");
  });

  it("renders generated image previews in work log rows", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const imageSrc =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "entry-1",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "work-1",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "Image view",
              tone: "tool",
              itemType: "image_view",
              images: [
                {
                  id: "ig-1",
                  name: "logo.png",
                  previewUrl: imageSrc,
                },
              ],
            },
          },
        ]}
      />,
    );

    expect(markup).not.toContain("Image view");
    expect(markup).toContain('aria-label="Preview logo.png"');
    expect(markup).toContain('alt="logo.png"');
    expect(markup).toContain(imageSrc);
  });

  it("formats changed file paths from the workspace root", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "entry-1",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "work-1",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "Updated files",
              tone: "tool",
              changedFiles: ["C:/Users/mike/dev-stuff/t3code/apps/web/src/session-logic.ts"],
            },
          },
        ]}
        workspaceRoot="C:/Users/mike/dev-stuff/t3code"
      />,
    );

    expect(markup).toContain("Edited session-logic.ts");
    expect(markup).not.toContain("C:/Users/mike/dev-stuff/t3code/apps/web/src/session-logic.ts");
  });

  it("shows inline diff stats on file change work rows when turn diff data is available", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const turnId = TurnId.make("turn-1");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "entry-1",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "work-1",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "File change",
              tone: "tool",
              itemType: "file_change",
              turnId,
              changedFiles: ["C:/Users/mike/dev-stuff/t3code/apps/web/src/session-logic.ts"],
            },
          },
        ]}
        turnDiffSummaryByAssistantMessageId={
          new Map([
            [
              MessageId.make("assistant-1"),
              {
                turnId,
                completedAt: "2026-03-17T19:13:28.000Z",
                files: [
                  {
                    path: "apps/web/src/session-logic.ts",
                    kind: "modified",
                    additions: 7,
                    deletions: 2,
                  },
                ],
              },
            ],
          ])
        }
        workspaceRoot="C:/Users/mike/dev-stuff/t3code"
      />,
    );

    expect(markup).toContain("Edited session-logic.ts");
    expect(markup).toContain("+7");
    expect(markup).toContain("-2");
  });

  it("does not borrow inline diff stats when the work row has no turn id", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const turnId = TurnId.make("turn-1");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "entry-1",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "work-1",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "File change",
              tone: "tool",
              itemType: "file_change",
              changedFiles: ["C:/Users/mike/dev-stuff/t3code/apps/web/src/session-logic.ts"],
            },
          },
        ]}
        turnDiffSummaryByAssistantMessageId={
          new Map([
            [
              MessageId.make("assistant-1"),
              {
                turnId,
                completedAt: "2026-03-17T19:13:28.000Z",
                files: [
                  {
                    path: "apps/web/src/session-logic.ts",
                    kind: "modified",
                    additions: 7,
                    deletions: 2,
                  },
                ],
              },
            ],
          ])
        }
        workspaceRoot="C:/Users/mike/dev-stuff/t3code"
      />,
    );

    expect(markup).toContain("Edited session-logic.ts");
    expect(markup).not.toContain("+7 / -2");
  });

  it("renders provider-reported diff stats without a checkpoint turn diff", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "entry-1",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "work-1",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "File change",
              tone: "tool",
              itemType: "file_change",
              changedFiles: ["C:/Users/mike/dev-stuff/t3code/apps/web/src/session-logic.ts"],
              changedFileStats: [
                {
                  path: "C:/Users/mike/dev-stuff/t3code/apps/web/src/session-logic.ts",
                  kind: "update",
                  additions: 8,
                  deletions: 1,
                },
              ],
            },
          },
        ]}
        workspaceRoot="C:/Users/mike/dev-stuff/t3code"
      />,
    );

    expect(markup).toContain("Edited session-logic.ts");
    expect(markup).toContain("+8");
    expect(markup).toContain("-1");
  });

  it("coalesces duplicate completed file change rows for the same turn and file", async () => {
    notes.fold = false;
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const turnId = TurnId.make("turn-1");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "entry-1",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "work-1",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "File change",
              tone: "tool",
              itemType: "file_change",
              executionState: "completed",
              turnId,
              changedFiles: ["C:/Users/mike/dev-stuff/t3code/apps/web/src/session-logic.ts"],
            },
          },
          {
            id: "entry-2",
            kind: "work",
            createdAt: "2026-03-17T19:12:29.000Z",
            entry: {
              id: "work-2",
              createdAt: "2026-03-17T19:12:29.000Z",
              label: "Changed files",
              tone: "tool",
              itemType: "file_change",
              executionState: "completed",
              turnId,
              changedFiles: ["apps/web/src/session-logic.ts"],
            },
          },
        ]}
        turnDiffSummaryByAssistantMessageId={
          new Map([
            [
              MessageId.make("assistant-1"),
              {
                turnId,
                completedAt: "2026-03-17T19:13:28.000Z",
                files: [
                  {
                    path: "apps/web/src/session-logic.ts",
                    kind: "modified",
                    additions: 7,
                    deletions: 2,
                  },
                ],
              },
            ],
          ])
        }
        workspaceRoot="C:/Users/mike/dev-stuff/t3code"
      />,
    );

    expect(markup.match(/Edited session-logic\.ts/gu)).toHaveLength(1);
    expect(markup).toContain("+7");
    expect(markup).toContain("-2");
  });

  it("infers file change row labels and stats from turn diff data when paths are absent", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const turnId = TurnId.make("turn-1");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "entry-1",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "work-1",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "File change",
              tone: "tool",
              itemType: "file_change",
              executionState: "completed",
              turnId,
            },
          },
        ]}
        turnDiffSummaryByAssistantMessageId={
          new Map([
            [
              MessageId.make("assistant-1"),
              {
                turnId,
                completedAt: "2026-03-17T19:13:28.000Z",
                files: [
                  {
                    path: "apps/web/src/session-logic.ts",
                    kind: "modified",
                    additions: 7,
                    deletions: 2,
                  },
                ],
              },
            ],
          ])
        }
        workspaceRoot="C:/Users/mike/dev-stuff/t3code"
      />,
    );

    expect(markup).toContain("Edited session-logic.ts");
    expect(markup).toContain("+7");
    expect(markup).toContain("-2");
  });

  it("shows a live verification label while a command is running", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        isWorking
        timelineEntries={[
          {
            id: "entry-1",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "work-1",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "Ran command",
              tone: "tool",
              itemType: "command_execution",
              command: "bun run test src/session-logic.test.ts",
              executionState: "running",
            },
          },
        ]}
      />,
    );

    expect(markup).toContain('data-turn-working-label="true">Running tests');
    expect(markup).not.toContain("Tests passed");
    expect(markup).not.toContain("bun run test src/session-logic.test.ts");
  });

  it("does not keep a live command label running after same-turn assistant output starts", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const turnId = TurnId.make("turn-1");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        isWorking
        activeTurnInProgress
        activeTurnId={turnId}
        activeTurnStartedAt="2026-03-17T19:12:27.000Z"
        timelineEntries={[
          {
            id: "command-entry",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "command-1",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "Ran command",
              tone: "tool",
              itemType: "command_execution",
              executionState: "running",
              turnId,
            },
          },
          {
            id: "assistant-entry",
            kind: "message",
            createdAt: "2026-03-17T19:12:29.000Z",
            message: {
              id: MessageId.make("assistant-1"),
              role: "assistant",
              text: "The command output shows the issue.",
              turnId,
              createdAt: "2026-03-17T19:12:29.000Z",
              streaming: true,
            },
          },
        ]}
      />,
    );

    expect(markup).toContain("Ran a command");
    expect(markup).not.toContain("Running a command");
  });

  it("anchors the live node at the bottom once the assistant responds after work", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const turnId = TurnId.make("turn-1");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        isWorking
        activeTurnInProgress
        activeTurnId={turnId}
        activeStatusLabel="Working"
        activeTurnStartedAt="2026-03-17T19:12:27.000Z"
        timelineEntries={[
          {
            id: "command-entry",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "command-1",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "Ran command",
              tone: "tool",
              itemType: "command_execution",
              command: "codex list mcp resources",
              executionState: "completed",
              turnId,
            },
          },
          {
            id: "assistant-entry",
            kind: "message",
            createdAt: "2026-03-17T19:12:29.000Z",
            message: {
              id: MessageId.make("assistant-1"),
              role: "assistant",
              text: "The resource probe returned plugin and skill resources.",
              turnId,
              createdAt: "2026-03-17T19:12:29.000Z",
              streaming: true,
            },
          },
        ]}
      />,
    );

    // The steps stay where they happened; the working anchor holds the bottom
    // with its dots.
    expect(markup).toContain('data-work-group="true"');
    expect(markup).toContain('data-turn-working-anchor="true"');
    expect(markup).toContain('class="working-dots');
    expect(markup).toContain("The resource probe returned");
    expect((markup.match(/class="thread-halo /gu) ?? []).length).toBe(0);
  });

  it("shows a live read label while a file-read command is running", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        isWorking
        workspaceRoot="C:/Users/mike/dev-stuff/t3code"
        timelineEntries={[
          {
            id: "entry-1",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "work-1",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "Ran command",
              tone: "tool",
              itemType: "command_execution",
              command:
                "Get-Content -Path C:/Users/mike/dev-stuff/t3code/apps/web/src/session-logic.ts",
              executionState: "running",
            },
          },
        ]}
      />,
    );

    expect(markup).toContain('data-turn-working-label="true">Reading session-logic.ts');
    expect(markup).not.toContain("Get-Content -Path");
  });

  it("keeps a finished turn's Feed above the answer, and how it ended under it", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const turnId = TurnId.make("turn-1");
    const message = (
      id: string,
      role: "user" | "assistant",
      text: string,
      at: string,
      done?: string,
    ) => ({
      id: `${id}-entry`,
      kind: "message" as const,
      createdAt: at,
      message: {
        id: MessageId.make(id),
        role,
        text,
        turnId: role === "assistant" ? turnId : null,
        createdAt: at,
        ...(done ? { completedAt: done } : {}),
        streaming: false,
      },
    });
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          message("user-1", "user", "Fix the PR row", "2026-03-17T19:12:00.000Z"),
          message("note", "assistant", "Checking the two PRs first.", "2026-03-17T19:12:05.000Z"),
          {
            id: "work-entry",
            kind: "work" as const,
            createdAt: "2026-03-17T19:12:10.000Z",
            entry: {
              id: "work-1",
              createdAt: "2026-03-17T19:12:10.000Z",
              label: "Ran command",
              tone: "tool" as const,
              itemType: "command_execution" as const,
              command: "pnpm exec vp run typecheck",
              executionState: "completed" as const,
              turnId,
            },
          },
          message(
            "answer",
            "assistant",
            "Fixed both.",
            "2026-03-17T19:13:00.000Z",
            "2026-03-17T19:13:15.000Z",
          ),
        ]}
      />,
    );

    expect(markup).toContain("Checking the two PRs first.");
    expect(markup).toContain("Typecheck passed");
    // The footer sits under the answer, where the working row was.
    const feedAt = markup.indexOf("data-feed=");
    const answerAt = markup.indexOf("Fixed both.");
    const footerAt = markup.indexOf('data-turn-footer="true"');
    expect(feedAt).toBeGreaterThan(-1);
    expect(answerAt).toBeGreaterThan(feedAt);
    expect(footerAt).toBeGreaterThan(answerAt);
    expect(markup).toContain("Worked for 1m 15s");
    // The words above say how the checks went, so the footer does not again.
    expect(markup).toContain("Last checks passed");
    expect(markup).not.toContain("data-turn-footer-checks");
    // The Feed starts the agent's line, and the line bends into the answer.
    expect(markup.match(/data-agent-line="[a-z]+"/gu)).toEqual([
      'data-agent-line="start"',
      'data-agent-line="through"',
      'data-agent-line="through"',
      'data-agent-line="end"',
    ]);
    expect(markup.lastIndexOf('data-agent-line="end"', answerAt)).toBeGreaterThan(feedAt);
  });

  it("counts only its own files in each part of a turn you wrote in the middle of", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const turnId = TurnId.make("turn-1");
    const at = (second: number) => `2026-03-17T19:12:0${second}.000Z`;
    const message = (id: string, role: "user" | "assistant", second: number) => ({
      id: `${id}-entry`,
      kind: "message" as const,
      createdAt: at(second),
      message: {
        id: MessageId.make(id),
        role,
        text: `The words of ${id}`,
        turnId: role === "assistant" ? turnId : null,
        createdAt: at(second),
        ...(role === "assistant" ? { completedAt: at(second) } : {}),
        streaming: false,
      },
    });
    const editing = (path: string, second: number) => ({
      id: `${path}-entry`,
      kind: "work" as const,
      createdAt: at(second),
      entry: {
        id: path,
        createdAt: at(second),
        label: "File change",
        tone: "tool" as const,
        itemType: "file_change" as const,
        executionState: "completed" as const,
        turnId,
        changedFiles: [path],
      },
    });
    const files = ["src/a.ts", "src/b.ts", "src/c.ts"].map((path) => ({
      path,
      kind: "modified",
      additions: 1,
      deletions: 0,
    }));
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          message("user", "user", 0),
          editing("src/a.ts", 1),
          message("steer", "user", 2),
          editing("src/b.ts", 3),
          editing("src/c.ts", 4),
          message("answer", "assistant", 5),
        ]}
        turnDiffSummaryByAssistantMessageId={
          new Map([[MessageId.make("answer"), { turnId, completedAt: at(6), files }]])
        }
      />,
    );

    expect(markup.match(/Edited \d+ files?</gu)).toEqual(["Edited 1 file<", "Edited 2 files<"]);
  });

  it("names each turn's stretch by the model it ran on", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const label = (name: string, reasoning: string) => ({
      name,
      modelName: name,
      role: null,
      left: false,
      guest: false,
      reasoning,
      entry: undefined,
    });
    const message = (id: string, role: "user" | "assistant", text: string, second: number) => ({
      id: `${id}-entry`,
      kind: "message" as const,
      createdAt: `2026-03-17T19:12:${String(second).padStart(2, "0")}.000Z`,
      message: {
        id: MessageId.make(id),
        role,
        text,
        turnId: role === "assistant" ? TurnId.make(`turn-${id}`) : null,
        createdAt: `2026-03-17T19:12:${String(second).padStart(2, "0")}.000Z`,
        streaming: false,
      },
    });
    const astra = label("GPT-6 Astra", "Medium");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        ownAgentLabels={{
          byTurn: new Map([[TurnId.make("turn-first"), label("Opus 5.5", "High")]]),
          unrecorded: astra,
          latest: astra,
        }}
        timelineEntries={[
          message("ask", "user", "Why does it freeze?", 0),
          message("first", "assistant", "It never listens for updates.", 10),
          message("again", "user", "Double-check with another model.", 20),
          message("second", "assistant", "Confirmed.", 30),
        ]}
      />,
    );

    // Switching models partway leaves the first answer under the model that
    // wrote it.
    const opusAt = markup.indexOf(">Opus 5.5</span>");
    const firstAt = markup.indexOf("It never listens for updates.");
    const astraAt = markup.indexOf(">GPT-6 Astra</span>");
    expect(opusAt).toBeGreaterThan(-1);
    expect(firstAt).toBeGreaterThan(opusAt);
    expect(astraAt).toBeGreaterThan(firstAt);
    expect(markup.indexOf("Confirmed.")).toBeGreaterThan(astraAt);
    expect(markup).toContain(">High</span>");
    expect(markup).toContain(">Medium</span>");
  });

  it("keeps the footer and the fade off notes while the agent works", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const turnId = TurnId.make("turn-1");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        isWorking
        activeTurnInProgress
        activeTurnId={turnId}
        activeTurnStartedAt="2026-03-17T19:12:00.000Z"
        timelineEntries={[
          {
            id: "note-entry",
            kind: "message",
            createdAt: "2026-03-17T19:12:05.000Z",
            message: {
              id: MessageId.make("note"),
              role: "assistant",
              text: "Checking the two PRs first.",
              turnId,
              createdAt: "2026-03-17T19:12:05.000Z",
              completedAt: "2026-03-17T19:12:06.000Z",
              streaming: false,
            },
          },
        ]}
      />,
    );

    expect(markup).toContain("Checking the two PRs first.");
    expect(markup).not.toContain('data-turn-footer="true"');
    expect(markup).not.toContain('data-settled-note="true"');
  });

  it("renders assistant turn changes as a collapsed tree by default", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const turnId = TurnId.make("turn-1");
    const assistantMessageId = MessageId.make("assistant-1");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "assistant-entry",
            kind: "message",
            createdAt: "2026-03-17T19:12:28.000Z",
            message: {
              id: assistantMessageId,
              role: "assistant",
              text: "Done",
              turnId,
              createdAt: "2026-03-17T19:12:28.000Z",
              completedAt: "2026-03-17T19:13:28.000Z",
              streaming: false,
            },
          },
        ]}
        turnDiffSummaryByAssistantMessageId={
          new Map([
            [
              assistantMessageId,
              {
                turnId,
                completedAt: "2026-03-17T19:13:28.000Z",
                files: [
                  {
                    path: "src/example.ts",
                    kind: "modified",
                    additions: 3,
                    deletions: 1,
                  },
                ],
              },
            ],
          ])
        }
      />,
    );

    expect(markup).toContain("Turn changes (1)");
    expect(markup).toContain("Expand tree");
    expect(markup).toContain("View turn diff");
    expect(markup).toContain("group/assistant-message block w-full max-w-full align-top");
    expect(markup).not.toContain("src/example.ts");
    expect(markup).not.toContain("Hide files");
  });

  it("does not render the persistent turn changes card while that turn is active", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const turnId = TurnId.make("turn-1");
    const assistantMessageId = MessageId.make("assistant-1");
    const markup = renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        isWorking
        activeTurnInProgress
        activeTurnId={turnId}
        timelineEntries={[
          {
            id: "assistant-entry",
            kind: "message",
            createdAt: "2026-03-17T19:12:28.000Z",
            message: {
              id: assistantMessageId,
              role: "assistant",
              text: "Still working",
              turnId,
              createdAt: "2026-03-17T19:12:28.000Z",
              streaming: false,
            },
          },
        ]}
        turnDiffSummaryByAssistantMessageId={
          new Map([
            [
              assistantMessageId,
              {
                turnId,
                completedAt: "2026-03-17T19:13:28.000Z",
                files: [
                  {
                    path: "src/example.ts",
                    kind: "modified",
                    additions: 3,
                    deletions: 1,
                  },
                ],
              },
            ],
          ])
        }
      />,
    );

    expect(markup).not.toContain("Turn changes (1)");
    expect(markup).not.toContain("View turn diff");
  });

  describe("in a room", () => {
    const astraId = ThreadParticipantId.make("agent-astra");
    const roomAgents = new Map([
      [
        "primary",
        {
          name: "Opus 5.5",
          modelName: "Opus 5.5",
          role: null,
          left: false,
          guest: false,
          reasoning: "High",
          entry: undefined,
        },
      ],
      [
        "agent-astra",
        {
          name: "GPT-6 Astra 2",
          modelName: "GPT-6 Astra 2",
          role: null,
          left: true,
          guest: false,
          reasoning: "Extra High",
          entry: undefined,
        },
      ],
    ]);

    it("keeps the request and the result after a review ends", async () => {
      const { MessagesTimeline } = await import("./MessagesTimeline");
      const { deriveSideAnswers } = await import("./sideAnswers");
      const sideTurnId = SideTurnId.make("side-review");
      const sideAnswers = deriveSideAnswers({
        messages: [
          {
            id: MessageId.make("review-request"),
            role: "user",
            text: "Check the lock is released on every path.",
            participantId: astraId,
            sideTurnId,
            fromAgent: { participantId: null },
            requestKind: "review",
            requestOutcome: "answered",
            createdAt: MESSAGE_CREATED_AT,
            streaming: false,
          },
          {
            id: MessageId.make("review-answer"),
            role: "assistant",
            text: "It leaks when the write fails.",
            participantId: astraId,
            sideTurnId,
            createdAt: "2026-03-17T19:13:28.000Z",
            streaming: false,
          },
        ],
        activities: [],
        // Over: nothing live says it was a review any more.
        sideTurns: [],
      });
      const markup = renderTimeline(
        <MessagesTimeline
          {...buildProps()}
          timelineEntries={[]}
          sideAnswers={sideAnswers}
          roomAgents={roomAgents}
        />,
      );

      expect(markup.replace(/<[^>]+>/gu, "")).toContain("Asked GPT-6 Astra 2 for a review");
      expect(markup).toContain('data-timeline-row-kind="review-arrival"');
      expect(markup).toContain("It leaks when the write fails.");
    });

    it("says where an answer that outran its call goes, then sends it there in one line", async () => {
      const { MessagesTimeline } = await import("./MessagesTimeline");
      const { deriveSideAnswers } = await import("./sideAnswers");
      const sideTurnId = SideTurnId.make("side-late-ask");
      const requestId = RoomAgentRequestId.make("request-late-ask");
      const question: ChatMessage = {
        id: MessageId.make("late-ask"),
        role: "user",
        text: "Why does the retry loop?",
        participantId: astraId,
        sideTurnId,
        fromAgent: { participantId: null },
        requestId,
        requestKind: "ask",
        createdAt: MESSAGE_CREATED_AT,
        streaming: false,
      };
      const answering = renderTimeline(
        <MessagesTimeline
          {...buildProps()}
          timelineEntries={[]}
          sideAnswers={deriveSideAnswers({
            messages: [question],
            activities: [],
            sideTurns: [
              {
                sideTurnId,
                participantId: astraId,
                messageId: question.id,
                status: "running",
                startedAt: MESSAGE_CREATED_AT,
                kind: "ask",
                askedBy: { participantId: null },
                requestId,
              },
            ],
          })}
          openAgentRequests={[
            {
              requestId,
              kind: "ask",
              from: { participantId: null },
              to: { participantId: astraId },
              callerTurnId: TurnId.make("turn-asker"),
              chainEpoch: 0,
              status: "running",
              requestMessageId: question.id,
              sideTurnId,
              replyAsMessage: true,
              createdAt: MESSAGE_CREATED_AT,
            },
          ]}
          roomAgents={roomAgents}
        />,
      );
      expect(answering).toContain("goes to Opus 5.5 when done");

      const answer: ChatMessage = {
        id: MessageId.make("late-answer"),
        role: "assistant",
        text: "The backoff never caps.",
        participantId: astraId,
        sideTurnId,
        createdAt: "2026-03-17T19:13:28.000Z",
        streaming: false,
      };
      const answered = renderTimeline(
        <MessagesTimeline
          {...buildProps()}
          timelineEntries={[
            {
              id: "late-reply-entry",
              kind: "message" as const,
              createdAt: "2026-03-17T19:13:29.000Z",
              message: {
                id: MessageId.make("ask-reply:request-late-ask"),
                role: "user" as const,
                text: "The backoff never caps.",
                fromAgent: { participantId: astraId },
                requestId,
                requestKind: "reply" as const,
                createdAt: "2026-03-17T19:13:29.000Z",
                streaming: false,
              },
            },
          ]}
          sideAnswers={deriveSideAnswers({
            messages: [{ ...question, requestOutcome: "answered" }, answer],
            activities: [],
            sideTurns: [],
          })}
          roomAgents={roomAgents}
        />,
      );
      expect(answered).not.toContain("when done");
      expect(answered.replace(/<[^>]+>/gu, "")).toContain(
        "Sent GPT-6 Astra 2&#x27;s answer to Opus 5.5",
      );
    });

    it("names an agent a room tool call gave by its id, on the step and on the working line", async () => {
      const { MessagesTimeline } = await import("./MessagesTimeline");
      const solId = "3b978ce5-f00c-44e6-9bda-6caee5545ba2";
      const roomCall = (id: string, second: number, running: boolean, detail: string) => ({
        id: `entry-${id}`,
        kind: "work" as const,
        createdAt: `2026-03-17T19:12:2${second}.000Z`,
        entry: {
          id,
          createdAt: `2026-03-17T19:12:2${second}.000Z`,
          label: "Tool call",
          tone: "tool" as const,
          itemType: "mcp_tool_call" as const,
          executionState: running ? ("running" as const) : ("completed" as const),
          detail,
        },
      });
      const markup = renderTimeline(
        <MessagesTimeline
          {...buildProps()}
          {...OPEN_STRETCH}
          activeTurnStartedAt="2026-03-17T19:12:20.000Z"
          timelineEntries={[
            roomCall("asked", 1, false, `threadlines_room · room_ask: agent=${solId} text=Safe?`),
            roomCall("asking", 2, true, `threadlines_room · room_review: agent=${solId}`),
          ]}
          roomAgents={
            new Map([
              ...roomAgents,
              [
                solId,
                { ...roomAgents.get("primary")!, name: "GPT-6.1-Sol", modelName: "GPT-6.1-Sol" },
              ],
            ])
          }
        />,
      );

      expect(markup).toContain("Asked GPT-6.1-Sol");
      expect(markup).toContain("Asking GPT-6.1-Sol for a review");
      expect(markup).not.toContain(`Asked ${solId}`);
      expect(markup).not.toContain(`Asking ${solId}`);
    });

    it("says a hand-off ended without a reply under its message", async () => {
      const { MessagesTimeline } = await import("./MessagesTimeline");
      const markup = renderTimeline(
        <MessagesTimeline
          {...buildProps()}
          timelineEntries={[
            {
              id: "hand-off-entry",
              kind: "message" as const,
              createdAt: MESSAGE_CREATED_AT,
              message: {
                id: MessageId.make("hand-off"),
                role: "user" as const,
                text: "Take the migration from here.",
                participantId: astraId,
                fromAgent: { participantId: null },
                requestKind: "hand_off" as const,
                requestOutcome: "cancelled" as const,
                createdAt: MESSAGE_CREATED_AT,
                streaming: false,
              },
            },
          ]}
          roomAgents={roomAgents}
        />,
      );

      // In a room the hand-off reads as its writer speaking: name, then to whom.
      expect(markup).toContain(">Opus 5.5</span>");
      expect(markup.replace(/<[^>]+>/gu, "")).toContain("Opus 5.5·Highto GPT-6 Astra 2");
      expect(markup).not.toContain("→");
      expect(markup).toContain("handed off");
      expect(markup).toContain("Cancelled: GPT-6 Astra 2 left the room.");
    });
  });
});
