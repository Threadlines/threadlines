import {
  EnvironmentId,
  OutsideAgentConnectionId,
  ProviderDriverKind,
} from "@threadlines/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { projectQueryKeys } from "../../lib/projectReactQuery";
import { SidebarProvider } from "../ui/sidebar";
import type { LiveAgentIndicator } from "./agentsPanel.logic";
import { ChatHeader } from "./ChatHeader";
import { formatLiveAgentsTooltip } from "./HeaderAgentFaces";

const TEST_ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const renderHeaderQueryClient = new QueryClient();

function renderChatHeader(overrides: Partial<ComponentProps<typeof ChatHeader>> = {}) {
  const props = {
    activeThreadEnvironmentId: TEST_ENVIRONMENT_ID,
    activeThreadTitle: "General chat",
    activeProjectName: "General Chats",
    isGitRepo: false,
    openInCwd: null,
    projectCwd: null,
    checkoutBranch: null,
    activeProjectScripts: undefined,
    preferredScriptId: null,
    keybindings: [],
    availableEditors: [],
    terminalAvailable: true,
    terminalOpen: false,
    terminalToggleShortcutLabel: null,
    railToggleShortcutLabel: null,
    railOpen: false,
    sourceControlAvailable: false,
    browserAvailable: true,
    browserOpen: false,
    workingTreeChanges: null,
    remoteBehindCount: null,
    liveAgents: null,
    agentProviderInstanceId: null,
    agentProviderDriverKind: null,
    fileBrowserAvailable: false,
    taskProgress: null,
    forkContext: null,
    backgroundRuns: [],
    activeThreadRef: null,
    onRunProjectScript: vi.fn(),
    onAddProjectScript: vi.fn(async () => {}),
    onUpdateProjectScript: vi.fn(async () => {}),
    onDeleteProjectScript: vi.fn(async () => {}),
    onToggleBackgroundRunTerminal: vi.fn(),
    onStopBackgroundRun: vi.fn(),
    onOpenForkSourceThread: vi.fn(),
    onToggleTerminal: vi.fn(),
    onToggleRail: vi.fn(),
    onToggleBrowser: vi.fn(),
    onOpenSourceTab: vi.fn(),
    onOpenAgentsTab: vi.fn(),
    ...overrides,
  } satisfies ComponentProps<typeof ChatHeader>;

  return renderToStaticMarkup(
    <QueryClientProvider client={renderHeaderQueryClient}>
      <SidebarProvider>
        <ChatHeader {...props} />
      </SidebarProvider>
    </QueryClientProvider>,
  );
}

describe("ChatHeader", () => {
  it("exposes the active capture context on the rendered header", () => {
    const markup = renderChatHeader({
      activeProjectName: "Orbit",
      activeThreadTitle: "Project file editing",
    });

    expect(markup).toContain('data-active-project-name="Orbit"');
    expect(markup).toContain('data-active-thread-title="Project file editing"');
  });

  it("names the agent outside Threadlines that started the thread, as the agent gave it", () => {
    const markup = renderChatHeader({
      outsideOrigin: {
        connectionId: OutsideAgentConnectionId.make("connection-claude"),
        name: "Claude Code",
      },
    });

    expect(markup).toContain('data-testid="chat-header-outside-origin"');
    expect(markup).toContain("Started by Claude Code, an agent outside Threadlines");
    expect(markup).toContain('data-testid="outside-origin-plug"');
    expect(renderChatHeader()).not.toContain("chat-header-outside-origin");
  });

  it("shows the mark of a known assistant that started the thread", () => {
    const markup = renderChatHeader({
      outsideOrigin: {
        connectionId: OutsideAgentConnectionId.make("connection-grok"),
        name: "Grok Bot",
        assistant: "grok-bot",
      },
    });

    expect(markup).toContain('data-testid="assistant-mark-grok-bot"');
    expect(markup).toContain("Started by Grok Bot, an assistant outside Threadlines");
  });

  it("renders an actionable continue-in-project control by default", () => {
    const markup = renderChatHeader({ onContinueInProject: vi.fn() });

    expect(markup).toContain('aria-label="Continue in project"');
    expect(markup).toContain("cursor-pointer");
    expect(markup).not.toContain('aria-disabled="true"');
  });

  it("keeps continue-in-project visible but disabled when the current response is active", () => {
    const markup = renderChatHeader({
      continueInProjectDisabledReason:
        "Wait for the current response to finish before continuing into a project.",
      onContinueInProject: vi.fn(),
    });

    expect(markup).toContain('aria-label="Continue in project"');
    expect(markup).toContain('aria-disabled="true"');
    expect(markup).toContain('data-disabled="true"');
    expect(markup).toContain("cursor-default");
  });

  it("makes the project crumb a menu only where there is a folder to act on", () => {
    const project = renderChatHeader({
      activeProjectName: "Orbit",
      openInCwd: "/repo/orbit",
      projectCwd: "/repo/orbit",
    });
    expect(project).toContain('aria-label="Orbit, project options"');

    const generalChat = renderChatHeader({ activeProjectName: "General chats", openInCwd: null });
    expect(generalChat).toContain("General chats");
    expect(generalChat).not.toContain("project options");
    expect(generalChat).not.toContain("folder options");

    const savedGeneralChat = renderChatHeader({
      activeProjectName: "General chats",
      isGeneralChat: true,
      openInCwd: "/state/general-chats/threads/thread-1",
      projectCwd: "/state/general-chats/threads/thread-1",
      fileBrowserAvailable: true,
    });
    expect(savedGeneralChat).toContain('aria-label="General chats, folder options"');
    expect(savedGeneralChat).toContain('aria-label="Browse chat files"');
    expect(savedGeneralChat).not.toContain("project options");
  });

  it("leads the project crumb with the project's icon, not its worktree's", () => {
    const icon = "data:image/png;base64,b3JiaXQ=";
    renderHeaderQueryClient.setQueryData(
      projectQueryKeys.favicon(TEST_ENVIRONMENT_ID, "/repo/orbit"),
      icon,
    );

    const markup = renderChatHeader({
      activeProjectName: "Orbit",
      openInCwd: "/worktrees/orbit-feature",
      projectCwd: "/repo/orbit",
    });
    const crumb = /<button[^>]*aria-label="Orbit, project options".*?<\/button>/s.exec(markup)?.[0];
    expect(crumb).toContain(`<img src="${icon}"`);
  });

  it("shows uncommitted changes as their own button, even with a Source tab open", () => {
    const markup = renderChatHeader({
      sourceControlAvailable: true,
      openInCwd: "/repo/orbit",
      railOpen: true,
      workingTreeChanges: { insertions: 38, deletions: 12, fileCount: 3 },
      remoteBehindCount: 2,
    });

    expect(markup).toContain('data-header-source-changes="true"');
    expect(markup).toContain("+38");
    expect(markup).toContain("−12");
    expect(markup).toContain("↓2");
  });

  it("counts files when the changes add no lines", () => {
    const markup = renderChatHeader({
      sourceControlAvailable: true,
      openInCwd: "/repo/orbit",
      workingTreeChanges: { insertions: 0, deletions: 0, fileCount: 2 },
    });

    expect(markup).toContain("2 files");
    expect(markup).not.toContain("+0");
  });

  it("leaves the change count out where there is no Source tab to open", () => {
    const markup = renderChatHeader({
      sourceControlAvailable: false,
      workingTreeChanges: { insertions: 38, deletions: 12, fileCount: 3 },
    });

    expect(markup).not.toContain("data-header-source-changes");
  });

  it("draws a face per live agent, waiting ones first, and folds the rest into a count", () => {
    const agents: LiveAgentIndicator["agents"] = [
      {
        id: "a",
        name: "Review",
        waiting: true,
        startedAt: "2026-08-11T10:00:00.000Z",
        provider: null,
      },
      ...["b", "c", "d", "e"].map((id) => ({
        id,
        name: `Agent ${id}`,
        waiting: false,
        startedAt: "2026-08-11T10:01:00.000Z",
        provider: null,
      })),
    ];
    const markup = renderChatHeader({
      railOpen: true,
      liveAgents: { count: 5, waitingCount: 1, agents },
    });

    expect(markup).toContain('data-header-agent-faces="waiting"');
    const faces = [...markup.matchAll(/data-agent-face="(\w+)"/g)].map((match) => match[1]);
    expect(faces).toEqual(["waiting", "running", "running"]);
    // Three faces on a wide header, one on a narrow one.
    expect(markup).toContain(">+2<");
    expect(markup).toContain(">+4<");
    expect(markup).toContain(
      'aria-label="4 agents running, 1 waiting on you. Open the Agents tab."',
    );
  });

  it("draws each face with the mark of the provider that runs its agent", () => {
    const face = (id: string, driverKind: string | null) => ({
      id,
      name: id,
      waiting: false,
      startedAt: "2026-08-11T10:00:00.000Z",
      provider:
        driverKind === null
          ? null
          : { driverKind: ProviderDriverKind.make(driverKind), instanceId: null },
    });
    // The header says the thread is on Codex (the composer moved there), while
    // one agent has nothing on record, one ran on Claude and one on Codex.
    const markup = renderChatHeader({
      agentProviderDriverKind: ProviderDriverKind.make("codex"),
      liveAgents: {
        count: 3,
        waitingCount: 0,
        agents: [face("unrecorded", null), face("claude", "claudeAgent"), face("codex", "codex")],
      },
    });

    const marks = [...markup.matchAll(/data-agent-face="\w+"[^>]*>(<svg[^>]*>)/g)].map(
      (match) => match[1] ?? "",
    );
    // Claude's mark is its brand orange; Codex's follows the text color.
    const isClaude = (mark: string) => mark.includes("fill-[#d97757]");
    expect(marks.map(isClaude)).toEqual([false, true, false]);
    expect(marks[0]).toContain("dark:fill-white");
    expect(marks[2]).toContain("dark:fill-white");
  });

  it("draws no faces while no agent is live", () => {
    expect(renderChatHeader({ liveAgents: null })).not.toContain("data-header-agent-faces");
  });
});

describe("formatLiveAgentsTooltip", () => {
  it("leads with what is running and names anything waiting", () => {
    expect(formatLiveAgentsTooltip({ count: 1, waitingCount: 0 })).toBe("1 agent running.");
    expect(formatLiveAgentsTooltip({ count: 2, waitingCount: 0 })).toBe("2 agents running.");
    expect(formatLiveAgentsTooltip({ count: 3, waitingCount: 1 })).toBe(
      "2 agents running, 1 waiting on you.",
    );
    expect(formatLiveAgentsTooltip({ count: 1, waitingCount: 1 })).toBe("1 agent waiting on you.");
  });
});
