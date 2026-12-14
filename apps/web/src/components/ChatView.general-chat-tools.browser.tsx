import {
  GENERAL_CHATS_PROJECT_ID,
  OrchestrationProposedPlanId,
  TurnId,
  type MessageId,
  type ThreadId,
} from "@threadlines/contracts";
import { page } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  LOCAL_ENVIRONMENT_ID,
  NOW_ISO,
  WIDE_FOOTER_VIEWPORT,
  addThreadToSnapshot,
  createSnapshotForTargetUser,
  mountChatView,
  registerChatViewSuiteHooks,
  waitForServerConfigToApply,
  waitForURL,
} from "./ChatView.browser-harness";

vi.mock("../lib/gitStatusState", () => ({
  getGitStatusSnapshot: () => ({ data: null, error: null, cause: null, isPending: false }),
  GIT_STATUS_STALE_MESSAGE: "Source control status isn't updating.",
  useGitStatus: () => ({ data: null, error: null, cause: null, isPending: false }),
  useGitStatuses: () => new Map(),
  rebuildGitStatusSubscription: () => undefined,
  refreshGitStatus: () => Promise.resolve(null),
  refreshLocalGitStatus: () => Promise.resolve(null),
  resetGitStatusStateForTests: () => undefined,
}));

const GENERAL_CHAT_ID = "thread-general-chat-tools" as ThreadId;

describe("ChatView (full app): general chat tools", () => {
  registerChatViewSuiteHooks();

  it("exposes browser panel, scratch folder controls, Media tab, and proposed plan view in a saved general chat", async () => {
    const planTurnId = TurnId.make("turn-general-plan-1");
    const base = addThreadToSnapshot(
      createSnapshotForTargetUser({
        targetMessageId: "msg-user-general-chat-tools" as MessageId,
        targetText: "general chat tools",
      }),
      GENERAL_CHAT_ID,
    );
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      initialPath: `/${LOCAL_ENVIRONMENT_ID}/${GENERAL_CHAT_ID}`,
      configureFixture: (f) => {
        f.serverConfig = {
          ...f.serverConfig,
          environment: {
            ...f.serverConfig.environment,
            capabilities: {
              ...f.serverConfig.environment.capabilities,
              browserRemotePreview: true,
            },
          },
        };
        f.welcome = {
          ...f.welcome,
          environment: {
            ...f.welcome.environment,
            capabilities: {
              ...f.welcome.environment.capabilities,
              browserRemotePreview: true,
            },
          },
        };
      },
      snapshot: {
        ...base,
        projects: [
          ...base.projects,
          {
            id: GENERAL_CHATS_PROJECT_ID,
            kind: "general-chat" as const,
            title: "General Chats",
            workspaceRoot: "/repo/general-chats",
            defaultModelSelection: null,
            scripts: [],
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        threads: base.threads.map((thread) =>
          thread.id === GENERAL_CHAT_ID
            ? {
                ...thread,
                projectId: GENERAL_CHATS_PROJECT_ID,
                title: "Prototype a chart",
                latestTurn: {
                  turnId: planTurnId,
                  state: "completed",
                  requestedAt: NOW_ISO,
                  startedAt: NOW_ISO,
                  completedAt: NOW_ISO,
                  assistantMessageId: null,
                },
                proposedPlans: [
                  {
                    id: OrchestrationProposedPlanId.make("plan-general-1"),
                    turnId: planTurnId,
                    planMarkdown: "# Chart plan\n\n1. Build the interactive mockup",
                    implementedAt: null,
                    implementationThreadId: null,
                    dismissedAt: null,
                    createdAt: NOW_ISO,
                    updatedAt: NOW_ISO,
                  },
                ],
              }
            : thread,
        ),
      },
    });

    try {
      await waitForServerConfigToApply();

      // Saved general chat gets scratch folder crumb menu, file browser, and browser panel toggle.
      await expect
        .element(page.getByRole("button", { name: "General chats, folder options" }))
        .toBeVisible();
      await expect.element(page.getByRole("button", { name: "Browse chat files" })).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Toggle browser preview" }))
        .toBeVisible();

      // Proposed plan popover offers View plan in general chats.
      const planTrigger = page.getByRole("button", { name: "Plan ready" });
      await expect.element(planTrigger).toBeVisible();
      await planTrigger.click();
      await expect.element(page.getByRole("button", { name: "View plan" })).toBeVisible();
      await page.getByRole("button", { name: "View plan" }).click();

      // Right panel opens on Media tab scoped to this general chat.
      await mounted.router.navigate({
        href: `/${LOCAL_ENVIRONMENT_ID}/${GENERAL_CHAT_ID}?media=1`,
      });
      await expect.element(page.getByText("This chat", { exact: true })).toBeVisible();
      expect(document.querySelector('[aria-label="Whose media to show"]')).toBeNull();

      // A fresh unsent general chat draft keeps folder and terminal controls unavailable until sent,
      // while still allowing the browser panel toggle.
      await page.getByTestId("chats-list-new-chat").click();
      await waitForURL(
        mounted.router,
        (pathname) => pathname.startsWith("/draft/"),
        "New chat should open a draft.",
      );
      await expect
        .element(page.getByRole("button", { name: "Toggle browser preview" }))
        .toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Toggle terminal drawer" }))
        .toBeDisabled();
      expect(
        document.querySelector('button[aria-label="General chats, folder options"]'),
      ).toBeNull();
      expect(document.querySelector('button[aria-label="Browse chat files"]')).toBeNull();
    } finally {
      await mounted.cleanup();
    }
  });
});
