import {
  CommandRequestId,
  EventId,
  ORCHESTRATION_WS_METHODS,
  OrchestrationGetRevertPlanError,
  MessageId,
  type OrchestrationReadModel,
  type ThreadId,
  type TurnId,
  WS_METHODS,
} from "@threadlines/contracts";
import { MAX_THREAD_ACTIVITIES } from "@threadlines/shared/threadLimits";
import * as Effect from "effect/Effect";
import { page, userEvent } from "vite-plus/test/browser";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { scopedThreadKey, scopeThreadRef } from "@threadlines/client-runtime";
import { useComposerDraftStore, DraftId } from "../composerDraftStore";
import { isMacPlatform } from "../lib/utils";
import { RIGHT_PANEL_RAIL_WIDTH } from "../rightPanelLayout";
import { useTerminalStateStore } from "../terminalStateStore";

import {
  THREAD_ID,
  PROJECT_ID,
  LOCAL_ENVIRONMENT_ID,
  THREAD_KEY,
  THREAD_REF,
  PROJECT_DRAFT_KEY,
  NOW_ISO,
  fixture,
  wsRequests,
  DEFAULT_VIEWPORT,
  WIDE_FOOTER_VIEWPORT,
  COMPACT_FOOTER_VIEWPORT,
  PHONE_VIEWPORT,
  createSnapshotForTargetUser,
  createDraftOnlySnapshot,
  createSnapshotWithChangedFileSummary,
  createSnapshotForRevertPreview,
  withPrimaryCapabilities,
  withProjectScripts,
  setDraftThreadWithoutWorktree,
  waitForLayout,
  waitForElement,
  waitForButtonByText,
  waitForURL,
  waitForServerConfigToApply,
  serverThreadPath,
  addThreadToSnapshot,
  markThreadDoneInTest,
  setSidebarThreadWork,
  mountChatView,
  openProjectMenu,
  registerChatViewSuiteHooks,
} from "./ChatView.browser-harness";

vi.mock("../lib/gitStatusState", () => ({
  // Read synchronously by the draft seeder to skip a checkout already known
  // to be missing; these suites never exercise a deleted checkout.
  getGitStatusSnapshot: () => ({ data: null, error: null, cause: null, isPending: false }),
  GIT_STATUS_STALE_MESSAGE: "Source control status isn't updating.",
  useGitStatus: () => ({ data: null, error: null, cause: null, isPending: false }),
  useGitStatuses: () => new Map(),
  rebuildGitStatusSubscription: () => undefined,
  refreshGitStatus: () => Promise.resolve(null),
  refreshLocalGitStatus: () => Promise.resolve(null),
  resetGitStatusStateForTests: () => undefined,
}));

describe("ChatView (full app): right panel and header actions", () => {
  registerChatViewSuiteHooks();

  beforeAll(async () => {
    // Warm the lazy SourceControlPanel chunk once so cold Vite transforms on a
    // fresh browser shard do not race the 8s panel-open assertion timeout.
    await import("./source-control/SourceControlPanel");
  });

  /** Binds the open-favorite shortcut, which the default fixture leaves unbound. */
  const OPEN_FAVORITE_EDITOR_KEYBINDING = {
    command: "editor.openFavorite",
    shortcut: {
      key: "o",
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      modKey: true,
    },
  } as const;

  async function openDefaultEditorSubmenu() {
    await openProjectMenu();
    await page.getByRole("menuitem", { name: /^Default/ }).click();
  }

  /** Presses the open-favorite shortcut until an open request goes out: the
   *  crumb menu that owns it mounts, and picks up its keybinding, after the
   *  server config lands. */
  async function pressOpenFavoriteEditorShortcut() {
    await waitForElement(
      () => document.querySelector('button[aria-label$=", project options"]'),
      "Unable to find the project crumb menu that owns the shortcut.",
    );
    const useMetaForMod = isMacPlatform(navigator.platform);
    await vi.waitFor(
      () => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "o",
            metaKey: useMetaForMod,
            ctrlKey: !useMetaForMod,
            bubbles: true,
            cancelable: true,
          }),
        );
        expect(wsRequests.some((request) => request._tag === WS_METHODS.shellOpenInEditor)).toBe(
          true,
        );
      },
      { timeout: 8_000, interval: 50 },
    );
  }

  it("keeps source control closed by default on wide draft thread routes and opens it from the toggle", async () => {
    const draftId = DraftId.make("draft-source-control-before-start");
    useComposerDraftStore.setState({
      draftThreadsByThreadKey: {
        [draftId]: {
          threadId: THREAD_ID,
          environmentId: LOCAL_ENVIRONMENT_ID,
          projectId: PROJECT_ID,
          logicalProjectKey: PROJECT_DRAFT_KEY,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          envMode: "local",
        },
      },
      logicalProjectDraftThreadKeyByLogicalProjectKey: {
        [PROJECT_DRAFT_KEY]: draftId,
      },
    });

    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      initialPath: `/draft/${draftId}`,
    });

    try {
      const railToggle = await waitForElement(
        () =>
          document.querySelector('button[aria-label="Toggle panel"]') as HTMLButtonElement | null,
        "Unable to find the rail toggle.",
      );
      expect(railToggle.disabled).toBe(false);
      expect(railToggle.hasAttribute("data-pressed")).toBe(false);
      expect(document.querySelector("[data-chat-right-panel='true']")).toBeNull();

      // The header button opens the sidebar's own chrome, never a bare panel:
      // on a fresh draft nothing is open yet, so that chrome is the launcher.
      railToggle.click();

      const changesTile = await waitForElement(
        () =>
          document.querySelector(
            "[data-right-panel-launcher-row='sourceControl']",
          ) as HTMLElement | null,
        "The header button did not open the sidebar's launcher.",
      );
      expect(railToggle.hasAttribute("data-pressed")).toBe(true);
      expect(document.querySelector("[data-right-panel-strip='true']")).not.toBeNull();
      // A draft has no turn, so Agents is not one of its surfaces.
      expect(document.querySelector("[data-right-panel-launcher-row='agents']")).toBeNull();

      changesTile.click();

      await vi.waitFor(
        () => {
          expect(mounted.router.state.location.search).toMatchObject({ sourceControl: "1" });
          expect(document.querySelector("[data-right-panel-tab='sourceControl']")).not.toBeNull();
          expect(document.querySelector("[data-source-control-panel='true']")).not.toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );

      railToggle.click();

      await vi.waitFor(
        () => {
          expect(mounted.router.state.location.search).toMatchObject({ sourceControl: "0" });
          expect(railToggle.hasAttribute("data-pressed")).toBe(false);
          expect(document.querySelector("[data-chat-right-panel='true']")).toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  /** Every open tab stays mounted so its queries and scroll state survive a tab
   *  switch, so "showing" has to mean laid out, not just mounted. */
  function visibleSourceControlPanel(): HTMLElement | null {
    const panel = document.querySelector(
      "[data-source-control-panel='true']",
    ) as HTMLElement | null;
    return panel && panel.getClientRects().length > 0 ? panel : null;
  }

  /** Opens a surface from the launcher, which is what the sidebar shows before
   *  a thread has any tab in its strip. */
  async function openRightPanelSurfaceFromLauncher(tab: string): Promise<void> {
    const tile = await waitForElement(
      () =>
        document.querySelector(`[data-right-panel-launcher-row='${tab}']`) as HTMLElement | null,
      `Unable to find the sidebar launcher's ${tab} tile.`,
    );
    tile.click();
  }

  it("groups the project's threads in the Threads tab and opens one from its row", async () => {
    const approvalId = "thread-board-approval" as ThreadId;
    const workingId = "thread-board-working" as ThreadId;
    const wrappedId = "thread-board-wrapped" as ThreadId;
    const titles: Record<string, string> = {
      [approvalId]: "Needs an approval",
      [workingId]: "Busy fixing",
      [wrappedId]: "Finished last night",
    };
    const base = createSnapshotForTargetUser({
      targetMessageId: "msg-user-board" as MessageId,
      targetText: "board",
    });
    const snapshot = [approvalId, workingId, wrappedId].reduce(
      (current, threadId) => addThreadToSnapshot(current, threadId),
      base,
    );
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          titles[thread.id] ? { ...thread, title: titles[thread.id]! } : thread,
        ),
      },
    });

    try {
      setSidebarThreadWork(LOCAL_ENVIRONMENT_ID, approvalId, "needs-you");
      setSidebarThreadWork(LOCAL_ENVIRONMENT_ID, workingId, "working");
      markThreadDoneInTest(`${LOCAL_ENVIRONMENT_ID}:${wrappedId}`, NOW_ISO);

      const railToggle = await waitForElement(
        () =>
          document.querySelector('button[aria-label="Toggle panel"]') as HTMLButtonElement | null,
        "Unable to find the rail toggle.",
      );
      railToggle.click();
      await openRightPanelSurfaceFromLauncher("threads");

      const rowsIn = (group: string) =>
        [
          ...document.querySelectorAll(
            `[data-project-board-group='${group}'] [data-testid^='project-board-row-']`,
          ),
        ].map((row) => row.getAttribute("data-testid")!.replace("project-board-row-", ""));
      await vi.waitFor(
        () => {
          expect(mounted.router.state.location.search).toMatchObject({ threads: "1" });
          expect(
            [...document.querySelectorAll("[data-project-board-group]")].map((group) =>
              group.getAttribute("data-project-board-group"),
            ),
          ).toEqual(["needsYou", "working", "idle", "done"]);
          expect(rowsIn("needsYou")).toEqual([approvalId]);
          expect(rowsIn("working")).toEqual([workingId]);
          expect(rowsIn("idle")).toEqual([THREAD_ID]);
          // Done starts closed, like the sidebar's Wrapped shelf.
          expect(rowsIn("done")).toEqual([]);
          expect(document.querySelector("[data-testid='project-board-counts']")?.textContent).toBe(
            "1 needs you · 1 working",
          );
        },
        { timeout: 8_000, interval: 16 },
      );

      (document.querySelector("[data-testid='project-board-toggle-done']") as HTMLElement).click();
      await vi.waitFor(() => expect(rowsIn("done")).toEqual([wrappedId]), {
        timeout: 8_000,
        interval: 16,
      });

      (
        document.querySelector(`[data-testid='project-board-row-${approvalId}']`) as HTMLElement
      ).click();
      await vi.waitFor(
        () => {
          expect(mounted.router.state.location.pathname).toBe(
            `/${LOCAL_ENVIRONMENT_ID}/${approvalId}`,
          );
          // The board comes along, so the next row is one click away.
          expect(mounted.router.state.location.search).toMatchObject({ threads: "1" });
          expect(
            document
              .querySelector(`[data-testid='project-board-row-${approvalId}']`)
              ?.getAttribute("data-active"),
          ).toBe("true");
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("builds a tab strip from the launcher and switches between its tabs", async () => {
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-rail-tabs" as MessageId,
        targetText: "rail tabs",
      }),
    });

    try {
      const railToggle = await waitForElement(
        () =>
          document.querySelector('button[aria-label="Toggle panel"]') as HTMLButtonElement | null,
        "Unable to find the rail toggle.",
      );
      railToggle.click();

      // Nothing open yet, so the sidebar opens on the launcher and offers all
      // three of a server thread's surfaces.
      await openRightPanelSurfaceFromLauncher("sourceControl");

      const changesTab = await waitForElement(
        () =>
          document.querySelector("[data-right-panel-tab='sourceControl']") as HTMLElement | null,
        "Unable to find the sidebar's Source tab.",
      );
      expect(changesTab.getAttribute("data-active")).toBe("true");
      await vi.waitFor(
        () => {
          expect(visibleSourceControlPanel()).not.toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );
      expect(document.querySelector("[data-agents-panel]")).toBeNull();

      // The `+` menu adds the second tab and focuses it.
      (document.querySelector("[data-right-panel-add-tab='true']") as HTMLElement).click();
      const agentsMenuItem = await waitForElement(
        () => document.querySelector("[data-right-panel-menu-tab='agents']") as HTMLElement | null,
        "The + menu never listed Agents.",
      );
      agentsMenuItem.click();

      await vi.waitFor(
        () => {
          expect(mounted.router.state.location.search).toMatchObject({ agents: "1" });
          expect(document.querySelector("[data-agents-panel='tree']")).not.toBeNull();
          // Source stays in the strip and stays mounted to keep its queries
          // warm; the Agents tab is the one on screen.
          expect(document.querySelector("[data-right-panel-tab='sourceControl']")).not.toBeNull();
          expect(visibleSourceControlPanel()).toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );

      (
        document.querySelector("[data-right-panel-tab='sourceControl'] [role='tab']") as HTMLElement
      ).click();
      await vi.waitFor(
        () => {
          expect(mounted.router.state.location.search).toMatchObject({ sourceControl: "1" });
          expect(visibleSourceControlPanel()).not.toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );

      // Closing a background tab leaves the active one on screen.
      (
        document.querySelector("[data-right-panel-close-tab='sourceControl']") as HTMLElement
      ).click();
      await vi.waitFor(
        () => {
          expect(document.querySelector("[data-right-panel-tab='sourceControl']")).toBeNull();
          expect(document.querySelector("[data-agents-panel='tree']")).not.toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );

      // Closing the last tab dismisses the whole sidebar.
      (document.querySelector("[data-right-panel-close-tab='agents']") as HTMLElement).click();
      await vi.waitFor(
        () => {
          expect(document.querySelector("[data-chat-right-panel='true']")).toBeNull();
          expect(railToggle.hasAttribute("data-pressed")).toBe(false);
        },
        { timeout: 8_000, interval: 16 },
      );

      // The header button brings the sidebar back; with the strip empty it
      // opens on the launcher.
      railToggle.click();
      await vi.waitFor(
        () => {
          expect(document.querySelector("[data-right-panel-launcher='true']")).not.toBeNull();
          expect(railToggle.hasAttribute("data-pressed")).toBe(true);
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows the tab strip inside the overlay sheet on phone widths", async () => {
    const mounted = await mountChatView({
      viewport: PHONE_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-rail-sheet" as MessageId,
        targetText: "rail sheet",
      }),
    });

    try {
      const railToggle = await waitForElement(
        () =>
          document.querySelector('button[aria-label="Toggle panel"]') as HTMLButtonElement | null,
        "Unable to find the rail toggle.",
      );
      railToggle.click();

      // The launcher and the strip live in the sheet at this width, not in an
      // inline sidebar.
      const launcher = await waitForElement(
        () => document.querySelector("[data-right-panel-launcher='true']") as HTMLElement | null,
        "The sidebar never opened on a phone width.",
      );
      expect(launcher.closest('[data-slot="drawer-popup"]')).not.toBeNull();
      expect(document.querySelector("[data-right-panel-strip='true']")).not.toBeNull();

      await openRightPanelSurfaceFromLauncher("agents");

      const agentsPanel = await waitForElement(
        () => document.querySelector("[data-agents-panel='tree']") as HTMLElement | null,
        "The agents tab never opened on a phone width.",
      );
      expect(agentsPanel.closest('[data-slot="drawer-popup"]')).not.toBeNull();
      await expect.element(page.getByText("No agents on this thread yet")).toBeVisible();

      // Closed and reopened, the sheet comes back on Agents — the same
      // closed-to-`agents=1` transition the activity chip performs, which is
      // where the sheet used to fail to appear at all.
      railToggle.click();
      await vi.waitFor(
        () => {
          expect(document.querySelector("[data-agents-panel]")).toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );

      railToggle.click();
      await vi.waitFor(
        () => {
          expect(mounted.router.state.location.search).toMatchObject({ agents: "1" });
          const reopened = document.querySelector("[data-agents-panel='tree']");
          expect(reopened).not.toBeNull();
          expect(reopened?.closest('[data-slot="drawer-popup"]')).not.toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("remembers a thread's source control panel across leaving and returning", async () => {
    const baseSnapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-source-control-memory" as MessageId,
      targetText: "source control memory",
    });
    const secondThreadId = "thread-browser-test-second" as ThreadId;
    const snapshot: OrchestrationReadModel = {
      ...baseSnapshot,
      threads: [
        ...baseSnapshot.threads,
        { ...baseSnapshot.threads[0]!, id: secondThreadId, title: "Second thread" },
      ],
    };

    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot,
    });

    try {
      const railToggle = await waitForElement(
        () =>
          document.querySelector('button[aria-label="Toggle panel"]') as HTMLButtonElement | null,
        "Unable to find the rail toggle.",
      );
      railToggle.click();
      await openRightPanelSurfaceFromLauncher("sourceControl");
      await vi.waitFor(
        () => {
          expect(mounted.router.state.location.search).toMatchObject({ sourceControl: "1" });
          expect(document.querySelector("[data-source-control-panel='true']")).not.toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );

      // Sidebar-style navigation carries no search params, which used to reset
      // the panel. The other thread still starts closed; the strip and its
      // active tab are remembered per thread.
      await mounted.router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: LOCAL_ENVIRONMENT_ID, threadId: secondThreadId },
      });
      await vi.waitFor(
        () => {
          expect(mounted.router.state.location.pathname).toBe(
            `/${LOCAL_ENVIRONMENT_ID}/${secondThreadId}`,
          );
          expect(document.querySelector("[data-chat-right-panel='true']")).toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );

      await mounted.router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: LOCAL_ENVIRONMENT_ID, threadId: THREAD_ID },
      });
      await vi.waitFor(
        () => {
          expect(document.querySelector("[data-right-panel-tab='sourceControl']")).not.toBeNull();
          expect(document.querySelector("[data-source-control-panel='true']")).not.toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("auto-hides explicit source control on compact routes and reopens as a partial-width sheet", async () => {
    const draftId = DraftId.make("draft-source-control-compact-reopen");
    useComposerDraftStore.setState({
      draftThreadsByThreadKey: {
        [draftId]: {
          threadId: THREAD_ID,
          environmentId: LOCAL_ENVIRONMENT_ID,
          projectId: PROJECT_ID,
          logicalProjectKey: PROJECT_DRAFT_KEY,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          envMode: "local",
        },
      },
      logicalProjectDraftThreadKeyByLogicalProjectKey: {
        [PROJECT_DRAFT_KEY]: draftId,
      },
    });

    const mounted = await mountChatView({
      viewport: COMPACT_FOOTER_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      initialPath: `/draft/${draftId}?sourceControl=1`,
    });

    try {
      const sourceControlToggle = await waitForElement(
        () =>
          document.querySelector('button[aria-label="Toggle panel"]') as HTMLButtonElement | null,
        "Unable to find the rail toggle.",
      );

      await vi.waitFor(
        () => {
          expect(mounted.router.state.location.search).toMatchObject({ sourceControl: "0" });
          expect(sourceControlToggle.hasAttribute("data-pressed")).toBe(false);
          expect(document.querySelector("[data-chat-right-panel='true']")).toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );

      // The auto-hide left the deep-linked tab in the strip, so reopening the
      // sidebar lands straight back on Source rather than on the launcher.
      sourceControlToggle.click();

      const sourceControlPanel = await waitForElement(
        () => document.querySelector("[data-source-control-panel='true']") as HTMLElement | null,
        "Unable to find the source control panel.",
      );
      const sheetPopup = sourceControlPanel.closest(
        '[data-slot="drawer-popup"]',
      ) as HTMLElement | null;
      expect(sheetPopup).not.toBeNull();
      await waitForLayout();

      expect(mounted.router.state.location.search).toMatchObject({ sourceControl: "1" });
      // The rail overlays as a partial sheet on phones, so a dismissible slice
      // of the conversation remains visible beside it.
      const sheetWidth = Math.round(sheetPopup?.getBoundingClientRect().width ?? 0);
      expect(sheetWidth).toBeLessThanOrEqual(RIGHT_PANEL_RAIL_WIDTH);
      expect(sheetWidth).toBeLessThan(COMPACT_FOOTER_VIEWPORT.width);
    } finally {
      await mounted.cleanup();
    }
  });

  it("retargets one Diff tab and keeps the Source tab in the strip", async () => {
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotWithChangedFileSummary(),
      resolveRpc: (body) => {
        if (body._tag === ORCHESTRATION_WS_METHODS.getTurnDiff) {
          return {
            diff: [
              "diff --git a/apps/web/src/components/DiffPanel.tsx b/apps/web/src/components/DiffPanel.tsx",
              "index 1111111..2222222 100644",
              "--- a/apps/web/src/components/DiffPanel.tsx",
              "+++ b/apps/web/src/components/DiffPanel.tsx",
              "@@ -1 +1 @@",
              "-old",
              "+new",
            ].join("\n"),
          };
        }
        return undefined;
      },
    });

    try {
      const railToggle = await waitForElement(
        () =>
          document.querySelector('button[aria-label="Toggle panel"]') as HTMLButtonElement | null,
        "Unable to find the rail toggle.",
      );
      railToggle.click();
      await openRightPanelSurfaceFromLauncher("sourceControl");
      await waitForElement(
        () =>
          document.querySelector("[data-right-panel-tab='sourceControl']") as HTMLElement | null,
        "Unable to find the sidebar's Source tab.",
      );

      const viewTurnDiffButton = await waitForElement(
        () =>
          Array.from(document.querySelectorAll("button")).find(
            (button) => button.textContent?.trim() === "View turn diff",
          ) ?? null,
        "View turn diff button should render.",
      );
      viewTurnDiffButton.click();

      await vi.waitFor(
        () => {
          expect(mounted.router.state.location.search).toMatchObject({
            diff: "1",
            diffTurnId: "turn-chat-diff",
          });
          expect(document.querySelectorAll("[data-right-panel-tab='diff']").length).toBe(1);
          // Source stays in the strip, so tabbing back keeps its list.
          expect(document.querySelector("[data-right-panel-tab='sourceControl']")).not.toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );

      // Back to Source from its tab, then the link again: still one Diff tab.
      (
        document.querySelector("[data-right-panel-tab='sourceControl'] [role='tab']") as HTMLElement
      ).click();
      await vi.waitFor(
        () => {
          expect(mounted.router.state.location.search).toMatchObject({ sourceControl: "1" });
          expect(visibleSourceControlPanel()).not.toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );
      viewTurnDiffButton.click();
      await vi.waitFor(
        () => {
          expect(document.querySelectorAll("[data-right-panel-tab='diff']").length).toBe(1);
        },
        { timeout: 8_000, interval: 16 },
      );

      // Tabbing between Source and Diff keeps the target the Diff tab had.
      (
        document.querySelector("[data-right-panel-tab='sourceControl'] [role='tab']") as HTMLElement
      ).click();
      await vi.waitFor(
        () => {
          expect(mounted.router.state.location.search).not.toHaveProperty("diffTurnId");
        },
        { timeout: 8_000, interval: 16 },
      );
      (document.querySelector("[data-right-panel-tab='diff'] [role='tab']") as HTMLElement).click();
      await vi.waitFor(
        () => {
          expect(mounted.router.state.location.search).toMatchObject({
            diff: "1",
            diffTurnId: "turn-chat-diff",
          });
          expect(document.querySelectorAll("[data-right-panel-tab='diff']").length).toBe(1);
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("reverts only the files left checked in the preview", async () => {
    let server: "failing" | "older" | "current" = "failing";
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForRevertPreview(),
      resolveRpc: (body) => {
        if (body._tag === ORCHESTRATION_WS_METHODS.getRevertPlan) {
          if (server === "failing") {
            return Effect.fail(
              new OrchestrationGetRevertPlanError({ message: "The checkpoint is missing." }),
            );
          }
          return {
            threadId: THREAD_ID,
            turnCount: 0,
            currentTurnCount: 1,
            mode: "selective",
            ...(server === "older"
              ? {}
              : {
                  files: [["TODO.md"], ["old.md", "new.md"], ["docs/a.md"], ["docs/b.md"]],
                  expectedTurnId: "turn-seen",
                  expectedCheckpoint: "snapshot-seen",
                }),
            revertPaths: ["TODO.md", "old.md", "new.md"],
            revertFileCount: 3,
            conflicts: [{ path: "REVERT_TEST.md", reason: "interleaved" }],
            conflictCount: 1,
            unattributedPathCount: 3,
            hasProviderSession: true,
          };
        }
        return undefined;
      },
    });

    try {
      // The journaled conflict outcome renders in the timeline.
      await waitForElement(
        () =>
          Array.from(document.querySelectorAll("*")).find((element) =>
            element.textContent?.includes(
              "left 1 file with conflicting edits untouched: REVERT_TEST.md",
            ),
          ) ?? null,
        "Conflict outcome activity should render in the timeline.",
      );

      const revertButton = await waitForElement(
        () =>
          document.querySelector<HTMLButtonElement>('button[aria-label="Revert to this message"]'),
        "Revert affordance should render on the user message.",
      );
      const revertCommands = () =>
        wsRequests.filter(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            (request as { type?: string }).type === "thread.checkpoint.revert-files",
        );
      // Without a preview there is nothing to confirm.
      revertButton.click();
      await expect
        .element(page.getByText("so nothing was reverted. The checkpoint is missing."))
        .toBeVisible();
      // Nor when the server can't say what the files are.
      server = "older";
      revertButton.click();
      await expect
        .element(page.getByText("so nothing was reverted. Update Threadlines"))
        .toBeVisible();
      expect(document.querySelector('[role="alertdialog"]')).toBeNull();

      server = "current";
      revertButton.click();
      const dialog = await waitForElement(
        () =>
          Array.from(document.querySelectorAll('[role="alertdialog"], [role="dialog"]')).find(
            (element) => element.textContent?.includes("Revert this thread back to its start?"),
          ) ?? null,
        "Revert preview dialog should open with plan-driven title.",
      );
      const box = (name: string) => page.getByRole("checkbox", { name, exact: true });
      const reported = page.getByRole("group", { name: /^Edited by the agent/ });
      const unsure = page.getByRole("group", { name: /^The agent didn't report/ });
      const all = (group: typeof reported) => group.getByRole("checkbox", { name: "All 2 files" });
      await expect.element(all(reported)).toBeChecked();
      await expect.element(box("old.md → new.md")).toBeChecked();
      await expect.element(all(unsure)).not.toBeChecked();
      await expect.element(box("docs/a.md")).not.toBeChecked();
      expect(dialog.textContent).toContain("1 file with conflicting edits will be left untouched:");
      expect(dialog.textContent).toContain("REVERT_TEST.md");
      expect(dialog.textContent).toContain("interleaved with another session's edits");

      await all(unsure).click();
      await expect.element(box("docs/a.md")).toBeChecked();
      await box("docs/a.md").click();
      await box("TODO.md").click();
      await expect.element(all(unsure)).toBePartiallyChecked();
      expect(revertCommands()).toHaveLength(0);
      await page.getByRole("button", { name: "Revert", exact: true }).click();
      await vi.waitFor(
        () => {
          expect(
            Array.from(document.querySelectorAll('[role="alertdialog"], [role="dialog"]')).some(
              (element) => element.textContent?.includes("Revert this thread back to its start?"),
            ),
          ).toBe(false);
        },
        { timeout: 8_000, interval: 16 },
      );
      expect(revertCommands()).toMatchObject([
        {
          type: "thread.checkpoint.revert-files",
          files: ["old.md", "new.md", "docs/b.md"],
          expectedTurnId: "turn-seen",
          expectedCheckpoint: "snapshot-seen",
        },
      ]);
    } finally {
      await mounted.cleanup();
    }
  });

  it("drops an in-flight revert preview, closes open dialogs on switch, and scopes confirmed revert restore to thread A", async () => {
    const secondThreadId = "thread-revert-target-b" as ThreadId;
    const secondThreadRef = scopeThreadRef(LOCAL_ENVIRONMENT_ID, secondThreadId);
    const secondThreadKey = scopedThreadKey(secondThreadRef);
    const snapshot = addThreadToSnapshot(createSnapshotForRevertPreview(), secondThreadId);

    let resolveRevertPlan!: (value: unknown) => void;
    const revertPlanPromise = new Promise<unknown>((resolve) => {
      resolveRevertPlan = resolve;
    });
    let resolveRevertDispatch!: (value: unknown) => void;
    const revertDispatchPromise = new Promise<unknown>((resolve) => {
      resolveRevertDispatch = resolve;
    });
    let planRequests = 0;

    const revertPlanPayload = {
      threadId: THREAD_ID,
      turnCount: 0,
      currentTurnCount: 1,
      mode: "selective",
      files: [["TODO.md"]],
      revertPaths: ["TODO.md"],
      revertFileCount: 1,
      conflicts: [],
      conflictCount: 0,
      unattributedPathCount: 0,
      hasProviderSession: true,
    };

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
      resolveRpc: (body) => {
        if (body._tag === ORCHESTRATION_WS_METHODS.getRevertPlan) {
          planRequests += 1;
          if (planRequests === 1) {
            return revertPlanPromise;
          }
          return revertPlanPayload;
        }
        if (
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          body.type === "thread.checkpoint.revert-files"
        ) {
          return revertDispatchPromise;
        }
        return undefined;
      },
    });

    const isRevertDialogOpen = () =>
      Array.from(document.querySelectorAll('[role="alertdialog"], [role="dialog"]')).some(
        (element) => element.textContent?.includes("Revert this thread back to its start?"),
      );

    try {
      const revertButton = await waitForElement(
        () =>
          document.querySelector<HTMLButtonElement>('button[aria-label="Revert to this message"]'),
        "Revert affordance should render on thread A.",
      );
      revertButton.click();

      await vi.waitFor(
        () => {
          expect(planRequests).toBe(1);
        },
        { timeout: 8_000, interval: 16 },
      );

      // Switch A -> B -> A before thread A's first revert preview returns.
      await mounted.router.navigate({
        to: "/$environmentId/$threadId",
        params: {
          environmentId: LOCAL_ENVIRONMENT_ID,
          threadId: secondThreadId,
        },
      });
      await waitForURL(
        mounted.router,
        (path) => path === serverThreadPath(secondThreadId),
        "Route should switch to thread B.",
      );
      await mounted.router.navigate({
        to: "/$environmentId/$threadId",
        params: {
          environmentId: LOCAL_ENVIRONMENT_ID,
          threadId: THREAD_ID,
        },
      });
      await waitForURL(
        mounted.router,
        (path) => path === serverThreadPath(THREAD_ID),
        "Route should switch back to thread A.",
      );

      // Even after returning to thread A, the stale preview from the earlier visit must not open.
      resolveRevertPlan(revertPlanPayload);
      await waitForLayout();
      expect(isRevertDialogOpen()).toBe(false);

      // Open the dialog on thread A, then switch to thread B: the open dialog must close.
      const revertButtonAgain = await waitForElement(
        () =>
          document.querySelector<HTMLButtonElement>('button[aria-label="Revert to this message"]'),
        "Revert affordance should render after returning to thread A.",
      );
      revertButtonAgain.click();

      await waitForElement(
        () =>
          Array.from(document.querySelectorAll('[role="alertdialog"], [role="dialog"]')).find(
            (element) => element.textContent?.includes("Revert this thread back to its start?"),
          ) ?? null,
        "Revert dialog should open on thread A.",
      );

      await mounted.router.navigate({
        to: "/$environmentId/$threadId",
        params: {
          environmentId: LOCAL_ENVIRONMENT_ID,
          threadId: secondThreadId,
        },
      });
      await waitForURL(
        mounted.router,
        (path) => path === serverThreadPath(secondThreadId),
        "Route should switch to thread B.",
      );

      await vi.waitFor(
        () => {
          expect(isRevertDialogOpen()).toBe(false);
        },
        { timeout: 8_000, interval: 16 },
      );

      // Return to thread A, confirm revert, then switch to thread B while revert is in flight:
      // thread B's composer must stay untouched while thread A receives its restored prompt.
      await mounted.router.navigate({
        to: "/$environmentId/$threadId",
        params: {
          environmentId: LOCAL_ENVIRONMENT_ID,
          threadId: THREAD_ID,
        },
      });
      await waitForURL(
        mounted.router,
        (path) => path === serverThreadPath(THREAD_ID),
        "Route should return to thread A.",
      );
      (
        await waitForElement(
          () =>
            document.querySelector<HTMLButtonElement>(
              'button[aria-label="Revert to this message"]',
            ),
          "Revert affordance should render on thread A.",
        )
      ).click();
      const confirmButton = await waitForButtonByText("Revert");
      confirmButton.click();

      await vi.waitFor(
        () => {
          expect(
            wsRequests.filter(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                (request as { type?: string }).type === "thread.checkpoint.revert-files",
            ),
          ).toHaveLength(1);
        },
        { timeout: 8_000, interval: 16 },
      );

      await mounted.router.navigate({
        to: "/$environmentId/$threadId",
        params: {
          environmentId: LOCAL_ENVIRONMENT_ID,
          threadId: secondThreadId,
        },
      });
      await waitForURL(
        mounted.router,
        (path) => path === serverThreadPath(secondThreadId),
        "Route should switch to thread B during in-flight revert.",
      );
      useComposerDraftStore.getState().setPrompt(secondThreadRef, "Draft in B");

      resolveRevertDispatch({ sequence: fixture.snapshot.snapshotSequence + 1 });
      await vi.waitFor(
        () => {
          expect(useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]?.prompt).toBe(
            "show changed files",
          );
        },
        { timeout: 8_000, interval: 16 },
      );

      expect(useComposerDraftStore.getState().draftsByThreadKey[secondThreadKey]?.prompt).toBe(
        "Draft in B",
      );
      const revertCommands = wsRequests.filter(
        (request) =>
          request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          (request as { type?: string }).type === "thread.checkpoint.revert-files",
      ) as Array<{ threadId?: string }>;
      expect(revertCommands).toHaveLength(1);
      expect(revertCommands[0]).toMatchObject({
        threadId: THREAD_ID,
        workspaceRestoreConfirmed: false,
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens a new terminal tab in the thread's worktree, with that worktree's environment", async () => {
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-terminal-worktree-target" as MessageId,
      targetText: "terminal follows the worktree",
    });
    const targetThread = snapshot.threads.find((thread) => thread.id === THREAD_ID);
    if (targetThread) {
      Object.assign(targetThread, {
        branch: "feature/branch",
        worktreePath: "/repo/worktrees/feature-branch",
      });
    }

    // Opened the way a person opens it, so its first tab is one to make.
    useTerminalStateStore.getState().setTerminalOpen(THREAD_REF, true);

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
    });

    try {
      await vi.waitFor(
        () => {
          const openRequest = wsRequests.find(
            (request) => request._tag === WS_METHODS.terminalOpen,
          ) as
            | {
                _tag: string;
                cwd?: string;
                worktreePath?: string | null;
                attach?: boolean;
                env?: Record<string, string>;
              }
            | undefined;
          expect(openRequest).toMatchObject({
            _tag: WS_METHODS.terminalOpen,
            cwd: "/repo/worktrees/feature-branch",
            worktreePath: "/repo/worktrees/feature-branch",
            env: {
              THREADLINES_PROJECT_ROOT: "/repo/project",
              THREADLINES_WORKTREE_PATH: "/repo/worktrees/feature-branch",
            },
          });
          // A tab the server doesn't list yet is made, not attached to.
          expect(openRequest?.attach).toBeUndefined();
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("fetches an older turn's steps as it scrolls near the screen", async () => {
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-step-history" as MessageId,
      targetText: "step history target",
    });
    const thread = snapshot.threads[0]!;
    // Each reply is its own turn, and the newest turn fills the live window,
    // so every older turn arrives without its steps.
    const messages = thread.messages.map((message, index) =>
      message.role === "assistant"
        ? { ...message, turnId: `turn-${(index - 1) / 2}` as TurnId }
        : message,
    );
    const newestAt = messages.at(-1)!.createdAt;
    const windowRows = Array.from({ length: MAX_THREAD_ACTIVITIES }, (_, index) => ({
      id: EventId.make(`window-${index}`),
      tone: "info" as const,
      kind: "context-window.updated",
      summary: "Context window updated",
      payload: { usedTokens: 1_000, maxTokens: 100_000 },
      turnId: "turn-21" as TurnId,
      sequence: index + 1,
      createdAt: newestAt,
    }));
    /** What the steps on screen say, once the turns that folded them are open. */
    const stepText = () => {
      document
        .querySelectorAll<HTMLElement>('[data-feed-toggle][aria-expanded="false"]')
        .forEach((toggle) => toggle.click());
      return Array.from(document.querySelectorAll('[data-activity-group="true"]'))
        .map((group) => group.textContent ?? "")
        .join("\n");
    };
    const requestedTurnIds = () =>
      wsRequests
        .filter((request) => request._tag === ORCHESTRATION_WS_METHODS.getTurnActivities)
        .map((request) => request.turnId);

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: [{ ...thread, messages, activities: windowRows }],
      },
      resolveRpc: (body) => {
        if (body._tag !== ORCHESTRATION_WS_METHODS.getTurnActivities) {
          return undefined;
        }
        const turnId = body.turnId as TurnId;
        const reply = messages.find((message) => message.turnId === turnId)!;
        return {
          activities: [
            {
              id: EventId.make(`command-${turnId}`),
              tone: "tool",
              kind: "tool.completed",
              summary: "Ran command",
              payload: {
                itemType: "command_execution",
                toolCallId: `call-${turnId}`,
                title: "Ran command",
                detail: `rm -rf .scratch-${turnId}`,
              },
              turnId,
              createdAt: new Date(Date.parse(reply.createdAt) - 1_000).toISOString(),
            },
          ],
        };
      },
    });

    try {
      // At the bottom, the turns on screen fetch their steps; the first does not.
      await vi.waitFor(
        () => {
          expect(requestedTurnIds()).toContain("turn-20");
          expect(stepText()).toContain(".scratch-turn-20");
        },
        { timeout: 8_000, interval: 16 },
      );
      expect(requestedTurnIds()).not.toContain("turn-0");

      const messagesList = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-chat-messages-list="true"]'),
        "Unable to find messages list.",
      );
      await vi.waitFor(
        () => {
          messagesList.scrollTop = 0;
          messagesList.dispatchEvent(new Event("scroll", { bubbles: true }));
          expect(requestedTurnIds()).toContain("turn-0");
          expect(stepText()).toContain(".scratch-turn-0");
        },
        { timeout: 8_000, interval: 50 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens the project in an editor from the crumb menu with the keyboard", async () => {
    setDraftThreadWithoutWorktree();

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          availableEditors: ["kiro"],
        };
      },
    });

    try {
      await waitForServerConfigToApply();
      // Keyboard path: focus the crumb, open its menu, and take the first item.
      const trigger = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[aria-label$=", project options"]'),
        "Unable to find the project crumb menu.",
      );
      trigger.focus();
      await userEvent.keyboard("{Enter}");
      await expect.element(page.getByRole("menuitem", { name: "Open in Kiro" })).toBeVisible();
      // Enter goes to whatever has focus: wait for the menu to put it on its
      // first item, so a busy machine can't send the key back to the crumb.
      await vi.waitFor(() => expect(document.activeElement?.textContent).toContain("Open in Kiro"));
      await userEvent.keyboard("{Enter}");

      await vi.waitFor(
        () => {
          const openRequest = wsRequests.find(
            (request) => request._tag === WS_METHODS.shellOpenInEditor,
          );
          expect(
            openRequest,
            `focus on ${document.activeElement?.tagName} "${document.activeElement?.textContent?.slice(0, 30)}", menu ${document.querySelector('[role="menu"]') ? "open" : "closed"}`,
          ).toMatchObject({
            _tag: WS_METHODS.shellOpenInEditor,
            cwd: "/repo/project",
            editor: "kiro",
          });
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens a worktree thread's worktree, and the main project from its side menu", async () => {
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-crumb-worktree-target" as MessageId,
      targetText: "crumb menu follows the worktree",
    });
    const targetThread = snapshot.threads.find((thread) => thread.id === THREAD_ID);
    if (targetThread) {
      Object.assign(targetThread, {
        branch: "feature/branch",
        worktreePath: "/repo/worktrees/feature-branch",
      });
    }

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          availableEditors: ["vscode"],
        };
      },
    });
    const openedFolders = () =>
      wsRequests
        .filter((request) => request._tag === WS_METHODS.shellOpenInEditor)
        .map((request) => (request as { cwd?: string }).cwd);

    try {
      await waitForServerConfigToApply();
      await openProjectMenu();
      await page
        .getByRole("group", { name: "Worktree feature/branch" })
        .getByRole("menuitem", { name: "Open in VS Code" })
        .click();
      await vi.waitFor(() => expect(openedFolders()).toEqual(["/repo/worktrees/feature-branch"]), {
        timeout: 8_000,
        interval: 16,
      });

      await openProjectMenu();
      await page.getByRole("menuitem", { name: "Main project" }).click();
      await page
        .getByRole("group", { name: "/repo/project" })
        .getByRole("menuitem", { name: "Open in VS Code" })
        .click();
      await vi.waitFor(
        () => expect(openedFolders()).toEqual(["/repo/worktrees/feature-branch", "/repo/project"]),
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("selects the file manager as the sticky open target without opening it immediately", async () => {
    setDraftThreadWithoutWorktree();
    // The file manager is named after the computer that opens it, and the
    // harness's primary computer is a Mac, whatever runs the test.
    const fileManagerName = "Finder";

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          availableEditors: ["cursor", "file-manager"],
          keybindings: [OPEN_FAVORITE_EDITOR_KEYBINDING],
        };
      },
    });

    try {
      await waitForServerConfigToApply();
      await openDefaultEditorSubmenu();
      await page.getByRole("menuitemradio", { name: fileManagerName }).click();

      await vi.waitFor(() => {
        expect(localStorage.getItem("threadlines:last-editor")).toBe(
          JSON.stringify("file-manager"),
        );
      });
      // Picking a default only changes what the shortcut opens.
      expect(wsRequests.some((request) => request._tag === WS_METHODS.shellOpenInEditor)).toBe(
        false,
      );

      await pressOpenFavoriteEditorShortcut();

      await vi.waitFor(
        () => {
          const openRequest = wsRequests.find(
            (request) => request._tag === WS_METHODS.shellOpenInEditor,
          );
          expect(openRequest).toMatchObject({
            _tag: WS_METHODS.shellOpenInEditor,
            cwd: "/repo/project",
            editor: "file-manager",
          });
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("falls back to the first installed editor when the stored favorite is unavailable", async () => {
    localStorage.setItem("threadlines:last-editor", JSON.stringify("vscodium"));
    setDraftThreadWithoutWorktree();

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          availableEditors: ["vscode-insiders"],
          keybindings: [OPEN_FAVORITE_EDITOR_KEYBINDING],
        };
      },
    });

    try {
      await waitForServerConfigToApply();
      // The unavailable stored favorite falls back to the first installed
      // editor as the open-favorite shortcut's target.
      await pressOpenFavoriteEditorShortcut();

      await vi.waitFor(
        () => {
          const openRequest = wsRequests.find(
            (request) => request._tag === WS_METHODS.shellOpenInEditor,
          );
          expect(openRequest).toMatchObject({
            _tag: WS_METHODS.shellOpenInEditor,
            cwd: "/repo/project",
            editor: "vscode-insiders",
          });
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps the open-favorite shortcut working on a phone, where the crumb is hidden", async () => {
    setDraftThreadWithoutWorktree();

    const mounted = await mountChatView({
      viewport: PHONE_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          availableEditors: ["vscode"],
          keybindings: [OPEN_FAVORITE_EDITOR_KEYBINDING],
        };
      },
    });

    try {
      await waitForServerConfigToApply();
      const trigger = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[aria-label$=", project options"]'),
        "Unable to find the project crumb menu.",
      );
      expect(trigger.checkVisibility()).toBe(false);

      await pressOpenFavoriteEditorShortcut();

      await vi.waitFor(
        () => {
          const openRequest = wsRequests.find(
            (request) => request._tag === WS_METHODS.shellOpenInEditor,
          );
          expect(openRequest).toMatchObject({
            _tag: WS_METHODS.shellOpenInEditor,
            cwd: "/repo/project",
            editor: "vscode",
          });
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("runs project scripts from local draft threads at the project cwd", async () => {
    useComposerDraftStore.setState({
      draftThreadsByThreadKey: {
        [THREAD_KEY]: {
          threadId: THREAD_ID,
          environmentId: LOCAL_ENVIRONMENT_ID,
          projectId: PROJECT_ID,
          logicalProjectKey: PROJECT_DRAFT_KEY,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          envMode: "local",
        },
      },
      logicalProjectDraftThreadKeyByLogicalProjectKey: {
        [PROJECT_DRAFT_KEY]: THREAD_KEY,
      },
    });

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: withProjectScripts(createDraftOnlySnapshot(), [
        {
          id: "lint",
          name: "Lint",
          command: "bun run lint",
          icon: "lint",
          runOnWorktreeCreate: false,
        },
      ]),
    });

    try {
      await page.getByRole("button", { name: "Run Lint" }).click();

      await vi.waitFor(
        () => {
          const openRequest = wsRequests.find(
            (request) => request._tag === WS_METHODS.terminalOpen,
          );
          expect(openRequest).toMatchObject({
            _tag: WS_METHODS.terminalOpen,
            threadId: THREAD_ID,
            // The thread's unused first tab before a new one.
            reuseTerminalIds: ["default"],
            cwd: "/repo/project",
            env: {
              THREADLINES_PROJECT_ROOT: "/repo/project",
            },
          });
        },
        { timeout: 8_000, interval: 16 },
      );

      await vi.waitFor(
        () => {
          const writeRequest = wsRequests.find(
            (request) => request._tag === WS_METHODS.terminalWrite,
          );
          // Typed into the tab the server picked.
          expect(writeRequest).toMatchObject({
            _tag: WS_METHODS.terminalWrite,
            threadId: THREAD_ID,
            terminalId: "default",
            data: "bun run lint\r",
            origin: "script",
          });
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("lets the server own setup after preparing a pull request worktree thread", async () => {
    useComposerDraftStore.setState({
      draftThreadsByThreadKey: {
        [THREAD_KEY]: {
          threadId: THREAD_ID,
          environmentId: LOCAL_ENVIRONMENT_ID,
          projectId: PROJECT_ID,
          logicalProjectKey: PROJECT_DRAFT_KEY,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          envMode: "local",
        },
      },
      logicalProjectDraftThreadKeyByLogicalProjectKey: {
        [PROJECT_DRAFT_KEY]: THREAD_KEY,
      },
    });

    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: withProjectScripts(createDraftOnlySnapshot(), [
        {
          id: "setup",
          name: "Setup",
          command: "bun install",
          icon: "configure",
          runOnWorktreeCreate: true,
        },
      ]),
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.gitResolvePullRequest) {
          return {
            pullRequest: {
              number: 1359,
              title: "Add thread archiving and settings navigation",
              url: "https://github.com/pingdotgg/t3code/pull/1359",
              baseBranch: "main",
              headBranch: "archive-settings-overhaul",
              state: "open",
            },
          };
        }
        if (body._tag === WS_METHODS.gitPreparePullRequestThread) {
          return {
            pullRequest: {
              number: 1359,
              title: "Add thread archiving and settings navigation",
              url: "https://github.com/pingdotgg/t3code/pull/1359",
              baseBranch: "main",
              headBranch: "archive-settings-overhaul",
              state: "open",
            },
            branch: "archive-settings-overhaul",
            worktreePath: "/repo/worktrees/pr-1359",
          };
        }
        return undefined;
      },
    });

    try {
      const branchButton = await waitForElement(
        () =>
          Array.from(document.querySelectorAll("button")).find(
            (button) => button.textContent?.trim() === "main",
          ) as HTMLButtonElement | null,
        "Unable to find branch selector button.",
      );
      branchButton.click();

      const branchInput = await waitForElement(
        () => document.querySelector<HTMLInputElement>('input[placeholder="Search refs..."]'),
        "Unable to find ref search input.",
      );
      branchInput.focus();
      await page.getByPlaceholder("Search refs...").fill("1359");

      const checkoutItem = await waitForElement(
        () =>
          Array.from(document.querySelectorAll("span")).find(
            (element) => element.textContent?.trim() === "Checkout pull request",
          ) as HTMLSpanElement | null,
        "Unable to find checkout pull request option.",
      );
      checkoutItem.click();

      // PullRequestThreadDialog disables "Worktree" until the debounced PR
      // lookup resolves; wait for it to enable before clicking.
      const worktreeButton = page.getByRole("button", { name: "Worktree" });
      await expect.element(worktreeButton).toBeEnabled();
      await worktreeButton.click();

      await vi.waitFor(
        () => {
          const prepareRequest = wsRequests.find(
            (request) => request._tag === WS_METHODS.gitPreparePullRequestThread,
          );
          expect(prepareRequest).toMatchObject({
            _tag: WS_METHODS.gitPreparePullRequestThread,
            cwd: "/repo/project",
            reference: "1359",
            mode: "worktree",
          });
          // The server starts the setup script under this id, so the draft the
          // user lands in has to be that same thread, on the new worktree.
          const setupThreadId = prepareRequest?.threadId;
          expect(setupThreadId).toEqual(expect.any(String));
          const drafts = Object.values(useComposerDraftStore.getState().draftThreadsByThreadKey);
          expect(drafts.find((draft) => draft.threadId === setupThreadId)).toMatchObject({
            worktreePath: "/repo/worktrees/pr-1359",
            branch: "archive-settings-overhaul",
          });
        },
        { timeout: 8_000, interval: 16 },
      );

      expect(
        wsRequests.some(
          (request) =>
            request._tag === WS_METHODS.terminalWrite && request.data === "bun install\r",
        ),
      ).toBe(false);
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens the terminal drawer on a phone viewport when Put in terminal is tapped", async () => {
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-phone-put-in-terminal" as MessageId,
      targetText: "please ask me to log in",
    });
    const targetThread = snapshot.threads.find((thread) => thread.id === THREAD_ID);
    if (targetThread) {
      const lastMessage = targetThread.messages.at(-1);
      const afterLastMessage = new Date(
        Date.parse(lastMessage?.createdAt ?? NOW_ISO) + 5_000,
      ).toISOString();
      Object.assign(targetThread, {
        messages: targetThread.messages.slice(-2),
        commandRequests: [
          {
            requestId: CommandRequestId.make("req-phone-put-in-terminal"),
            turnId: "turn-user-1" as TurnId,
            participantId: null,
            command: "gh auth login --web",
            reason: "Sign in to GitHub in your terminal.",
            dialect: "posix",
            dismissedAt: null,
            createdAt: afterLastMessage,
            updatedAt: afterLastMessage,
          },
        ],
      });
    }

    let insertCols: unknown;
    let drawerCols: unknown;
    const mounted = await mountChatView({
      viewport: PHONE_VIEWPORT,
      snapshot,
      configureFixture: (nextFixture) => {
        withPrimaryCapabilities(nextFixture, {
          commandRuns: true,
          followsInsertedCommands: true,
          terminalTabLists: true,
        });
      },
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.terminalOpen) drawerCols = body.cols;
        if (body._tag === WS_METHODS.commandRunsStart) {
          insertCols = body.cols;
          const pickedTerminalId =
            typeof body.terminalId === "string" ? body.terminalId : "terminal-phone-insert";
          // Simulate the server's tab list arriving before the unary RPC reply.
          useTerminalStateStore.getState().applyTerminalTabs(THREAD_REF, [
            {
              terminalId: pickedTerminalId,
              number: 1,
              cwd: "/repo/project",
              status: "running",
              exitCode: null,
              exitSignal: null,
              createdAt: NOW_ISO,
            },
          ]);
          return { terminalId: pickedTerminalId };
        }
        return undefined;
      },
    });

    try {
      const putButton = page.getByRole("button", { name: "Put in terminal" });
      await expect.element(putButton).toBeVisible();
      await putButton.click();

      await vi.waitFor(
        () => {
          const drawer = document.querySelector<HTMLElement>(".thread-terminal-drawer");
          expect(drawer).not.toBeNull();
          expect(drawer!.getBoundingClientRect().height).toBeGreaterThan(200);
          expect(
            useTerminalStateStore.getState().terminalStateByThreadKey[THREAD_KEY]?.terminalOpen,
          ).toBe(true);
          expect(drawerCols).toBeTypeOf("number");
        },
        { timeout: 8_000, interval: 16 },
      );
      // The command was typed at the width the drawer shows it at. At any other
      // width, the shell draws a wrapped command twice once the drawer opens.
      expect(insertCols).toBe(drawerCols);
      expect(insertCols).toBeLessThan(120);
    } finally {
      await mounted.cleanup();
    }
  });
});
