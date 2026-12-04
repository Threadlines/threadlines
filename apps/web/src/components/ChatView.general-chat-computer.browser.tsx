import { GENERAL_CHATS_PROJECT_ID, type MessageId, type ThreadId } from "@threadlines/contracts";
import { page } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { useComposerDraftStore } from "../composerDraftStore";
import { useStore } from "../store";
import {
  FLEET_REMOTE_ENVIRONMENT_ID,
  LOCAL_ENVIRONMENT_ID,
  NOW_ISO,
  WIDE_FOOTER_VIEWPORT,
  addThreadToSnapshot,
  createSnapshotForTargetUser,
  mountChatView,
  registerChatViewSuiteHooks,
  saveFleetComputers,
  waitForServerConfigToApply,
  waitForURL,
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

const SENT_CHAT_ID = "thread-general-chat-sent" as ThreadId;

/** Windows PC, linked, with its own General Chats and nothing in it yet. */
function linkWindowsPcWithGeneralChats(): void {
  useStore.setState((state) => {
    const local = state.environmentStateById[LOCAL_ENVIRONMENT_ID]!;
    const generalChats = local.projectById[GENERAL_CHATS_PROJECT_ID]!;
    return {
      environmentStateById: {
        ...state.environmentStateById,
        [FLEET_REMOTE_ENVIRONMENT_ID]: {
          ...local,
          projectIds: [GENERAL_CHATS_PROJECT_ID],
          projectById: {
            [GENERAL_CHATS_PROJECT_ID]: {
              ...generalChats,
              environmentId: FLEET_REMOTE_ENVIRONMENT_ID,
            },
          },
          threadIds: [],
          threadIdsByProjectId: {},
          sidebarThreadSummaryById: {},
          threadShellById: {},
          bootstrapComplete: true,
        },
      },
    };
  });
}

describe("ChatView (full app): which computer a general chat runs on", () => {
  registerChatViewSuiteHooks();

  it("says nothing with one computer, then lets a new chat pick its computer and names a sent chat's", async () => {
    const base = addThreadToSnapshot(
      createSnapshotForTargetUser({
        targetMessageId: "msg-user-general-chat-computer" as MessageId,
        targetText: "general chat computer",
      }),
      SENT_CHAT_ID,
    );
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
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
          thread.id === SENT_CHAT_ID
            ? { ...thread, projectId: GENERAL_CHATS_PROJECT_ID, title: "Sent chat" }
            : thread,
        ),
      },
    });

    try {
      await waitForServerConfigToApply();
      await page.getByTestId("rail-chats").click();
      await page.getByTestId("chats-list-new-chat").click();
      await waitForURL(
        mounted.router,
        (pathname) => pathname.startsWith("/draft/"),
        "New chat should open a draft.",
      );
      const draftId = mounted.router.state.location.pathname.split("/").at(-1)!;
      const draftEnvironment = () =>
        useComposerDraftStore.getState().draftThreadsByThreadKey[draftId]?.environmentId;
      expect(draftEnvironment()).toBe(LOCAL_ENVIRONMENT_ID);
      // One computer: nothing to choose and nothing to say.
      expect(document.querySelector('[data-testid="general-chat-runs-on"]')).toBeNull();

      await saveFleetComputers([
        {
          environmentId: FLEET_REMOTE_ENVIRONMENT_ID,
          label: "Windows PC",
          os: "windows",
          state: "connected",
        },
      ]);
      linkWindowsPcWithGeneralChats();

      const runsOn = page.getByTestId("general-chat-runs-on");
      await expect.element(runsOn).toHaveTextContent("Runs on This device.");
      await runsOn.getByRole("combobox", { name: "Run on" }).click();
      await page.getByRole("option", { name: "Windows PC" }).click();
      await vi.waitFor(() => {
        expect(draftEnvironment()).toBe(FLEET_REMOTE_ENVIRONMENT_ID);
      });
      await expect.element(runsOn).toHaveTextContent("Runs on Windows PC.");

      // A sent chat can't change computer: it names this one, without a picker.
      await mounted.router.navigate({ href: `/${LOCAL_ENVIRONMENT_ID}/${SENT_CHAT_ID}` });
      const sentRunsOn = page.getByTestId("general-chat-runs-on");
      await expect.element(sentRunsOn).toBeVisible();
      expect(sentRunsOn.getByRole("combobox").elements()).toHaveLength(0);
      await expect.element(sentRunsOn).toHaveTextContent("This device");
    } finally {
      await mounted.cleanup();
    }
  });
});
