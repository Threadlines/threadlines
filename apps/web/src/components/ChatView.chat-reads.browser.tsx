import "../index.css";

import {
  ChatReadError,
  type ChatReadRequest,
  type ChatReadRequestChat,
  ChatReadRequestId,
  type ChatReadsSnapshot,
  type EnvironmentApi,
  EnvironmentId,
  type MessageId,
  ORCHESTRATION_WS_METHODS,
  OrchestrationGetSnapshotError,
  ThreadId,
} from "@threadlines/contracts";
import { chatHref } from "@threadlines/shared/chatReads";
import * as Effect from "effect/Effect";
import { page } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../environmentApi";
import {
  __setChatReadsClientForTests,
  type ChatReadsClient,
  receiveChatReads,
} from "../environments/chatReads/chatReads";

import {
  addThreadToSnapshot,
  createSnapshotForTargetUser,
  FLEET_OFFLINE_ENVIRONMENT_ID,
  FLEET_REMOTE_ENVIRONMENT_ID,
  LOCAL_ENVIRONMENT_ID,
  mountChatView,
  NOW_ISO,
  registerChatViewSuiteHooks,
  saveFleetComputers,
  THREAD_ID,
  waitForServerConfigToApply,
  waitForURL,
  WIDE_FOOTER_VIEWPORT,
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

const chat = (id: string, title: string, project: string | null): ChatReadRequestChat => ({
  threadId: ThreadId.make(id),
  title,
  project,
  lastActivityAt: NOW_ISO,
  suggested: true,
});

function readRequest(id: string, overrides: Partial<ChatReadRequest> = {}): ChatReadRequest {
  return {
    requestId: ChatReadRequestId.make(id),
    from: null,
    askerThreadId: THREAD_ID,
    askerThreadTitle: "Release notes",
    agentName: "Codex",
    providerName: "OpenAI",
    purposes: [{ kind: "search", query: "installer signing" }],
    chatCount: 3,
    createdAt: NOW_ISO,
    expiresAt: NOW_ISO,
    ...overrides,
  };
}

const requestsOnly = (requests: readonly ChatReadRequest[]): ChatReadsSnapshot => ({
  requests,
  grants: [],
  waiting: [],
});

/** Stands in for a computer's server. */
function fakeChatReads(chats: readonly ChatReadRequestChat[]) {
  const client = {
    subscribe: vi.fn<ChatReadsClient["subscribe"]>(() => () => undefined),
    chats: vi.fn<ChatReadsClient["chats"]>(async () => ({ chats })),
    respond: vi.fn<ChatReadsClient["respond"]>(async () => undefined),
    revoke: vi.fn<ChatReadsClient["revoke"]>(async () => undefined),
    nudge: vi.fn<ChatReadsClient["nudge"]>(async () => undefined),
  };
  return client satisfies ChatReadsClient;
}

const snapshotOf = (name: string) =>
  createSnapshotForTargetUser({
    targetMessageId: `msg-user-${name}` as MessageId,
    targetText: name,
  });

describe("agents reading the user's other chats", () => {
  registerChatViewSuiteHooks();

  it("sends each computer the ticked chats, and keeps the one that refused with its reason", async () => {
    const here = fakeChatReads([
      chat("app-1", "Fix the installer", "app"),
      chat("app-2", "Sign the build", "app"),
      chat("talk-1", "Dinner ideas", null),
    ]);
    const windows = fakeChatReads([chat("win-1", "Windows signing", "app")]);
    const refusal = "A browser can't allow this. Allow it from the Threadlines desktop app.";
    windows.respond.mockRejectedValueOnce(new ChatReadError({ detail: refusal }));
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: snapshotOf("chat reads"),
    });
    try {
      await waitForServerConfigToApply();
      await saveFleetComputers([
        {
          environmentId: FLEET_REMOTE_ENVIRONMENT_ID,
          label: "Windows PC",
          os: "windows",
          state: "connected",
        },
      ]);
      __setChatReadsClientForTests(LOCAL_ENVIRONMENT_ID, here);
      __setChatReadsClientForTests(FLEET_REMOTE_ENVIRONMENT_ID, windows);
      const onWindows = readRequest("on-windows", {
        chatCount: 1,
        from: { deviceId: "device-here", environmentId: LOCAL_ENVIRONMENT_ID, label: "Mac" },
      });
      receiveChatReads(LOCAL_ENVIRONMENT_ID, requestsOnly([readRequest("here")]));
      receiveChatReads(FLEET_REMOTE_ENVIRONMENT_ID, requestsOnly([onWindows]));

      const card = page.getByTestId("chat-read-card");
      await expect.element(card).toMatchTextContent("Codex wants to read your other chats");
      await expect.element(card).toMatchTextContent('To search for "installer signing"');
      await expect.element(card).toMatchTextContent("What it reads goes to OpenAI.");
      const allow = page.getByTestId("chat-read-allow");
      await expect.element(allow).toMatchTextContent("Allow 4 chats");

      // One chat off by itself, one with its whole group.
      await card.getByRole("checkbox", { name: "Sign the build" }).click();
      await card.getByRole("checkbox", { name: "All of General Chats" }).click();
      await expect.element(allow).toMatchTextContent("Allow 2 chats");

      // A chat joins: the ticks stay, and the new one waits for the user.
      const joined = chat("app-3", "Notarize it", "app");
      here.chats.mockImplementation(async () => ({
        chats: [
          joined,
          chat("app-1", "Fix the installer", "app"),
          chat("app-2", "Sign the build", "app"),
          chat("talk-1", "Dinner ideas", null),
        ],
      }));
      receiveChatReads(LOCAL_ENVIRONMENT_ID, requestsOnly([readRequest("here", { chatCount: 4 })]));
      await expect.element(card.getByRole("checkbox", { name: "Notarize it" })).not.toBeChecked();
      await expect.element(allow).toMatchTextContent("Allow 2 chats");

      await allow.click();
      await expect.element(card).toMatchTextContent(refusal);
      expect(here.respond.mock.calls).toEqual([
        [
          {
            requestId: "here",
            seenIds: ["app-3", "app-1", "app-2", "talk-1"],
            allowedIds: ["app-1"],
          },
        ],
      ]);
      expect(windows.respond.mock.calls).toEqual([
        [{ requestId: "on-windows", seenIds: ["win-1"], allowedIds: ["win-1"] }],
      ]);
      expect(here.nudge).not.toHaveBeenCalled();

      // Only Windows PC's is left. Declining it works, and this computer hears.
      await expect.element(card).toMatchTextContent("Codex wants to read your chats on Windows PC");
      await card.getByRole("button", { name: "Don't allow" }).click();
      await vi.waitFor(() => {
        expect(windows.respond).toHaveBeenLastCalledWith({
          requestId: "on-windows",
          seenIds: ["win-1"],
          allowedIds: [],
        });
        expect(here.nudge).toHaveBeenCalledWith({ threadId: THREAD_ID });
      });
      await expect.element(card).not.toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("says how many ticked chats the filter hides, and unticks only those", async () => {
    const here = fakeChatReads(
      Array.from({ length: 13 }, (_, index) =>
        chat(`app-${index}`, `Release step ${index}`, "app"),
      ),
    );
    const windows = fakeChatReads([chat("win-1", "Windows signing", "app")]);
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: snapshotOf("chat reads hidden by the filter"),
    });
    try {
      await waitForServerConfigToApply();
      __setChatReadsClientForTests(LOCAL_ENVIRONMENT_ID, here);
      __setChatReadsClientForTests(FLEET_REMOTE_ENVIRONMENT_ID, windows);
      receiveChatReads(LOCAL_ENVIRONMENT_ID, requestsOnly([readRequest("hidden-here")]));
      receiveChatReads(
        FLEET_REMOTE_ENVIRONMENT_ID,
        requestsOnly([
          readRequest("hidden-on-windows", {
            from: { deviceId: "device-here", environmentId: LOCAL_ENVIRONMENT_ID, label: "Mac" },
          }),
        ]),
      );
      const card = page.getByTestId("chat-read-card");
      const allow = page.getByTestId("chat-read-allow");
      await expect.element(allow).toMatchTextContent("Allow 14 chats");
      await expect.element(card).not.toMatchTextContent("hidden by this filter");

      await card.getByRole("searchbox", { name: "Filter chats" }).fill("step 7");
      await expect.element(card).toMatchTextContent("13 selected chats are hidden by this filter.");
      await card.getByRole("button", { name: "Unselect hidden chats" }).click();
      await expect.element(card).not.toMatchTextContent("hidden by this filter");
      await expect.element(allow).toMatchTextContent("Allow 1 chat");

      await allow.click();
      await vi.waitFor(() => {
        expect(here.respond.mock.calls[0]?.[0].allowedIds).toEqual(["app-7"]);
        expect(windows.respond.mock.calls[0]?.[0].allowedIds).toEqual([]);
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows chats that join while the list is filtered, before they can be allowed", async () => {
    const many = Array.from({ length: 13 }, (_, index) =>
      chat(`app-${index}`, `Release step ${index}`, "app"),
    );
    const here = fakeChatReads(many);
    const windows = fakeChatReads([chat("win-1", "Windows signing", "app")]);
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: snapshotOf("chat reads filtered"),
    });
    try {
      await waitForServerConfigToApply();
      __setChatReadsClientForTests(LOCAL_ENVIRONMENT_ID, here);
      __setChatReadsClientForTests(FLEET_REMOTE_ENVIRONMENT_ID, windows);
      receiveChatReads(LOCAL_ENVIRONMENT_ID, requestsOnly([readRequest("many")]));
      const card = page.getByTestId("chat-read-card");
      const filter = card.getByRole("searchbox", { name: "Filter chats" });
      await filter.fill("step 7");
      await expect.element(card.getByRole("checkbox", { name: "Release step 7" })).toBeVisible();
      await expect
        .element(card.getByRole("checkbox", { name: "Release step 3" }))
        .not.toBeInTheDocument();

      receiveChatReads(
        FLEET_REMOTE_ENVIRONMENT_ID,
        requestsOnly([
          readRequest("joined", {
            from: { deviceId: "device-here", environmentId: LOCAL_ENVIRONMENT_ID, label: "Mac" },
          }),
        ]),
      );
      const allow = page.getByTestId("chat-read-allow");
      await expect.element(allow).toMatchTextContent("Allow 14 chats");
      await expect.element(filter).toHaveValue("");

      // Windows refuses. What is left is too short to filter, so all of it shows.
      windows.respond.mockRejectedValueOnce(new ChatReadError({ detail: "Not from a browser." }));
      await filter.fill("step 7");
      await allow.click();
      await expect.element(card).toMatchTextContent("Not from a browser.");
      await expect.element(card).not.toMatchTextContent("No chats match.");
      await expect.element(allow).toMatchTextContent("Allow 1 chat");
    } finally {
      await mounted.cleanup();
    }
  });

  it("says where to allow a request this app can't reach", async () => {
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: snapshotOf("waiting elsewhere"),
    });
    try {
      await waitForServerConfigToApply();
      receiveChatReads(LOCAL_ENVIRONMENT_ID, {
        requests: [],
        grants: [],
        waiting: [
          {
            threadId: THREAD_ID,
            requestId: ChatReadRequestId.make("on-studio"),
            environmentId: EnvironmentId.make("environment-studio"),
            computer: "Studio",
          },
        ],
      });
      await expect
        .element(page.getByTestId("chat-read-elsewhere"))
        .toMatchTextContent("Open Threadlines on Studio to allow chats there.");
      await expect.element(page.getByTestId("chat-read-allow")).not.toBeInTheDocument();
      await expect
        .element(page.getByTestId(`thread-row-${THREAD_ID}`))
        .toMatchTextContent("approval");
    } finally {
      await mounted.cleanup();
    }
  });

  it("marks the asking chat in the inbox, and opens a request whose chat isn't listed", async () => {
    const here = fakeChatReads([chat("app-1", "Fix the installer", "app")]);
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: snapshotOf("chat read inbox"),
    });
    try {
      await waitForServerConfigToApply();
      __setChatReadsClientForTests(LOCAL_ENVIRONMENT_ID, here);
      receiveChatReads(
        LOCAL_ENVIRONMENT_ID,
        requestsOnly([
          readRequest("here"),
          readRequest("from-studio", {
            agentName: "Claude",
            chatCount: 1,
            askerThreadId: ThreadId.make("studio-chat"),
            from: { deviceId: "device-studio", environmentId: null, label: "Studio" },
          }),
        ]),
      );
      await expect
        .element(page.getByTestId(`thread-row-${THREAD_ID}`))
        .toMatchTextContent("approval");
      const row = page.getByTestId("chat-read-request-from-studio");
      await expect.element(row).toMatchTextContent('Asked in "Release notes" on Studio');
      await expect.element(page.getByTestId("chat-read-request-here")).not.toBeInTheDocument();
      await row.click();
      const dialog = page.getByRole("dialog", { name: "Agent request" });
      await dialog.getByRole("button", { name: "Allow 1 chat" }).click();
      await vi.waitFor(() => {
        expect(here.respond).toHaveBeenCalledWith({
          requestId: "from-studio",
          seenIds: ["app-1"],
          allowedIds: ["app-1"],
        });
      });
      await expect.element(row).not.toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens a chat link here or in the archive, and says when it can't", async () => {
    const linked = "thread-linked" as ThreadId;
    const archived = "thread-archived" as ThreadId;
    const link = (title: string, environmentId: string, threadId: string) =>
      `[${title}](${chatHref({ environmentId, threadId })})`;
    const base = addThreadToSnapshot(snapshotOf("chat links"), linked);
    const text = [
      link("Linked chat", LOCAL_ENVIRONMENT_ID, linked),
      link("Archived chat", LOCAL_ENVIRONMENT_ID, archived),
      link("Deleted chat", LOCAL_ENVIRONMENT_ID, "thread-deleted"),
      link("Studio chat", FLEET_OFFLINE_ENVIRONMENT_ID, "thread-studio"),
      link("Old Windows chat", FLEET_REMOTE_ENVIRONMENT_ID, "thread-windows"),
      "[Broken](threadlines-chat:nowhere)",
    ].join(", ");
    const opened = vi.spyOn(window, "open").mockReturnValue(null);
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: {
        ...base,
        threads: base.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                messages: [...thread.messages.slice(0, -1), { ...thread.messages.at(-1)!, text }],
              }
            : thread,
        ),
      },
      resolveRpc: (body) => {
        if (body._tag !== ORCHESTRATION_WS_METHODS.readArchivedThread) return undefined;
        if (body.threadId !== archived) {
          return Effect.fail(
            new OrchestrationGetSnapshotError({
              message: "This thread is no longer in the archive.",
              cause: body.threadId,
            }),
          );
        }
        return { messages: [{ ...base.threads[0]!.messages[0]!, text: "The archived words." }] };
      },
    });
    try {
      await waitForServerConfigToApply();
      await saveFleetComputers([
        {
          environmentId: FLEET_OFFLINE_ENVIRONMENT_ID,
          label: "Studio",
          os: "darwin",
          state: "disconnected",
        },
        {
          environmentId: FLEET_REMOTE_ENVIRONMENT_ID,
          label: "Windows PC",
          os: "windows",
          state: "connected",
        },
      ]);
      // Connected, and its chats haven't loaded yet.
      __setEnvironmentApiOverrideForTests(FLEET_REMOTE_ENVIRONMENT_ID, {
        orchestration: {
          readArchivedThread: async () => ({
            messages: [{ ...base.threads[0]!.messages[0]!, text: "The Windows words." }],
          }),
        },
      } as unknown as EnvironmentApi);
      const away = page.getByText("Studio chat");
      await expect.element(away).toBeVisible();
      const chip = document.querySelector<HTMLElement>('[data-chat-link="thread-studio"]')!;
      expect(chip.tagName).toBe("SPAN");
      expect(chip.getAttribute("aria-disabled")).toBe("true");
      // Words, not a link.
      expect(page.getByRole("link", { name: "Broken" }).query()).toBeNull();

      await page.getByRole("link", { name: "Deleted chat" }).click();
      await expect.element(page.getByText("Couldn't open this chat")).toBeVisible();
      await expect.element(page.getByText("It isn't on Local environment anymore.")).toBeVisible();

      await page.getByRole("link", { name: "Archived chat" }).click();
      const reader = page.getByRole("dialog", { name: "Archived thread" });
      await expect.element(reader.getByText("The archived words.")).toBeVisible();
      await reader.getByRole("button", { name: "Close" }).click();
      await expect.element(reader).not.toBeInTheDocument();

      await page.getByRole("link", { name: "Old Windows chat" }).click();
      await expect.element(reader.getByText("The Windows words.")).toBeVisible();
      await reader.getByRole("button", { name: "Close" }).click();
      await expect.element(reader).not.toBeInTheDocument();

      await page.getByRole("link", { name: "Linked chat" }).click();
      await waitForURL(
        mounted.router,
        (pathname) => pathname === `/${LOCAL_ENVIRONMENT_ID}/${linked}`,
        "The link should open the chat it names.",
      );
      expect(opened).not.toHaveBeenCalled();
    } finally {
      opened.mockRestore();
      __resetEnvironmentApiOverridesForTests();
      await mounted.cleanup();
    }
  });
});
