import {
  EventId,
  type MessageId,
  ORCHESTRATION_WS_METHODS,
  OrchestrationDispatchCommandError,
  type OrchestrationReadModel,
  type ThreadId,
  type ThreadParticipantId,
  type TurnId,
  WS_METHODS,
} from "@threadlines/contracts";
import type { GettingStarted } from "@threadlines/contracts/settings";
import * as Effect from "effect/Effect";
import { page } from "vite-plus/test/browser";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { resetGettingStartedForTests, today } from "../gettingStarted";
import { getClientSettings, updateClientSettingsAndPersist } from "../hooks/useSettings";
import { resetLaunchVisitForTests } from "../launchVisit";
import { recordLastVisitedThreadRoute } from "../lastVisitedThreadRoute";
import { useRoomRecipientStore } from "../rooms";
import { getServerConfig, setServerConfigSnapshot } from "../rpc/serverState";
import {
  addThreadToSnapshot,
  CLAUDE_TEST_PROVIDER,
  createAssistantMessage,
  createDraftOnlySnapshot,
  createSnapshotForTargetUser,
  createUserMessage,
  DEFAULT_VIEWPORT,
  fixture,
  FLEET_OFFLINE_ENVIRONMENT_ID,
  LOCAL_ENVIRONMENT_ID,
  mountChatView,
  NOW_ISO,
  PROJECT_DRAFT_KEY,
  PROJECT_ID,
  registerChatViewSuiteHooks,
  rpcHarness,
  saveFleetComputers,
  serverThreadPath,
  setPrimarySessionRole,
  type TestFixture,
  THREAD_ID,
  THREAD_REF,
  THREAD_TITLE,
  toShellSnapshot,
  waitForComposerEditor,
  waitForLayout,
  waitForThreadDetailLoaded,
  withPrimaryCapabilities,
  wsRequests,
} from "./ChatView.browser-harness";
import { resetFirstChatStepsForTests } from "./chat/firstChat";
import { useSecondAgentDialogStore } from "./chat/secondAgentDialogStore";

const git = vi.hoisted(() => ({ changedFiles: 0 }));
vi.mock("../lib/gitStatusState", () => ({
  getGitStatusSnapshot: () => ({ data: null, error: null, cause: null, isPending: false }),
  GIT_STATUS_STALE_MESSAGE: "Source control status isn't updating.",
  // Only the pick-up view's own reads (`localOnly`) get an answer.
  useGitStatus: (target: { cwd: string | null; localOnly?: boolean }) => ({
    data:
      target.localOnly && target.cwd !== null && git.changedFiles > 0
        ? { isRepo: true, workingTree: { files: Array.from({ length: git.changedFiles }) } }
        : null,
    error: null,
    cause: null,
    isPending: false,
  }),
  useGitStatuses: () => new Map(),
  rebuildGitStatusSubscription: () => undefined,
  refreshGitStatus: () => Promise.resolve(null),
  refreshLocalGitStatus: () => Promise.resolve(null),
  resetGitStatusStateForTests: () => undefined,
}));

const OTHER_THREAD_ID = "thread-waiting" as ThreadId;

const localDay = (daysAgo: number) => {
  const day = new Date();
  day.setDate(day.getDate() - daysAgo);
  return [day.getFullYear(), day.getMonth() + 1, day.getDate()]
    .map((part) => String(part).padStart(2, "0"))
    .join("-");
};

const started = (patch: Partial<GettingStarted> = {}): GettingStarted => ({
  startedDay: today(),
  lastDay: today(),
  environmentId: LOCAL_ENVIRONMENT_ID,
  threadId: THREAD_ID,
  done: [],
  closed: [],
  ...patch,
});

/** The first thread: one message, and its answer. */
function answeredSnapshot(text: string, at = NOW_ISO): OrchestrationReadModel {
  const base = createSnapshotForTargetUser({
    targetMessageId: "msg-first" as MessageId,
    targetText: text,
  });
  return {
    ...base,
    threads: base.threads.map((thread) => ({
      ...thread,
      latestTurn: {
        turnId: "turn-first" as TurnId,
        state: "completed" as const,
        requestedAt: at,
        startedAt: at,
        completedAt: at,
        assistantMessageId: "msg-answer" as MessageId,
      },
      messages: [
        {
          ...createUserMessage({ id: "msg-first" as MessageId, text, offsetSeconds: 0 }),
          createdAt: at,
        },
        createAssistantMessage({
          id: "msg-answer" as MessageId,
          text: "The totals leave out refunds.",
          offsetSeconds: 1,
        }),
      ],
    })),
  };
}

function withClaude(nextFixture: TestFixture): void {
  nextFixture.serverConfig = {
    ...nextFixture.serverConfig,
    providers: [...nextFixture.serverConfig.providers, CLAUDE_TEST_PROVIDER],
  };
}

const accept = (body: { _tag: string }) =>
  body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
    ? { sequence: fixture.snapshot.snapshotSequence + 1 }
    : undefined;

const sentTurns = () => wsRequests.filter((request) => request.type === "thread.turn.start");

async function joinedAgentId(): Promise<ThreadParticipantId> {
  return await vi.waitFor(() => {
    const request = wsRequests.find((entry) => entry.type === "thread.participant.add") as
      | { participant: { id: ThreadParticipantId } }
      | undefined;
    expect(request).toBeDefined();
    return request!.participant.id;
  });
}

function sendJoined(id: ThreadParticipantId): void {
  const thread = fixture.snapshot.threads.find((entry) => entry.id === THREAD_ID)!;
  rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
    kind: "snapshot",
    snapshot: {
      snapshotSequence: fixture.snapshot.snapshotSequence + 1,
      thread: {
        ...thread,
        participants: [
          {
            id,
            handle: "Claude",
            modelSelection: {
              instanceId: CLAUDE_TEST_PROVIDER.instanceId,
              model: "claude-opus-4-7",
            },
            joinedAt: NOW_ISO,
            leftAt: null,
          },
        ],
      },
    },
  });
}

describe("ChatView (full app): a new install's next steps", () => {
  registerChatViewSuiteHooks();

  beforeEach(() => {
    git.changedFiles = 0;
    resetGettingStartedForTests();
    resetFirstChatStepsForTests();
    resetLaunchVisitForTests();
    useSecondAgentDialogStore.getState().close();
    useRoomRecipientStore.getState().choose(THREAD_REF, null);
  });

  it("offers nothing on an install that already had threads", async () => {
    await using _mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: answeredSnapshot("Review recent changes"),
      configureFixture: withClaude,
    });
    await waitForThreadDetailLoaded(THREAD_ID);
    await waitForComposerEditor();
    expect(page.getByTestId("next-steps").query()).toBeNull();
    expect(page.getByTestId("getting-started").query()).toBeNull();
  });

  it.each([
    { history: "no history", isNew: true },
    { history: "an archived thread they wrote in", isNew: false },
    { history: "a computer whose threads aren't loaded", isNew: false },
  ])("starts with the first message sent only without older ones: $history", async (scenario) => {
    const { history, isNew } = scenario;
    const draftId = DraftId.make("draft-first");
    useComposerDraftStore.setState({
      draftThreadsByThreadKey: {
        [draftId]: {
          threadId: "thread-first" as ThreadId,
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
    });
    const archived = toShellSnapshot(
      history === "an archived thread they wrote in"
        ? answeredSnapshot("An old question")
        : createDraftOnlySnapshot(),
    );
    await using _mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      initialPath: `/draft/${draftId}`,
      snapshot: createDraftOnlySnapshot(),
      resolveRpc: (body) =>
        body._tag === ORCHESTRATION_WS_METHODS.getArchivedShellSnapshot ? archived : accept(body),
    });
    if (history === "a computer whose threads aren't loaded") {
      await saveFleetComputers([
        {
          environmentId: FLEET_OFFLINE_ENVIRONMENT_ID,
          label: "Mac mini",
          os: "darwin",
          state: "disconnected",
        },
      ]);
    }
    await page.getByRole("button", { name: "Explain this project" }).click();
    await vi.waitFor(() => expect(sentTurns()).toHaveLength(1));
    if (isNew) {
      await vi.waitFor(() =>
        expect(getClientSettings().gettingStarted).toMatchObject({
          startedDay: today(),
          threadId: "thread-first",
        }),
      );
    } else {
      // The new install above has its record well within this.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(getClientSettings().gettingStarted).toBeUndefined();
    }
  });

  it("sends the follow-up in the same thread, in place of the agent's own suggestion", async () => {
    await updateClientSettingsAndPersist({ gettingStarted: started() });
    await using _mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: answeredSnapshot("Review recent changes"),
      resolveRpc: accept,
    });
    await page.getByRole("button", { name: "Fix what you found" }).click();
    await vi.waitFor(() =>
      expect(sentTurns()).toMatchObject([
        { threadId: THREAD_ID, message: { text: "Fix what you found." } },
      ]),
    );
  });

  // Without git no diff says what changed; the agent's own edit does.
  it("offers to test an edit made in a project without git", async () => {
    await updateClientSettingsAndPersist({ gettingStarted: started() });
    const snapshot = answeredSnapshot("Review recent changes");
    await using _mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) => ({
          ...thread,
          activities: [
            {
              id: EventId.make("activity-edit"),
              tone: "tool" as const,
              kind: "tool.completed" as const,
              summary: "File change",
              payload: {
                itemType: "file_change",
                status: "completed",
                data: { item: { type: "fileChange", changes: [{ path: "src/cart.js" }] } },
              },
              turnId: "turn-first" as TurnId,
              sequence: 1,
              createdAt: NOW_ISO,
            },
          ],
        })),
      },
      resolveRpc: accept,
    });
    await expect.element(page.getByRole("button", { name: "Test the change" })).toBeVisible();
  });

  it("asks the agent that joined, and only once it is in the thread", async () => {
    await updateClientSettingsAndPersist({ gettingStarted: started() });
    await using _mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: answeredSnapshot("What does this do?"),
      configureFixture: withClaude,
      resolveRpc: accept,
    });
    await page.getByRole("button", { name: "Ask Claude to check this" }).click();
    const id = await joinedAgentId();
    await waitForLayout();
    expect(sentTurns()).toHaveLength(0);
    sendJoined(id);
    await vi.waitFor(() =>
      expect(sentTurns()).toMatchObject([
        {
          threadId: THREAD_ID,
          participantId: id,
          message: { text: expect.stringContaining("Check the last answer") },
        },
      ]),
    );
  });

  it("keeps what the user typed while the agent joined, and sends nothing", async () => {
    await updateClientSettingsAndPersist({ gettingStarted: started() });
    await using _mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: answeredSnapshot("What does this do?"),
      configureFixture: withClaude,
      resolveRpc: accept,
    });
    await page.getByRole("button", { name: "Ask Claude to check this" }).click();
    const id = await joinedAgentId();
    await page.getByTestId("composer-editor").fill("My own words");
    sendJoined(id);
    await expect.element(page.getByText("Your message box wasn't empty")).toBeVisible();
    expect(sentTurns()).toHaveLength(0);
    expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
      "My own words",
    );
  });

  it("sends the check to nobody when the agent signed out while it joined", async () => {
    await updateClientSettingsAndPersist({ gettingStarted: started() });
    await using _mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: answeredSnapshot("What does this do?"),
      configureFixture: withClaude,
      resolveRpc: accept,
    });
    await page.getByRole("button", { name: "Ask Claude to check this" }).click();
    const id = await joinedAgentId();
    const config = getServerConfig()!;
    setServerConfigSnapshot({
      ...config,
      providers: config.providers.map((provider) =>
        provider.instanceId === CLAUDE_TEST_PROVIDER.instanceId
          ? { ...provider, auth: { status: "unauthenticated" } }
          : provider,
      ),
    });
    await waitForLayout();
    sendJoined(id);
    await expect.element(page.getByText("It isn't ready, so nothing was sent.")).toBeVisible();
    expect(sentTurns()).toHaveLength(0);
    expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt ?? "").toBe("");
  });

  it("sends nothing when the agent can't be added", async () => {
    await updateClientSettingsAndPersist({ gettingStarted: started() });
    await using _mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: answeredSnapshot("What does this do?"),
      configureFixture: withClaude,
      resolveRpc: (body) =>
        body.type === "thread.participant.add"
          ? Effect.fail(new OrchestrationDispatchCommandError({ message: "Not allowed." }))
          : accept(body),
    });
    const ask = page.getByRole("button", { name: "Ask Claude to check this" });
    await ask.click();
    await expect.element(page.getByText("Couldn't add Claude")).toBeVisible();
    await expect.element(ask).toBeEnabled();
    expect(sentTurns()).toHaveLength(0);
  });

  it("ticks the list off, opens what is left, and closes for good", async () => {
    setPrimarySessionRole("owner");
    await updateClientSettingsAndPersist({ gettingStarted: started() });
    await using mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: answeredSnapshot("Review recent changes"),
    });
    const list = page.getByTestId("getting-started");
    await expect.element(list.getByText("Done")).toBeInTheDocument();
    expect(getClientSettings().gettingStarted?.done).toEqual(["answer"]);
    await list.getByRole("button", { name: "Have a second agent check it" }).click();
    await expect.element(page.getByTestId("add-second-agent")).toBeVisible();
    useSecondAgentDialogStore.getState().close();
    await list.getByRole("button", { name: "Connect your phone" }).click();
    await vi.waitFor(() =>
      expect(mounted.router.state.location.pathname).toBe("/settings/connections"),
    );
    await mounted.router.navigate({ to: serverThreadPath(THREAD_ID) as never });
    await list.getByRole("button", { name: "Close getting started" }).click();
    await expect.element(list).not.toBeInTheDocument();
    expect(getClientSettings().gettingStarted?.closed).toEqual(["list"]);
  });

  describe("the next day", () => {
    const yesterday = new Date(Date.now() - 24 * 3_600_000).toISOString();

    /** Yesterday's thread with changes, and one with a question. */
    function yesterdaysSnapshot(): OrchestrationReadModel {
      const snapshot = answeredSnapshot("Review recent changes", yesterday);
      const both = addThreadToSnapshot(snapshot, OTHER_THREAD_ID);
      return {
        ...both,
        threads: both.threads.map((thread) =>
          thread.id === OTHER_THREAD_ID
            ? {
                ...thread,
                title: "Rename the export button",
                messages: [
                  {
                    ...createUserMessage({
                      id: "msg-other" as MessageId,
                      text: "Rename it",
                      offsetSeconds: 0,
                    }),
                    createdAt: yesterday,
                  },
                ],
              }
            : thread,
        ),
      };
    }

    async function launch(lastDay: string, configureFixture?: (next: TestFixture) => void) {
      await updateClientSettingsAndPersist({
        gettingStarted: started({ startedDay: localDay(1), lastDay }),
      });
      recordLastVisitedThreadRoute(LOCAL_ENVIRONMENT_ID, { kind: "server", threadRef: THREAD_REF });
      return await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        initialPath: "/",
        snapshot: yesterdaysSnapshot(),
        waitForBootstrap: false,
        configureFixture: (next) => {
          const { bootstrapProjectId: _project, ...welcome } = next.welcome;
          next.welcome = welcome;
          configureFixture?.(next);
        },
        resolveRpc: accept,
      });
    }

    it("opens on what was left the first time, then on the last thread as usual", async () => {
      {
        await using mounted = await launch(localDay(1));
        await expect.element(page.getByText("Pick up where you left off")).toBeVisible();
        expect(mounted.router.state.location.pathname).toBe("/");
        expect(getClientSettings().gettingStarted?.lastDay).toBe(today());
        await page.getByRole("button", { name: `Open: ${THREAD_TITLE}` }).click();
        await vi.waitFor(() =>
          expect(mounted.router.state.location.pathname).toBe(serverThreadPath(THREAD_ID)),
        );
      }
      resetLaunchVisitForTests();
      await using again = await launch(today());
      await vi.waitFor(() =>
        expect(again.router.state.location.pathname).toBe(serverThreadPath(THREAD_ID)),
      );
    });

    it("asks what changed, in the project the composer is aimed at", async () => {
      git.changedFiles = 2;
      await using _mounted = await launch(localDay(1));
      await page.getByRole("button", { name: "What changed here since yesterday?" }).click();
      await vi.waitFor(() =>
        expect(sentTurns()).toMatchObject([
          { message: { text: "What changed here since yesterday?" } },
        ]),
      );
    });

    it("fills in the morning check, and saves nothing until the user does", async () => {
      await using _mounted = await launch(localDay(1), (next) =>
        withPrimaryCapabilities(next, { scheduledTasks: true }),
      );
      await expect.element(page.getByTestId("pick-up")).toBeVisible();
      expect(page.getByTestId("morning-check-tip").query()).toBeNull();
      await vi.waitFor(() =>
        expect(
          wsRequests.some((request) => request._tag === WS_METHODS.scheduledTasksSubscribe),
        ).toBe(true),
      );
      rpcHarness.emitStreamValue(WS_METHODS.scheduledTasksSubscribe, {
        tasks: [],
        requests: [],
        timeZone: "UTC",
      });
      await page.getByTestId("morning-check-tip").getByRole("button", { name: "Set up" }).click();
      await expect.element(page.getByTestId("scheduled-form-name")).toHaveValue("Morning check");
      await vi.waitFor(() =>
        expect(page.getByTestId("scheduled-schedule-button").element().textContent).toContain(
          "Daily at 9:00",
        ),
      );
      expect(
        wsRequests.filter((request) => request._tag === WS_METHODS.scheduledTasksCreate),
      ).toHaveLength(0);
    });
  });
});
