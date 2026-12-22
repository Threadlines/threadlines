import "../../index.css";

import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type DesktopBridge,
  type ProjectScript,
  type ScopedThreadRef,
} from "@threadlines/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { useState, type ComponentProps, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";

import { resetTestPage } from "../../lib/testPage.browser-harness";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { AppWordmark } from "../sidebar/AppWordmark";
import { SidebarProvider } from "../ui/sidebar";
import { ChatHeader } from "./ChatHeader";

const ENVIRONMENT_ID = EnvironmentId.make("env-window-drag");
const THREAD_REF: ScopedThreadRef = {
  environmentId: ENVIRONMENT_ID,
  threadId: ThreadId.make("thread-main"),
};
const PARENT_REF: ScopedThreadRef = {
  environmentId: ENVIRONMENT_ID,
  threadId: ThreadId.make("thread-parent"),
};
const SOURCE_THREAD_ID = ThreadId.make("thread-source");

const TEST_SCRIPT: ProjectScript = {
  id: "test",
  name: "Test",
  command: "vp test",
  icon: "test",
  runOnWorktreeCreate: false,
};

function installDesktopDragBridge() {
  const previous = window.desktopBridge;
  const setWindowDragging = vi.fn(async (_dragging: boolean) => undefined);
  window.desktopBridge = {
    ...previous,
    canMoveWindow: () => true,
    setWindowDragging,
  } as unknown as DesktopBridge;
  return {
    setWindowDragging,
    restore: () => {
      if (previous === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = previous;
      }
    },
  };
}

function centerOf(element: Element) {
  const rect = element.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

/** Real Chromium mouse press + drag + release via CDP so setPointerCapture runs natively. */
async function dragPointer(element: Element, dx: number, dy = 0) {
  const session = cdp();
  const start = centerOf(element);
  await session.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: start.x,
    y: start.y,
  });
  await session.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: start.x,
    y: start.y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  await session.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: start.x + dx,
    y: start.y + dy,
    button: "left",
    buttons: 1,
  });
  await session.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: start.x + dx,
    y: start.y + dy,
    button: "left",
    buttons: 0,
    clickCount: 1,
  });
}

/** Real Chromium mouse press + drag without releasing yet (for mid-drag unmount checks). */
async function startDragPointer(element: Element, dx: number, dy = 0) {
  const session = cdp();
  const start = centerOf(element);
  await session.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: start.x,
    y: start.y,
  });
  await session.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: start.x,
    y: start.y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  await session.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: start.x + dx,
    y: start.y + dy,
    button: "left",
    buttons: 1,
  });
  return async () => {
    await session.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: start.x + dx,
      y: start.y + dy,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
  };
}

function buildHeaderProps(
  overrides: Partial<ComponentProps<typeof ChatHeader>> = {},
): ComponentProps<typeof ChatHeader> {
  return {
    activeThreadEnvironmentId: ENVIRONMENT_ID,
    activeThreadTitle: "Polish header dragging",
    activeProjectName: "Threadlines",
    isGitRepo: true,
    openInCwd: "/repo/threadlines",
    projectCwd: "/repo/threadlines",
    checkoutBranch: "main",
    activeProjectScripts: [TEST_SCRIPT],
    preferredScriptId: null,
    keybindings: [],
    availableEditors: [],
    terminalAvailable: true,
    terminalOpen: false,
    terminalToggleShortcutLabel: null,
    railToggleShortcutLabel: null,
    railOpen: false,
    sourceControlAvailable: true,
    browserAvailable: true,
    browserOpen: false,
    workingTreeChanges: { insertions: 12, deletions: 4, fileCount: 2 },
    remoteBehindCount: 1,
    liveAgents: {
      count: 1,
      waitingCount: 0,
      agents: [
        {
          id: "agent-1",
          name: "Reviewer",
          waiting: false,
          startedAt: "2026-12-09T00:00:00.000Z",
          provider: null,
        },
      ],
    },
    agentProviderInstanceId: null,
    agentProviderDriverKind: null,
    fileBrowserAvailable: true,
    taskProgress: {
      activePlan: {
        createdAt: "2026-12-09T00:00:00.000Z",
        startedAt: "2026-12-09T00:00:00.000Z",
        turnId: null,
        steps: [
          {
            step: "Wire drag",
            status: "inProgress",
            startedAt: "2026-12-09T00:00:00.000Z",
            completedAt: null,
          },
        ],
      },
      activeProposedPlan: null,
      badge: {
        label: "0/1",
        ariaLabel: "Tasks, 0 of 1 done",
        tone: "active",
        pulse: true,
      },
      label: "Tasks",
      live: false,
      currentWork: null,
    },
    forkContext: {
      sourceThreadId: SOURCE_THREAD_ID,
      sourceThreadTitle: "Original thread",
    },
    parentContext: {
      parentThreadRef: PARENT_REF,
      parentThreadTitle: "Parent thread",
      parentComputer: null,
      canOpen: true,
    },
    isLeadChat: true,
    backgroundRuns: [],
    activeThreadRef: THREAD_REF,
    onRunProjectScript: vi.fn(),
    onAddProjectScript: vi.fn(async () => {}),
    onUpdateProjectScript: vi.fn(async () => {}),
    onDeleteProjectScript: vi.fn(async () => {}),
    onToggleBackgroundRunTerminal: vi.fn(),
    onStopBackgroundRun: vi.fn(),
    onOpenForkSourceThread: vi.fn(),
    onOpenParentThread: vi.fn(),
    onToggleTerminal: vi.fn(),
    onToggleRail: vi.fn(),
    onToggleBrowser: vi.fn(),
    onOpenSourceTab: vi.fn(),
    onOpenAgentsTab: vi.fn(),
    onContinueInProject: vi.fn(),
    ...overrides,
  };
}

async function mountInRouter(renderBody: () => ReactNode, initialPath = "/thread") {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rootRoute = createRootRoute({
    component: () => (
      <AppAtomRegistryProvider>
        <QueryClientProvider client={queryClient}>
          <SidebarProvider>
            <div style={{ width: 1200, padding: 16 }}>
              <Outlet />
            </div>
          </SidebarProvider>
        </QueryClientProvider>
      </AppAtomRegistryProvider>
    ),
  });
  const homeRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <div data-testid="home-route">Home</div>,
  });
  const threadRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/thread",
    component: () => <>{renderBody()}</>,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([homeRoute, threadRoute]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
  const screen = await render(<RouterProvider router={router} />);
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(initialPath);
  });
  return {
    router,
    cleanup: async () => {
      await screen.unmount();
      queryClient.clear();
    },
  };
}

describe("Header window drag press", () => {
  afterEach(async () => {
    await resetTestPage();
  });

  it("drags the window from chat header badges and status pills without activating them, while clicks still work", async () => {
    const bridge = installDesktopDragBridge();
    const props = buildHeaderProps();
    const mounted = await mountInRouter(() => (
      <>
        <ChatHeader {...props} />
        <input aria-label="Composer stub" />
      </>
    ));

    try {
      const forkedButton = page
        .getByRole("button", { name: "Open source thread: Original thread" })
        .element();
      const startedByButton = page
        .getByRole("button", { name: "Open the thread that started this one: Parent thread" })
        .element();
      const leadChip = page.getByTestId("lead-chat-chip").element();
      const continueButton = page.getByRole("button", { name: "Continue in project" }).element();
      const sourceChangesButton = document.querySelector<HTMLElement>(
        "[data-header-source-changes]",
      )!;
      const agentFacesButton = document.querySelector<HTMLElement>("[data-header-agent-faces]")!;
      const activityButton = page.getByRole("button", { name: "Tasks, 0 of 1 done" }).element();
      const runScriptButton = page.getByRole("button", { name: "Run Test" }).element();
      const scriptMenuButton = page.getByRole("button", { name: "Script actions" }).element();
      const projectMenuButton = page
        .getByRole("button", { name: "Threadlines, project options" })
        .element();

      // Dragging each badge/control starts and stops a window drag and swallows its click.
      for (const control of [
        forkedButton,
        startedByButton,
        continueButton,
        sourceChangesButton,
        agentFacesButton,
        activityButton,
        runScriptButton,
        projectMenuButton,
      ]) {
        bridge.setWindowDragging.mockClear();
        await dragPointer(control, 30, 8);
        expect(bridge.setWindowDragging.mock.calls).toEqual([[true], [false]]);
      }
      // Check before pressing the script chevron, which could dismiss an open project menu.
      expect(document.querySelector('[role="menu"]')).toBeNull();

      // Small icon-only chevron button stays click-only and does not drag the window.
      bridge.setWindowDragging.mockClear();
      await dragPointer(scriptMenuButton, 30, 8);
      expect(bridge.setWindowDragging).not.toHaveBeenCalled();
      expect(window.getSelection()?.toString() ?? "").toBe("");
      // The script menu opens on press and can still be closing after release outside.
      await expect.poll(() => document.querySelector('[role="menu"]')).toBeNull();

      expect(props.onOpenForkSourceThread).not.toHaveBeenCalled();
      expect(props.onOpenParentThread).not.toHaveBeenCalled();
      expect(props.onContinueInProject).not.toHaveBeenCalled();
      expect(props.onOpenSourceTab).not.toHaveBeenCalled();
      expect(props.onOpenAgentsTab).not.toHaveBeenCalled();
      expect(props.onRunProjectScript).not.toHaveBeenCalled();
      expect(document.querySelector('[role="region"][aria-label="Tasks"]')).toBeNull();

      // Lead chat chip: holding a drag inside the chip past the 400ms hover
      // delay must not open the hover card while the window is moving.
      bridge.setWindowDragging.mockClear();
      const releaseLeadDrag = await startDragPointer(leadChip, 6, 0);
      expect(bridge.setWindowDragging.mock.calls).toEqual([[true]]);
      await new Promise((resolve) => setTimeout(resolve, 480));
      expect(document.querySelector('[data-testid="lead-chat-card"]')).toBeNull();
      await releaseLeadDrag();
      expect(bridge.setWindowDragging.mock.calls).toEqual([[true], [false]]);

      // Lead chat chip: clicking opens the card, dragging closes it and moves the window.
      await userEvent.click(leadChip);
      await expect.element(page.getByTestId("lead-chat-card")).toBeVisible();
      bridge.setWindowDragging.mockClear();
      await dragPointer(leadChip, 30, 8);
      expect(bridge.setWindowDragging.mock.calls).toEqual([[true], [false]]);
      await expect.element(page.getByTestId("lead-chat-card")).not.toBeInTheDocument();

      // Plain clicks still work on badges, status pills, popovers, and menus.
      bridge.setWindowDragging.mockClear();
      await userEvent.click(forkedButton);
      expect(props.onOpenForkSourceThread).toHaveBeenCalledWith(SOURCE_THREAD_ID);

      await userEvent.click(startedByButton);
      expect(props.onOpenParentThread).toHaveBeenCalledWith(PARENT_REF);

      await userEvent.click(continueButton);
      expect(props.onContinueInProject).toHaveBeenCalledTimes(1);

      await userEvent.click(sourceChangesButton);
      expect(props.onOpenSourceTab).toHaveBeenCalledTimes(1);

      await userEvent.click(agentFacesButton);
      expect(props.onOpenAgentsTab).toHaveBeenCalledTimes(1);

      await userEvent.click(runScriptButton);
      expect(props.onRunProjectScript).toHaveBeenCalledWith(TEST_SCRIPT);

      // Clicking the activity pill moves focus off a focused input onto the pill.
      const composerStub = page.getByRole("textbox", { name: "Composer stub" }).element();
      composerStub.focus();
      expect(document.activeElement).toBe(composerStub);
      await userEvent.click(activityButton);
      await expect.element(page.getByRole("region", { name: "Tasks" })).toBeVisible();
      expect(document.activeElement).toBe(activityButton);
      await userEvent.keyboard("{Escape}");

      await userEvent.click(scriptMenuButton);
      await expect.element(page.getByRole("menuitem", { name: "Add action" })).toBeVisible();
      await userEvent.keyboard("{Escape}");

      await userEvent.click(projectMenuButton);
      await expect.element(page.getByRole("menuitem", { name: "Copy path" })).toBeVisible();
      await userEvent.keyboard("{Escape}");

      // Keyboard activation on a window-drag menu still opens it once.
      projectMenuButton.focus();
      await userEvent.keyboard("{Enter}");
      await expect.element(page.getByRole("menuitem", { name: "Copy path" })).toBeVisible();
      await userEvent.keyboard("{Escape}");

      expect(bridge.setWindowDragging).not.toHaveBeenCalled();
    } finally {
      await mounted.cleanup();
      bridge.restore();
    }
  });

  it.each([
    ["button", undefined, "dialog"],
    [
      "menu",
      {
        projectRef: { environmentId: ENVIRONMENT_ID, projectId: ProjectId.make("project-1") },
        onSave: vi.fn(),
        onAskAgent: vi.fn(),
      },
      "menu",
    ],
  ] as const)(
    "still drags from Continue in project while disabled and the Add action %s when no scripts exist",
    async (_name, checksSetup, opens) => {
      const bridge = installDesktopDragBridge();
      const props = buildHeaderProps({
        activeProjectScripts: [],
        continueInProjectDisabledReason: "Wait for the current response to finish.",
        checksSetup,
      });
      const mounted = await mountInRouter(() => (
        <>
          <ChatHeader {...props} />
          <input aria-label="Composer stub" />
        </>
      ));

      try {
        const continueButton = page.getByRole("button", { name: "Continue in project" }).element();
        const addActionButton = page.getByRole("button", { name: "Add action" }).element();

        await dragPointer(continueButton, 30, 8);
        expect(bridge.setWindowDragging.mock.calls).toEqual([[true], [false]]);

        bridge.setWindowDragging.mockClear();
        await dragPointer(addActionButton, 30, 8);
        expect(bridge.setWindowDragging.mock.calls).toEqual([[true], [false]]);
        expect(document.querySelector(`[role="${opens}"]`)).toBeNull();

        await userEvent.click(continueButton, { force: true });
        expect(props.onContinueInProject).not.toHaveBeenCalled();

        await userEvent.click(addActionButton);
        await expect.element(page.getByRole(opens)).toBeVisible();
        await userEvent.keyboard("{Escape}");
      } finally {
        await mounted.cleanup();
        bridge.restore();
      }
    },
  );

  it("stops an active drag if a dynamic header badge disappears mid-drag", async () => {
    const bridge = installDesktopDragBridge();
    let hideFaces: (() => void) | null = null;
    let clearChanges: (() => void) | null = null;

    function Harness() {
      const [showFaces, setShowFaces] = useState(true);
      const [hasChanges, setHasChanges] = useState(true);
      hideFaces = () => setShowFaces(false);
      clearChanges = () => setHasChanges(false);
      return (
        <ChatHeader
          {...buildHeaderProps({
            liveAgents: showFaces ? buildHeaderProps().liveAgents : null,
            workingTreeChanges: hasChanges ? buildHeaderProps().workingTreeChanges : null,
            remoteBehindCount: hasChanges ? 1 : null,
          })}
        />
      );
    }

    const mounted = await mountInRouter(() => <Harness />);

    try {
      const facesButton = document.querySelector<HTMLElement>("[data-header-agent-faces]")!;
      const releaseFaces = await startDragPointer(facesButton, 25, 4);
      expect(bridge.setWindowDragging.mock.calls).toEqual([[true]]);

      hideFaces!();
      await vi.waitFor(() => {
        expect(document.querySelector("[data-header-agent-faces]")).toBeNull();
        expect(bridge.setWindowDragging.mock.calls).toEqual([[true], [false]]);
      });
      await releaseFaces();

      // HeaderSourceChanges stays mounted for dialogs, so its drag stops via `enabled: false`.
      bridge.setWindowDragging.mockClear();
      const changesButton = document.querySelector<HTMLElement>("[data-header-source-changes]")!;
      const releaseChanges = await startDragPointer(changesButton, 25, 4);
      expect(bridge.setWindowDragging.mock.calls).toEqual([[true]]);

      clearChanges!();
      await vi.waitFor(() => {
        expect(document.querySelector("[data-header-source-changes]")).toBeNull();
        expect(bridge.setWindowDragging.mock.calls).toEqual([[true], [false]]);
      });
      await releaseChanges();
    } finally {
      await mounted.cleanup();
      bridge.restore();
    }
  });

  it("drags the window from AppWordmark only when enabled in the title bar", async () => {
    const bridge = installDesktopDragBridge();
    const mounted = await mountInRouter(() => (
      <div className="flex items-center gap-4">
        <div data-testid="titlebar-wordmark">
          <AppWordmark dragWindow />
        </div>
        <div data-testid="drawer-wordmark">
          <AppWordmark />
        </div>
      </div>
    ));

    try {
      const titlebarWordmark = page
        .getByTestId("titlebar-wordmark")
        .getByTestId("app-wordmark")
        .element();
      const drawerWordmark = page
        .getByTestId("drawer-wordmark")
        .getByTestId("app-wordmark")
        .element();

      await dragPointer(titlebarWordmark, 30, 8);
      expect(bridge.setWindowDragging.mock.calls).toEqual([[true], [false]]);
      // Swallowing the drag's click kept us on /thread instead of navigating home.
      expect(mounted.router.state.location.pathname).toBe("/thread");
      expect(window.getSelection()?.toString() ?? "").toBe("");

      // Without dragWindow (mobile drawer), dragging does not invoke window dragging.
      bridge.setWindowDragging.mockClear();
      await dragPointer(drawerWordmark, 30, 8);
      expect(bridge.setWindowDragging).not.toHaveBeenCalled();

      // A plain click on the title bar wordmark still navigates home.
      await userEvent.click(titlebarWordmark);
      await vi.waitFor(() => {
        expect(mounted.router.state.location.pathname).toBe("/");
      });
    } finally {
      await mounted.cleanup();
      bridge.restore();
    }
  });
});
