import {
  EventId,
  type MessageId,
  ORCHESTRATION_WS_METHODS,
  OrchestrationDispatchCommandError,
  type OrchestrationReadModel,
  ProviderDriverKind,
  ProviderInstanceId,
  type ThreadParticipantId,
  type TurnId,
} from "@threadlines/contracts";
import type { GettingStarted } from "@threadlines/contracts/settings";
import * as Effect from "effect/Effect";
import { page } from "vite-plus/test/browser";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useComposerDraftStore } from "../composerDraftStore";
import { resetGettingStartedForTests, today } from "../gettingStarted";
import { updateClientSettingsAndPersist } from "../hooks/useSettings";
import { resetLaunchVisitForTests } from "../launchVisit";
import { useRoomRecipientStore } from "../rooms";
import { getServerConfig, setServerConfigSnapshot } from "../rpc/serverState";
import {
  CLAUDE_TEST_PROVIDER,
  createAssistantMessage,
  createSnapshotForTargetUser,
  createUserMessage,
  DEFAULT_VIEWPORT,
  fixture,
  LOCAL_ENVIRONMENT_ID,
  mountChatView,
  NOW_ISO,
  registerChatViewSuiteHooks,
  rpcHarness,
  type TestFixture,
  THREAD_ID,
  THREAD_REF,
  waitForLayout,
  waitForThreadDetailLoaded,
  wsRequests,
} from "./ChatView.browser-harness";
import { resetFirstChatStepsForTests } from "./chat/firstChat";
import { useSecondAgentDialogStore } from "./chat/secondAgentDialogStore";

vi.mock("../lib/gitStatusState", () => ({
  getGitStatusSnapshot: () => ({ data: null, error: null, cause: null, isPending: false }),
  GIT_STATUS_STALE_MESSAGE: "Source control status isn't updating.",
  useGitStatus: () => ({
    data: null,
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
    resetGettingStartedForTests();
    resetFirstChatStepsForTests();
    resetLaunchVisitForTests();
    useSecondAgentDialogStore.getState().close();
    useRoomRecipientStore.getState().choose(THREAD_REF, null);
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

  it.each([
    ["says there is nothing to check in a thread stopped before its first answer", 1],
    ["opens the second agent's window in a thread stopped after an answer", 2],
  ])("%s", async (_name, messageCount) => {
    // An answer in another thread also ticks the list's first step.
    await updateClientSettingsAndPersist({ gettingStarted: started({ done: ["answer"] }) });
    const snapshot = answeredSnapshot("What does this do?");
    await using _mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) => ({
          ...thread,
          latestTurn: { ...thread.latestTurn!, state: "interrupted" as const },
          messages: thread.messages.slice(0, messageCount),
        })),
      },
      resolveRpc: accept,
    });
    await waitForThreadDetailLoaded(THREAD_ID);
    await page.getByRole("button", { name: "Have a second agent check it" }).click();
    await expect
      .element(
        messageCount === 1
          ? page.getByText("Nothing to check yet")
          : page.getByTestId("add-second-agent"),
      )
      .toBeVisible();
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

  it("carries the thread on with the agent picked once the free limit is used up", async () => {
    const snapshot = answeredSnapshot("What does this do?");
    const openCode = ProviderInstanceId.make("opencode");
    const bigPickle = { instanceId: openCode, model: "opencode/big-pickle" };
    const claude = { instanceId: CLAUDE_TEST_PROVIDER.instanceId, model: "claude-opus-4-7" };
    const after = (seconds: number) =>
      new Date(Date.parse(NOW_ISO) + seconds * 1_000).toISOString();
    await using _mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) => ({
          ...thread,
          modelSelection: bigPickle,
          messages: thread.messages.slice(0, 1),
          latestTurn: {
            ...thread.latestTurn!,
            state: "error" as const,
            assistantMessageId: null,
          },
          // OpenCode's failure names no turn, so nothing on it says who failed.
          activities: [
            {
              id: EventId.make("activity-sent"),
              tone: "info" as const,
              kind: "provider.turn.preparing",
              summary: "Preparing turn",
              payload: { phase: "preparing", modelSelection: bigPickle },
              turnId: null,
              sequence: 1,
              createdAt: after(1),
            },
            {
              id: EventId.make("activity-limit"),
              tone: "error" as const,
              kind: "runtime.error",
              summary: "Runtime error",
              payload: { message: "You've hit OpenCode's free limit." },
              turnId: null,
              sequence: 2,
              createdAt: after(2),
            },
          ],
          session: {
            ...thread.session!,
            providerName: "opencode",
            providerInstanceId: openCode,
            status: "error" as const,
            activeTurnId: null,
            lastError: "You've hit OpenCode's free limit.",
            lastErrorAt: NOW_ISO,
            lastErrorUsageLimit: { window: "other" as const, resetsAt: null, free: true as const },
          },
        })),
      },
      configureFixture: (nextFixture) => {
        withClaude(nextFixture);
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          providers: [
            ...nextFixture.serverConfig.providers,
            {
              ...CLAUDE_TEST_PROVIDER,
              driver: ProviderDriverKind.make("opencode"),
              instanceId: openCode,
              models: [
                {
                  slug: "opencode/big-pickle",
                  name: "Big Pickle",
                  isCustom: false,
                  capabilities: null,
                },
              ],
            },
          ],
        };
      },
      resolveRpc: accept,
    });
    await expect.element(page.getByRole("button", { name: "Retry last message" })).toBeVisible();
    // Lowered after the turn that stopped: the next agent must not get more.
    useComposerDraftStore.getState().setRuntimeMode(THREAD_REF, "approval-required");
    await page.getByRole("button", { name: "Use another agent" }).click();
    await expect.element(page.getByRole("button", { name: "Continue with Codex" })).toBeVisible();
    await page.getByRole("button", { name: "Continue with Claude" }).click();
    await vi.waitFor(() =>
      expect(sentTurns()).toMatchObject([
        {
          threadId: THREAD_ID,
          trigger: "accountSwitch",
          modelSelection: { instanceId: CLAUDE_TEST_PROVIDER.instanceId },
          runtimeMode: "approval-required",
          message: { text: "Continue where you left off." },
        },
      ]),
    );
    expect(wsRequests.find((request) => request.type === "thread.runtime-mode.set")).toMatchObject({
      runtimeMode: "approval-required",
    });
    // The next message goes to the same agent, and the thread is saved as its.
    await vi.waitFor(() =>
      expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.activeProvider).toBe(
        CLAUDE_TEST_PROVIDER.instanceId,
      ),
    );
    const sentWith = (sentTurns()[0] as unknown as { message: { messageId: string } }).message
      .messageId;
    await vi.waitFor(() =>
      expect(wsRequests.find((request) => request.type === "thread.meta.update")).toMatchObject({
        threadId: THREAD_ID,
        modelSelection: { instanceId: CLAUDE_TEST_PROVIDER.instanceId },
        sentWith,
      }),
    );

    // Claude answers. What OpenCode failed at stays under its own name.
    const failedReply = () => document.querySelector('[data-timeline-row-kind="feed"]')!;
    expect(failedReply().textContent).toContain("Big Pickle1 step");
    const thread = fixture.snapshot.threads.find((entry) => entry.id === THREAD_ID)!;
    rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
      kind: "snapshot",
      snapshot: {
        snapshotSequence: fixture.snapshot.snapshotSequence + 1,
        thread: {
          ...thread,
          modelSelection: claude,
          activities: [
            ...thread.activities,
            {
              id: EventId.make("activity-sent-claude"),
              tone: "info",
              kind: "provider.turn.preparing",
              summary: "Preparing turn",
              payload: { phase: "preparing", modelSelection: claude },
              turnId: null,
              sequence: 3,
              createdAt: after(11),
            },
          ],
          messages: [
            ...thread.messages,
            {
              ...createUserMessage({
                id: "msg-continue" as MessageId,
                text: "Continue where you left off.",
                offsetSeconds: 0,
              }),
              createdAt: after(10),
            },
            {
              ...createAssistantMessage({
                id: "msg-claude" as MessageId,
                text: "The totals leave out refunds.",
                offsetSeconds: 0,
              }),
              turnId: "turn-claude" as TurnId,
              createdAt: after(20),
              updatedAt: after(21),
            },
          ],
          latestTurn: {
            turnId: "turn-claude" as TurnId,
            state: "completed",
            requestedAt: after(10),
            startedAt: after(10),
            completedAt: after(21),
            assistantMessageId: "msg-claude" as MessageId,
          },
          session: {
            ...thread.session!,
            providerName: "claudeAgent",
            providerInstanceId: CLAUDE_TEST_PROVIDER.instanceId,
            status: "ready",
            lastError: null,
            lastErrorAt: null,
            lastErrorUsageLimit: null,
          },
        },
      },
    });
    await expect.element(page.getByText("The totals leave out refunds.")).toBeVisible();
    expect(failedReply().textContent).toContain("Big Pickle1 step");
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
});
