import "@fontsource-variable/schibsted-grotesk/index.css";
import "@fontsource-variable/cascadia-mono/index.css";
import {
  AgentPageId,
  AgentPageVersionId,
  ChildRequestBatchId,
  ChildRequestId,
  EMPTY_AGENT_REQUEST_STATE,
  EMPTY_CHILD_REQUEST_STATE,
  EventId,
  MessageId,
  ORCHESTRATION_WS_METHODS,
  type OrchestrationAgentPage,
  type OrchestrationReadModel,
  type OrchestrationThread,
  RoomAgentRequestId,
  SideTurnId,
  ThreadId,
  ThreadInputEdit,
  type ThreadInputSnapshot,
  ThreadParticipantId,
  TurnId,
  WS_METHODS,
} from "@threadlines/contracts";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { APP_VERSION } from "../branding";
import { useBrowserPanelStore } from "../browserPanelStore";
import { __resetLocalApiForTests } from "../localApi";
import { chooseTheme } from "../theme/themeStore";
import {
  createSnapshotWithPendingUserInput,
  createSnapshotWithPlanFollowUpPrompt,
  DEFAULT_VIEWPORT,
  isoAt,
  mountChatView,
  PHONE_VIEWPORT,
  registerChatViewSuiteHooks,
  rpcHarness,
  THREAD_ID,
  THREAD_REF,
  waitForComposerText,
  waitForLayout,
  withPrimaryCapabilities,
  wsRequests,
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

const requestId = "garden-choice";
const pageId = AgentPageId.make("garden");
const privateText = "My private note";

function gardenPage(version: number, title: string): OrchestrationAgentPage {
  return {
    pageId,
    versionId: AgentPageVersionId.make(`garden-${version}`),
    version,
    title,
    turnId: TurnId.make(`turn-${version}`),
    participantId: null,
    height: 100,
    kind: "html",
    createdAt: isoAt(version * 10),
    updatedAt: isoAt(version * 10),
  };
}

const firstPlan = gardenPage(1, "First plan");

function snapshot(live: boolean): OrchestrationReadModel {
  const thread = createSnapshotWithPendingUserInput({ isBlocking: false, running: true });
  const current = gardenPage(2, "Garden plan");
  return {
    ...thread,
    threads: thread.threads.map((entry) => ({
      ...entry,
      messages: entry.messages.slice(0, 2).map((message) => ({
        ...message,
        text: message.role === "user" ? "Help me plan an herb garden." : "Here are two locations.",
      })),
      pages: [firstPlan, current],
      activities: entry.activities.map((activity) => ({
        ...activity,
        id: EventId.make(`ask-choice:${requestId}`),
        payload: {
          requestId,
          responseMode: "message",
          isBlocking: false,
          canLeaveUnanswered: true,
          ...(live ? { liveInput: { page: { pageId, versionId: current.versionId } } } : {}),
          questions: [
            {
              id: "plant",
              header: "Plant",
              question: "What should we grow in the raised bed?",
              options: [
                { label: "Basil", description: "Needs full sun." },
                { label: "Mint", description: "Tolerates partial shade." },
              ],
            },
          ],
        },
      })),
    })),
  };
}

const decodeEdit = Schema.decodeUnknownSync(ThreadInputEdit);

function openDraft(revision = 0, value: ThreadInputEdit["field"]["value"] = { text: "" }) {
  return {
    state: "open",
    draft: {
      revision,
      accessId: "selected-device",
      sending: false,
      fields: [{ questionId: "plant", revision, value }],
    },
  } satisfies ThreadInputSnapshot;
}

const requests = (tag: string) => wsRequests.filter((req) => req._tag === tag);
const sends = () =>
  wsRequests.filter(
    (req) =>
      req._tag === WS_METHODS.threadInputSubmit ||
      (req._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
        [
          "thread.user-input.respond",
          "thread.follow-up.submit",
          "thread.turn.start",
          "thread.side-turn.start",
        ].includes(String(req.type))),
  );
const publish = (snapshot: ThreadInputSnapshot) =>
  rpcHarness.emitStreamValue(WS_METHODS.threadInputSubscribe, snapshot);
const answers = () => page.getByRole("textbox", { name: "Answer for Plant" });
const sendButtons = () => page.getByRole("button", { name: "Send", exact: true });

function mount(
  viewport: typeof DEFAULT_VIEWPORT,
  options?: {
    live?: boolean;
    receipt?: Promise<{ sequence: number }>;
    withThread?: (thread: OrchestrationThread) => OrchestrationThread;
  },
) {
  const base = snapshot(options?.live ?? true);
  return mountChatView({
    viewport,
    snapshot: options?.withThread
      ? { ...base, threads: base.threads.map(options.withThread) }
      : base,
    configureFixture(fixture) {
      withPrimaryCapabilities(fixture, { threadInput: true, browserRemotePreview: true });
      fixture.serverConfig = {
        ...fixture.serverConfig,
        environment: { ...fixture.serverConfig.environment, serverVersion: APP_VERSION },
      };
    },
    resolveRpc(request) {
      if (request._tag === WS_METHODS.previewRemoteStatus) return { connected: false };
      if (request._tag === WS_METHODS.pagesRead) {
        const plan = request.versionId === "garden-2" ? "Raised bed" : "Patio";
        return {
          kind: "html",
          content: `<h3 style="margin:0">${plan}</h3><p style="margin:4px 0">Five hours of afternoon sun.</p>
            <details><summary>Garden notes</summary>
              <input aria-label="Private page notes" oninput="this.nextElementSibling.value = this.value.length + ' characters'">
              <output></output>
            </details>`,
        };
      }
      if (request._tag === WS_METHODS.threadInputEdit) {
        const { field } = decodeEdit(request);
        return { saved: true, current: openDraft(field.revision + 1, field.value) };
      }
      if (request._tag === WS_METHODS.threadInputSubmit) return options?.receipt ?? { sequence: 2 };
    },
  });
}

describe("ChatView live page questions", () => {
  registerChatViewSuiteHooks();
  afterEach(() => __resetLocalApiForTests());

  it("keeps plan follow-ups hidden while a live question is open after the turn", async () => {
    const completed = createSnapshotWithPlanFollowUpPrompt().threads[0]!;
    await using _mounted = await mount(DEFAULT_VIEWPORT, {
      withThread: (thread) => ({
        ...completed,
        activities: thread.activities.map((activity) => ({
          ...activity,
          turnId: completed.latestTurn!.turnId,
          payload: { ...(activity.payload as object), liveInput: {} },
        })),
      }),
    });
    await expect.poll(() => requests(WS_METHODS.threadInputSubscribe)).toHaveLength(1);
    publish(openDraft());
    await waitForLayout();
    expect(page.getByText("Plan ready", { exact: true }).elements().length).toBe(0);
    await expect.element(answers()).toBeVisible();
    expect(sends()).toHaveLength(0);
  });

  it.each([DEFAULT_VIEWPORT, PHONE_VIEWPORT])(
    "shares only the selected page question and preserves the private message on $name",
    async (viewport) => {
      await using _mounted = await mount(viewport);
      await expect
        .poll(() => requests(WS_METHODS.threadInputSubscribe))
        .toEqual([expect.objectContaining({ threadId: THREAD_ID, requestId })]);
      publish(openDraft());
      await expect.element(page.getByTitle("First plan")).toBeVisible();
      await expect.element(page.getByTitle("Garden plan")).toBeVisible();
      const first = page.getByTitle("First plan").element().closest("[data-agent-page-row]")!;
      const frame = page.getByTitle("Garden plan").element() as HTMLIFrameElement;
      const answer = answers().first();
      await expect.element(answer, { timeout: 5_000 }).toBeVisible();
      expect(frame.closest("[data-agent-page-row]")?.contains(answer.element())).toBe(true);
      expect(first.querySelector("[data-live-input-form]")).toBeNull();
      expect(frame.sandbox.contains("allow-same-origin")).toBe(false);
      expect(frame.contentDocument).toBeNull();

      await page.getByTestId("composer-editor").click();
      await userEvent.keyboard(privateText);
      await waitForComposerText(privateText);
      expect(requests(WS_METHODS.threadInputEdit)).toHaveLength(0);
      await expect.element(answer).toHaveValue("");

      await answer.fill("Peas");
      await expect.element(sendButtons().first(), { timeout: 5_000 }).toBeEnabled();
      expect(requests(WS_METHODS.threadInputEdit)).toMatchObject([
        { threadId: THREAD_ID, requestId, field: { questionId: "plant", value: { text: "Peas" } } },
      ]);
      await document.fonts.ready;
      await waitForLayout();
      await page.screenshot({ path: `__screenshots__/live-page-${viewport.name}.png` });

      await page.getByText("Answer the page questions here").click();
      const fallback = answers().last();
      await expect.element(fallback, { timeout: 5_000 }).toHaveValue("Peas");
      const composer = document.querySelector("[data-chat-composer-form]");
      expect(composer?.contains(fallback.element())).toBe(true);
      await fallback.click();
      await userEvent.keyboard("{End}{Enter}and beans");
      await expect.element(answer, { timeout: 5_000 }).toHaveValue("Peas\nand beans");
      const send = sendButtons().last();
      await expect.element(send, { timeout: 5_000 }).toBeEnabled();
      expect(composer?.contains(send.element())).toBe(true);
      await waitForLayout();
      for (const form of document.querySelectorAll<HTMLElement>("[data-live-input-form]")) {
        expect(form.scrollWidth).toBeLessThanOrEqual(form.clientWidth);
      }
      await page.screenshot({ path: `__screenshots__/live-composer-${viewport.name}.png` });
      expect(requests(WS_METHODS.threadInputSubscribe)).toHaveLength(1);
      expect(sends()).toEqual([]);
      expect(JSON.stringify(wsRequests)).not.toContain(privateText);
      expect(frame.srcdoc).not.toContain("Peas");
      await send.click();
      await expect.poll(sends).toMatchObject([
        {
          _tag: WS_METHODS.threadInputSubmit,
          type: "thread.user-input.respond",
          threadId: THREAD_ID,
          requestId,
          answers: { plant: "Peas\nand beans" },
          inputVersion: { accessId: "selected-device" },
        },
      ]);
      await waitForComposerText(privateText);
      expect(JSON.stringify(wsRequests)).not.toContain(privateText);
      publish({ state: "closed" });
      await expect.element(answer).not.toBeInTheDocument();
      expect(sends()).toHaveLength(1);
    },
  );

  it("shares the full-size native editor but leaves HTML page fields inside the frame", async () => {
    chooseTheme({ kind: "builtin", id: "dark" });
    onTestFinished(() => {
      chooseTheme({ kind: "builtin", id: "system" });
    });
    await using _mounted = await mount(PHONE_VIEWPORT);
    await expect.poll(() => requests(WS_METHODS.threadInputSubscribe)).toHaveLength(1);
    publish(openDraft(1, { text: "Oregano" }));
    await expect.element(answers().first()).toHaveValue("Oregano");
    await userEvent.hover(page.getByTitle("Garden plan"));
    await page
      .getByRole("button", { name: "Open Garden plan full size" })
      .click({ timeout: 5_000 });
    const dialog = page.getByRole("dialog");
    const answer = dialog.getByLabelText("Answer for Plant");
    await expect.element(answer, { timeout: 5_000 }).toHaveValue("Oregano");
    // AgentPageFrame returns focus to a recent typing target until a Tab or 1.5s of idle.
    await userEvent.keyboard("{Tab}");
    const frame = page.frameLocator(dialog.getByTitle("Garden plan"));
    await frame.getByText("Garden notes").click();
    const notes = frame.getByLabelText("Private page notes");
    await notes.fill("Only in the page");
    await waitForLayout();
    expect(requests(WS_METHODS.threadInputEdit)).toHaveLength(0);
    await expect.element(answer).toHaveValue("Oregano");
    await answer.fill("Rosemary");
    await expect.element(dialog.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
    await document.fonts.ready;
    await waitForLayout();
    await page.screenshot({ path: "__screenshots__/live-full-size-phone-dark.png" });
    // A Playwright action can reach the sandboxed document. DOM matchers cannot.
    await frame.getByText("16 characters").hover({ timeout: 5_000 });
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(answers().first()).toHaveValue("Rosemary");
    expect(requests(WS_METHODS.threadInputSubscribe)).toHaveLength(1);
    expect(requests(WS_METHODS.threadInputEdit)).toHaveLength(1);
    expect(JSON.stringify(wsRequests)).not.toContain("Only in the page");
    expect(sends()).toEqual([]);
  });

  it("stops following a draft when the in-app browser takes the whole chat", async () => {
    await using _mounted = await mount(PHONE_VIEWPORT);
    await expect.poll(() => requests(WS_METHODS.threadInputSubscribe)).toHaveLength(1);
    publish(openDraft(1, { text: "Basil" }));
    await expect.element(answers().first()).toHaveValue("Basil");
    const composer = page.getByTestId("composer-editor").element();
    const browser = useBrowserPanelStore.getState();
    onTestFinished(() => {
      browser.setBrowserOpen(THREAD_REF, false);
      useBrowserPanelStore.setState({ expanded: browser.expanded });
    });
    useBrowserPanelStore.setState({ expanded: true });
    browser.setBrowserOpen(THREAD_REF, true);
    await expect
      .element(page.getByTestId("browser-remote-disconnected"), { timeout: 5_000 })
      .toBeVisible();
    await expect.element(answers().first()).not.toBeInTheDocument();
    expect(document.querySelector("[data-live-input-form]")).toBeNull();
    publish(openDraft(2, { text: "Mint" }));
    browser.setBrowserOpen(THREAD_REF, false);
    await expect.poll(() => requests(WS_METHODS.threadInputSubscribe)).toHaveLength(2);
    expect(page.getByTestId("composer-editor").element()).toBe(composer);
    expect(document.querySelector("[data-live-input-form]")).toBeNull();
    publish(openDraft(3, { text: "Thyme" }));
    await expect.element(answers().first()).toHaveValue("Thyme");
    expect(requests(WS_METHODS.threadInputEdit)).toEqual([]);
    expect(sends()).toEqual([]);
  });

  it("suspends a hidden thread and reads the fresh draft without replaying edits or sending", async () => {
    await using _mounted = await mount(DEFAULT_VIEWPORT);
    await expect.poll(() => requests(WS_METHODS.threadInputSubscribe)).toHaveLength(1);
    publish(openDraft());
    await page.getByRole("button", { name: /Basil/ }).click();
    await expect.element(sendButtons().first()).toBeEnabled();
    expect(requests(WS_METHODS.threadInputEdit)).toHaveLength(1);

    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    onTestFinished(() => {
      visibility.mockRestore();
    });
    document.dispatchEvent(new Event("visibilitychange"));
    const offline = page.getByText("Shared answers are offline").first();
    await expect.element(offline).toBeVisible();
    publish(openDraft(2, { text: "Mint" }));
    await waitForLayout();
    await expect.element(offline).toBeVisible();
    visibility.mockRestore();
    document.dispatchEvent(new Event("visibilitychange"));
    await expect.poll(() => requests(WS_METHODS.threadInputSubscribe)).toHaveLength(2);
    publish(openDraft(3, { text: "Thyme" }));
    await expect.element(answers().first()).toHaveValue("Thyme");
    expect(requests(WS_METHODS.threadInputEdit)).toHaveLength(1);
    expect(sends()).toEqual([]);
  });

  it("never retries an unconfirmed answer on reconnect or downgrades to ordinary dispatch", async () => {
    let acknowledge!: () => void;
    const receipt = new Promise<{ sequence: number }>((resolve) => {
      acknowledge = () => resolve({ sequence: 2 });
    });
    await using _mounted = await mount(DEFAULT_VIEWPORT, { receipt });
    await expect.poll(() => requests(WS_METHODS.threadInputSubscribe)).toHaveLength(1);
    const draft = openDraft(7, { text: "Sage" });
    publish(draft);
    const send = sendButtons().first();
    await expect.element(send).toBeEnabled();
    await send.click();
    await expect.poll(() => requests(WS_METHODS.threadInputSubmit)).toHaveLength(1);
    const network = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    try {
      window.dispatchEvent(new Event("offline"));
      await expect.element(page.getByText("Shared answers are offline").first()).toBeVisible();
    } finally {
      network.mockRestore();
      window.dispatchEvent(new Event("online"));
      acknowledge();
    }
    await expect.poll(() => requests(WS_METHODS.threadInputSubscribe)).toHaveLength(2);
    publish(draft);
    await expect
      .element(page.getByText("Check the chat before sending again").first(), { timeout: 5_000 })
      .toBeVisible();
    expect(sends()).toMatchObject([
      {
        _tag: WS_METHODS.threadInputSubmit,
        inputVersion: { accessId: "selected-device", revision: 7 },
        answers: { plant: "Sage" },
      },
    ]);
    await expect.element(answers().first()).toHaveValue("Sage");
    await send.click();
    await expect.poll(sends).toHaveLength(2);
    expect(sends()[1]).toEqual(sends()[0]);
    publish({ state: "closed" });
    await expect.element(answers().first()).not.toBeInTheDocument();
  });

  it("keeps a later ordinary question answerable on an unselected device", async () => {
    await using _mounted = await mount(DEFAULT_VIEWPORT, {
      withThread: (thread) => ({
        ...thread,
        activities: [
          ...thread.activities,
          {
            ...thread.activities[0]!,
            id: EventId.make("ask-choice:ordinary"),
            sequence: 2,
            createdAt: isoAt(1_001),
            payload: {
              requestId: "ordinary",
              responseMode: "message",
              isBlocking: false,
              questions: [{ id: "pot", header: "Pot", question: "Which pot?", options: [] }],
            },
          },
        ],
      }),
    });
    await expect.poll(() => requests(WS_METHODS.threadInputSubscribe)).toHaveLength(1);
    publish({ state: "unavailable" });
    await expect.element(page.getByText("Settings → Connections").first()).toBeVisible();
    await page.getByLabelText("Custom answer").fill("Purple");
    await userEvent.keyboard("{Enter}");
    await expect.poll(sends).toMatchObject([
      {
        _tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
        type: "thread.user-input.respond",
        requestId: "ordinary",
        answers: { pot: "Purple" },
      },
    ]);
    expect(requests(WS_METHODS.threadInputEdit)).toEqual([]);
  });

  it("keeps an agent invitation actionable on an unselected device", async () => {
    const invite = RoomAgentRequestId.make("invite");
    const guest = ThreadParticipantId.make("guest");
    const message = MessageId.make("invite-message");
    await using _mounted = await mount(DEFAULT_VIEWPORT, {
      withThread: (thread) => ({
        ...thread,
        messages: [
          ...thread.messages,
          {
            id: message,
            role: "user",
            text: "Review the plan.",
            participantId: guest,
            fromAgent: { participantId: null },
            requestId: invite,
            requestKind: "invite",
            invite: {
              reason: "Check the planting dates.",
              suggestion: "review",
              billing: {
                instanceId: thread.modelSelection.instanceId,
                label: "Codex",
                perUse: false,
              },
            },
            turnId: null,
            streaming: false,
            createdAt: isoAt(300),
            updatedAt: isoAt(300),
          },
        ],
        agentRequests: {
          ...EMPTY_AGENT_REQUEST_STATE,
          open: [
            {
              requestId: invite,
              kind: "invite",
              from: { participantId: null },
              to: { participantId: guest },
              callerTurnId: TurnId.make("invite-turn"),
              chainEpoch: 0,
              status: "awaiting_user",
              requestMessageId: message,
              sideTurnId: SideTurnId.make("invite-side"),
              createdAt: isoAt(300),
            },
          ],
        },
      }),
    });
    await expect.poll(() => requests(WS_METHODS.threadInputSubscribe)).toHaveLength(1);
    publish({ state: "unavailable" });
    const panel = page.getByTestId("agent-invite-panel");
    await expect.element(panel).toBeVisible();
    await panel.getByRole("button", { name: "Review only" }).click();
    await expect
      .poll(() => requests(ORCHESTRATION_WS_METHODS.dispatchCommand))
      .toContainEqual(
        expect.objectContaining({
          type: "thread.agent-invite.respond",
          requestId: invite,
          choice: "review",
        }),
      );
    expect(sends()).toEqual([]);
  });

  it("keeps a child start actionable on an unselected device", async () => {
    const batchId = ChildRequestBatchId.make("batch");
    await using _mounted = await mount(PHONE_VIEWPORT, {
      withThread: (thread) => ({
        ...thread,
        childRequests: {
          ...EMPTY_CHILD_REQUEST_STATE,
          open: [
            {
              requestId: ChildRequestId.make("child"),
              batchId,
              kind: "start",
              from: { participantId: null },
              callerTurnId: TurnId.make("start"),
              deliveryEpoch: 0,
              status: "awaiting_user",
              childThreadId: ThreadId.make("child"),
              childMessageId: MessageId.make("child-message"),
              launch: {
                title: "Plan the garden",
                prompt: "Suggest summer herbs.",
                modelSelection: thread.modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                reportBack: true,
                runSetup: true,
                workspace: { kind: "project_folder" },
              },
              createdAt: isoAt(301),
            },
          ],
        },
      }),
    });
    await expect.poll(() => requests(WS_METHODS.threadInputSubscribe)).toHaveLength(1);
    publish({ state: "unavailable" });
    const start = page.getByRole("button", { name: "Start", exact: true });
    await expect.element(start).toBeVisible();
    await start.click();
    await expect
      .poll(() => requests(ORCHESTRATION_WS_METHODS.dispatchCommand))
      .toContainEqual(
        expect.objectContaining({ type: "thread.child-request.respond", batchId, choice: "start" }),
      );
    expect(sends()).toEqual([]);
  });

  it("follows both agents' live questions on the matching pages and in the composer", async () => {
    await using _mounted = await mount(DEFAULT_VIEWPORT, {
      withThread: (thread) => ({
        ...thread,
        activities: [
          ...thread.activities,
          {
            ...thread.activities[0]!,
            id: EventId.make("ask-choice:second"),
            participantId: ThreadParticipantId.make("second-agent"),
            sequence: 2,
            createdAt: isoAt(1_001),
            payload: {
              requestId: "second",
              responseMode: "message",
              isBlocking: false,
              liveInput: { page: { pageId, versionId: firstPlan.versionId } },
              questions: [
                { id: "plant", header: "Patio", question: "Which patio herbs?", options: [] },
              ],
            },
          },
        ],
      }),
    });
    await expect
      .poll(() => requests(WS_METHODS.threadInputSubscribe).map((req) => req.requestId))
      .toEqual([requestId, "second"]);
    publish(openDraft());
    const patio = page.getByLabelText("Answer for Patio");
    await expect.element(patio.first()).toBeVisible();
    expect(
      page
        .getByTitle("First plan")
        .element()
        .closest("[data-agent-page-row]")
        ?.contains(patio.first().element()),
    ).toBe(true);
    await patio.first().fill("Sage");
    await expect.element(answers().first()).toHaveValue("");
    const composer = document.querySelector("[data-chat-composer-form]")!;
    await expect.element(page.getByText("Shared questions · Plant")).toBeVisible();
    await page.getByText("Shared questions · Patio").click();
    await expect.element(patio.last()).toHaveValue("Sage");
    expect(composer.contains(patio.last().element())).toBe(true);
    expect(requests(WS_METHODS.threadInputEdit)).toMatchObject([{ requestId: "second" }]);
    expect(requests(WS_METHODS.threadInputSubscribe)).toHaveLength(2);
    expect(sends()).toEqual([]);
  });

  it("keeps ordinary questions local until the user submits", async () => {
    await using _mounted = await mount(DEFAULT_VIEWPORT, { live: false });
    await expect.element(page.getByTitle("Garden plan")).toBeVisible();
    const answer = page.getByLabelText("Custom answer");
    await answer.fill("Parsley");
    expect(document.querySelector("[data-live-input-form]")).toBeNull();
    expect(sends()).toEqual([]);
    expect(JSON.stringify(wsRequests)).not.toContain("Parsley");
    await userEvent.keyboard("{Enter}");
    await expect.poll(sends).toMatchObject([
      {
        _tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
        type: "thread.user-input.respond",
        requestId,
        answers: { plant: "Parsley" },
      },
    ]);
    expect(sends()[0]).not.toHaveProperty("inputVersion");
    expect(requests(WS_METHODS.threadInputSubscribe)).toHaveLength(0);
    expect(requests(WS_METHODS.threadInputEdit)).toHaveLength(0);
  });
});
