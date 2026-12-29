import "@fontsource-variable/schibsted-grotesk/index.css";
import "@fontsource-variable/cascadia-mono/index.css";

import {
  ChildRequestBatchId,
  ChildRequestId,
  EMPTY_AGENT_REQUEST_STATE,
  EMPTY_CHILD_REQUEST_STATE,
  EventId,
  ORCHESTRATION_WS_METHODS,
  PEER_MESSAGE_ALREADY_DECIDED,
  WS_METHODS,
  EnvironmentId,
  type EnvironmentApi,
  MessageId,
  type PreviewAutomationRequest,
  type PreviewAutomationResponse,
  type ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type OrchestrationEvent,
  type OrchestrationSecretRequest,
  type OrchestrationSettingsChangeRequest,
  type PeerMessageProposal,
  type RoomAgentRequestId,
  SecretRequestId,
  SettingsChangeRequestId,
  type SideTurnId,
  ThreadId,
  type ThreadParticipantId,
  TurnId,
} from "@threadlines/contracts";
import { createModelCapabilities } from "@threadlines/shared/model";
import { secretAnswerMessageId } from "@threadlines/shared/secretRequests";
import { themeActionValue } from "@threadlines/shared/settingsEdits";
import * as Effect from "effect/Effect";
import { scopedThreadKey, scopeThreadRef } from "@threadlines/client-runtime";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { updateSettings } from "../hooks/useSettings";
import { useAgentsPanelStore } from "../agentsPanelStore";
import { useComposerDraftStore } from "../composerDraftStore";
import { useRoomRecipientStore } from "../rooms";
import { composerAcceptsImages } from "./chat/composerImageSupport";
import { PeerMessageReceiptLine } from "./chat/ComposerPeerMessages";
import {
  makeBrowserTab,
  registerPreviewWebview,
  resetPreviewWebviewsForTests,
  useBrowserPanelStore,
} from "../browserPanelStore";
import { selectLivePageState, useBrowserLiveStore } from "../browserLiveStore";
import { answerBrowserApproval } from "./browser/browserApprovalRequests";
import {
  readPrimaryEnvironmentDescriptor,
  writePrimaryEnvironmentDescriptor,
} from "../environments/primary";
import { getClientSettings } from "../hooks/useSettings";
import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
  readEnvironmentApi,
} from "../environmentApi";

import {
  THREAD_ID,
  LOCAL_ENVIRONMENT_ID,
  BrowserHostHarness,
  THREAD_REF,
  THREAD_KEY,
  NOW_ISO,
  wsRequests,
  DEFAULT_VIEWPORT,
  WIDE_FOOTER_VIEWPORT,
  PHONE_VIEWPORT,
  CLAUDE_TEST_PROVIDER,
  composerDraftFor,
  waitForComposerEditor,
  waitForComposerMenuItem,
  waitForThreadDetailSubscription,
  isoAt,
  createMockEnvironmentApi,
  createDraftOnlySnapshot,
  createSnapshotForTargetUser,
  addThreadToSnapshot,
  setDraftThreadWithoutWorktree,
  withCodexModels,
  waitForElement,
  findVisibleComposerFooter,
  mountChatView,
  registerChatViewSuiteHooks,
  waitForURL,
  fixture,
  rpcHarness,
  createAssistantMessage,
  createUserMessage,
  withLinkedThreadReadFixture,
} from "./ChatView.browser-harness";
import { selectSidebarThreadSummaryByRef, useStore } from "../store";
import { resolveThreadStatusPill } from "./Sidebar.logic";
import { readThemePreference } from "../hooks/useTheme";
import {
  applyThemePick,
  endThemeTrial,
  readThemeState,
  rememberSystemPair,
  startThemeTrial,
} from "../theme/themeStore";
import { useThemeLibraryStore } from "../themeLibrary/themeLibraryState";
import { nextFrames } from "../lib/frameProbe.browser-harness";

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

describe("ChatView (full app): agent browser tabs and rooms", () => {
  registerChatViewSuiteHooks();

  it("tells the agent its tab was closed instead of acting on the user's tab", async () => {
    const userTab = { ...makeBrowserTab(), url: "http://localhost:5173/mine" };
    const agentTab = { ...makeBrowserTab(), url: "http://localhost:5173/agent" };
    useBrowserPanelStore.setState({
      browserStateByThreadKey: {
        [THREAD_KEY]: { open: true, tabs: [userTab, agentTab], activeTabId: userTab.id },
      },
      agentStateByThreadKey: {},
      browserOwnershipByThreadKey: {},
    });

    let deliver: ((request: PreviewAutomationRequest) => void) | null = null;
    const responses: PreviewAutomationResponse[] = [];
    __setEnvironmentApiOverrideForTests(
      LOCAL_ENVIRONMENT_ID,
      createMockEnvironmentApi({
        browse: (() =>
          Promise.reject(new Error("not used"))) as EnvironmentApi["filesystem"]["browse"],
        dispatchCommand: (() =>
          Promise.reject(
            new Error("not used"),
          )) as EnvironmentApi["orchestration"]["dispatchCommand"],
        previewAutomation: {
          connect: (_input: unknown, listener: (request: PreviewAutomationRequest) => void) => {
            deliver = listener;
            return () => {
              deliver = null;
            };
          },
          respond: (response: PreviewAutomationResponse) => {
            responses.push(response);
            return Promise.resolve();
          },
        } as unknown as EnvironmentApi["previewAutomation"],
      }),
    );
    const clickedOn: number[] = [];
    window.desktopBridge = {
      previewStatus: () =>
        Promise.resolve({ url: "http://localhost:5173/", title: "Preview", loading: false }),
      previewClick: (input: { webContentsId: number }) => {
        clickedOn.push(input.webContentsId);
        return Promise.resolve({ x: 1, y: 1 });
      },
    } as unknown as NonNullable<typeof window.desktopBridge>;
    for (const [tab, webContentsId] of [
      [userTab, 42],
      [agentTab, 43],
    ] as const) {
      registerPreviewWebview(THREAD_REF, tab.id, {
        getWebContentsId: () => webContentsId,
        loadURL: () => Promise.resolve(),
        getBoundingClientRect: () => ({ width: 900, height: 600 }) as DOMRect,
      });
    }

    const screen = await render(<BrowserHostHarness threadRef={THREAD_REF} />);

    try {
      await vi.waitFor(
        () => {
          expect(deliver, "the host should register with the broker").not.toBeNull();
        },
        { timeout: 4_000, interval: 16 },
      );
      deliver!({
        requestId: "req-pin",
        agentId: "agent-browser",
        operation: "selectTab",
        input: { tabId: agentTab.id, background: true },
      } as unknown as PreviewAutomationRequest);
      await vi.waitFor(() => expect(responses).toHaveLength(1), { timeout: 4_000, interval: 16 });

      // The user closes the agent's tab between two of its calls.
      useBrowserPanelStore.getState().closeTab(THREAD_REF, agentTab.id);
      deliver!({
        requestId: "req-click-after-close",
        agentId: "agent-browser",
        operation: "click",
        input: { target: { ref: "e1" } },
      } as unknown as PreviewAutomationRequest);

      await vi.waitFor(
        () => {
          expect(responses).toHaveLength(2);
          expect(responses[1]?.error).toContain("was closed");
        },
        { timeout: 4_000, interval: 16 },
      );
      // Looking at the tabs and trying again must not quietly adopt the
      // user's tab either: only choosing or opening one does.
      deliver!({
        requestId: "req-tabs-after-close",
        agentId: "agent-browser",
        operation: "tabs",
        input: {},
      } as unknown as PreviewAutomationRequest);
      await vi.waitFor(() => expect(responses).toHaveLength(3), { timeout: 4_000, interval: 16 });
      deliver!({
        requestId: "req-click-again",
        agentId: "agent-browser",
        operation: "click",
        input: { target: { ref: "e1" } },
      } as unknown as PreviewAutomationRequest);
      await vi.waitFor(
        () => {
          expect(responses).toHaveLength(4);
          expect(responses[3]?.error).toContain("was closed");
        },
        { timeout: 4_000, interval: 16 },
      );
      // Nothing reached the page the user still has open.
      expect(clickedOn).toEqual([]);
    } finally {
      screen.unmount();
      resetPreviewWebviewsForTests();
      useBrowserPanelStore.setState({
        browserStateByThreadKey: {},
        agentStateByThreadKey: {},
        browserOwnershipByThreadKey: {},
      });
      Reflect.deleteProperty(window, "desktopBridge");
      __resetEnvironmentApiOverridesForTests();
    }
  });

  it("holds an agent's visit to a new site until the user answers, then carries on", async () => {
    const tab = { ...makeBrowserTab(), url: "http://localhost:5173/" };
    useBrowserPanelStore.setState({
      browserStateByThreadKey: {
        [THREAD_KEY]: { open: true, tabs: [tab], activeTabId: tab.id },
      },
      agentStateByThreadKey: {},
      browserOwnershipByThreadKey: {},
      pendingApprovalsByThreadKey: {},
    });
    const projectId = "project-browser-sites" as ProjectId;
    const previousDescriptor = readPrimaryEnvironmentDescriptor();
    // A server new enough to let a request wait on the user.
    writePrimaryEnvironmentDescriptor({
      environmentId: LOCAL_ENVIRONMENT_ID,
      label: "This computer",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.0-test",
      capabilities: { repositoryIdentity: true, browserApprovalWait: true },
    });

    let deliver: ((request: PreviewAutomationRequest) => void) | null = null;
    const responses: PreviewAutomationResponse[] = [];
    const progress: unknown[] = [];
    __setEnvironmentApiOverrideForTests(
      LOCAL_ENVIRONMENT_ID,
      createMockEnvironmentApi({
        browse: (() =>
          Promise.reject(new Error("not used"))) as EnvironmentApi["filesystem"]["browse"],
        dispatchCommand: (() =>
          Promise.reject(
            new Error("not used"),
          )) as EnvironmentApi["orchestration"]["dispatchCommand"],
        previewAutomation: {
          connect: (_input: unknown, listener: (request: PreviewAutomationRequest) => void) => {
            deliver = listener;
            return () => {
              deliver = null;
            };
          },
          respond: (response: PreviewAutomationResponse) => {
            responses.push(response);
            return Promise.resolve();
          },
          progress: (update: unknown) => {
            progress.push(update);
            return Promise.resolve();
          },
        } as unknown as EnvironmentApi["previewAutomation"],
      }),
    );
    const loaded: string[] = [];
    window.desktopBridge = {
      previewStatus: () =>
        Promise.resolve({ url: "https://example.com/", title: "Example", loading: false }),
      previewSetNavigationPolicy: () => Promise.resolve(),
    } as unknown as NonNullable<typeof window.desktopBridge>;
    registerPreviewWebview(THREAD_REF, tab.id, {
      getWebContentsId: () => 42,
      loadURL: (url: string) => {
        loaded.push(url);
        return Promise.resolve();
      },
      getBoundingClientRect: () => ({ width: 900, height: 600 }) as DOMRect,
    });
    const pendingFor = () =>
      useBrowserPanelStore.getState().pendingApprovalsByThreadKey[THREAD_KEY] ?? [];

    const screen = await render(
      <BrowserHostHarness threadRef={THREAD_REF} projectId={projectId} />,
    );

    try {
      await vi.waitFor(() => expect(deliver).not.toBeNull(), { timeout: 4_000, interval: 16 });

      // Turned down: the agent hears no, and nothing loads.
      deliver!({
        requestId: "req-declined",
        agentId: "agent-site-access",
        operation: "navigate",
        input: { url: "https://news.example.org/" },
      } as unknown as PreviewAutomationRequest);
      await vi.waitFor(() => expect(pendingFor()).toHaveLength(1), {
        timeout: 4_000,
        interval: 16,
      });
      expect(progress).toEqual([{ requestId: "req-declined", awaitingUser: true }]);
      answerBrowserApproval(THREAD_REF, pendingFor()[0]!, "decline");
      await vi.waitFor(() => expect(responses[0]?.error).toContain("chose not"), {
        timeout: 4_000,
        interval: 16,
      });

      // Allowed: the same request loads the page itself, once, and the site is
      // remembered for the project.
      deliver!({
        requestId: "req-allowed",
        agentId: "agent-site-access",
        operation: "navigate",
        input: { url: "https://example.com/" },
      } as unknown as PreviewAutomationRequest);
      await vi.waitFor(() => expect(pendingFor()).toHaveLength(1), {
        timeout: 4_000,
        interval: 16,
      });
      expect(loaded).toEqual([]);
      answerBrowserApproval(THREAD_REF, pendingFor()[0]!, "allowSite");
      await vi.waitFor(
        () => {
          expect(responses).toHaveLength(2);
          expect(responses[1]?.error).toBeUndefined();
        },
        { timeout: 4_000, interval: 16 },
      );
      expect(loaded).toEqual(["https://example.com/"]);
      expect(pendingFor()).toEqual([]);
      expect(getClientSettings().agentBrowserApprovedDomains[projectId]).toEqual(["example.com"]);
    } finally {
      screen.unmount();
      resetPreviewWebviewsForTests();
      writePrimaryEnvironmentDescriptor(previousDescriptor);
      updateSettings({ agentBrowserApprovedDomains: {} });
      useBrowserPanelStore.setState({
        browserStateByThreadKey: {},
        agentStateByThreadKey: {},
        browserOwnershipByThreadKey: {},
        pendingApprovalsByThreadKey: {},
      });
      Reflect.deleteProperty(window, "desktopBridge");
      __resetEnvironmentApiOverridesForTests();
    }
  });

  it("answers an agent in a thread nobody is looking at, painting the page it works on", async () => {
    const tab = { ...makeBrowserTab(), url: "http://localhost:5173/" };
    useBrowserPanelStore.setState({
      browserStateByThreadKey: {
        [THREAD_KEY]: { open: true, tabs: [tab], activeTabId: tab.id },
      },
      agentStateByThreadKey: {},
      browserOwnershipByThreadKey: {},
      pendingApprovalsByThreadKey: {},
    });
    let deliver: ((message: unknown) => void) | null = null;
    const responses: PreviewAutomationResponse[] = [];
    __setEnvironmentApiOverrideForTests(
      LOCAL_ENVIRONMENT_ID,
      createMockEnvironmentApi({
        browse: (() =>
          Promise.reject(new Error("not used"))) as EnvironmentApi["filesystem"]["browse"],
        dispatchCommand: (() =>
          Promise.reject(
            new Error("not used"),
          )) as EnvironmentApi["orchestration"]["dispatchCommand"],
        previewAutomation: {
          connectClient: (_input: unknown, listener: (message: unknown) => void) => {
            deliver = listener;
            return () => {
              deliver = null;
            };
          },
          respond: (response: PreviewAutomationResponse) => {
            responses.push(response);
            return Promise.resolve();
          },
          progress: () => Promise.resolve(),
        } as unknown as EnvironmentApi["previewAutomation"],
      }),
    );
    const clickedOn: number[] = [];
    window.desktopBridge = {
      previewStatus: () =>
        Promise.resolve({ url: "http://localhost:5173/", title: "Preview", loading: false }),
      previewClick: (input: { webContentsId: number }) => {
        clickedOn.push(input.webContentsId);
        return Promise.resolve({ x: 1, y: 1 });
      },
    } as unknown as NonNullable<typeof window.desktopBridge>;
    registerPreviewWebview(THREAD_REF, tab.id, {
      getWebContentsId: () => 42,
      loadURL: () => Promise.resolve(),
      getBoundingClientRect: () => ({ width: 900, height: 600 }) as DOMRect,
    });

    const screen = await render(
      <BrowserHostHarness threadRef={THREAD_REF} clientHosts shown={false} />,
    );

    try {
      await vi.waitFor(() => expect(deliver).not.toBeNull(), { timeout: 4_000, interval: 16 });
      deliver!({
        requestId: "req-background",
        threadId: THREAD_ID,
        agentId: "agent-background",
        operation: "click",
        input: { target: { ref: "e1" } },
      });
      await vi.waitFor(
        () => {
          expect(responses).toHaveLength(1);
          expect(responses[0]?.error).toBeUndefined();
        },
        { timeout: 4_000, interval: 16 },
      );
      expect(clickedOn).toEqual([42]);
      // Off screen, the page is painted while the agent uses it, so a
      // screenshot of it can return.
      expect(
        selectLivePageState(useBrowserLiveStore.getState().pageStateByThreadKey, THREAD_REF, tab.id)
          .drawn,
      ).toBe(true);

      // A visit waiting on the user's answer when the user opens this thread's
      // browser on another computer: the question goes and nothing loads here.
      const previousDescriptor = readPrimaryEnvironmentDescriptor();
      writePrimaryEnvironmentDescriptor({
        environmentId: LOCAL_ENVIRONMENT_ID,
        label: "This computer",
        platform: { os: "darwin", arch: "arm64" },
        serverVersion: "0.0.0-test",
        capabilities: { repositoryIdentity: true, browserApprovalWait: true },
      });
      deliver!({
        requestId: "req-background-visit",
        threadId: THREAD_ID,
        agentId: "agent-background",
        operation: "navigate",
        input: { url: "https://example.com/" },
      });
      await vi.waitFor(
        () =>
          expect(
            useBrowserPanelStore.getState().pendingApprovalsByThreadKey[THREAD_KEY] ?? [],
          ).toHaveLength(1),
        { timeout: 4_000, interval: 16 },
      );

      // The user opened this thread's browser on another computer: its pages
      // here close, and its tabs stay.
      deliver!({ _tag: "release", threadId: THREAD_ID });
      await vi.waitFor(
        () =>
          expect(
            useBrowserPanelStore.getState().pendingApprovalsByThreadKey[THREAD_KEY] ?? [],
          ).toEqual([]),
        { timeout: 4_000, interval: 16 },
      );
      // The broker already answered the agent; nothing more is sent from here.
      expect(responses).toHaveLength(1);
      writePrimaryEnvironmentDescriptor(previousDescriptor);
      expect(useBrowserLiveStore.getState().liveByThreadKey[THREAD_KEY]).toBeUndefined();
      expect(
        useBrowserPanelStore.getState().browserStateByThreadKey[THREAD_KEY]?.tabs,
      ).toHaveLength(1);
    } finally {
      screen.unmount();
      resetPreviewWebviewsForTests();
      useBrowserPanelStore.setState({
        browserStateByThreadKey: {},
        agentStateByThreadKey: {},
        browserOwnershipByThreadKey: {},
        pendingApprovalsByThreadKey: {},
      });
      Reflect.deleteProperty(window, "desktopBridge");
      __resetEnvironmentApiOverridesForTests();
    }
  });

  it("picks who a room message goes to from the agent pills, by click or arrow keys", async () => {
    const astraId = "7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d" as ThreadParticipantId;
    const base = createSnapshotForTargetUser({
      targetMessageId: "msg-user-room-pills" as MessageId,
      targetText: "room pills target",
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      configureFixture: withCodexModels,
      snapshot: {
        ...base,
        threads: base.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                participants: [
                  {
                    id: astraId,
                    handle: "agent-2",
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("codex"),
                      model: "gpt-6-astra",
                    },
                    joinedAt: NOW_ISO,
                    leftAt: null,
                  },
                ],
              }
            : thread,
        ),
      },
    });

    try {
      const pill = (id: string) =>
        document.querySelector<HTMLElement>(`[data-room-agent-row="${id}"]`);
      const picker = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('[data-chat-provider-model-picker="true"]'),
        "Unable to find the composer's model picker.",
      );
      picker.click();
      await waitForElement(() => pill(astraId), "Unable to find astra's pill.");

      // Pointing at a pill swaps its icon for ⋯ without resizing it: a pill
      // that grew could wrap onto the next line, out from under the pointer,
      // and flicker between the two. (offsetWidth: the picker's opening
      // animation scales bounding boxes.)
      const options = () =>
        pill(astraId)!.querySelector<HTMLButtonElement>('button[aria-label$=" options"]')!;
      const widthBefore = pill(astraId)!.offsetWidth;
      // At rest no pill shows its ⋯, the picked one included.
      for (const button of document.querySelectorAll(
        '[data-room-agents-bar] button[aria-label$=" options"]',
      )) {
        expect(getComputedStyle(button).visibility).toBe("hidden");
      }
      await userEvent.hover(pill(astraId)!);
      await vi.waitFor(() => expect(getComputedStyle(options()).visibility).toBe("visible"));
      expect(pill(astraId)!.offsetWidth).toBe(widthBefore);

      // Its menu renames without closing the picker or changing who is picked.
      options().click();
      const menuItem = (text: string) =>
        [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
          (item) => item.textContent === text,
        ) ?? null;
      (await waitForElement(() => menuItem("Rename…"), "The pill's menu should open.")).click();
      const nameBox = await waitForElement(
        () => pill(astraId)!.querySelector<HTMLInputElement>("input"),
        "Rename should open the pill's name box.",
      );
      await vi.waitFor(() => expect(document.activeElement).toBe(nameBox));
      expect(document.querySelector("[data-model-picker-variant]")).not.toBeNull();
      expect(pill("primary")?.getAttribute("aria-checked")).toBe("true");
      expect(pill(astraId)?.getAttribute("aria-checked")).toBe("false");
      await userEvent.keyboard("{Escape}");
      await vi.waitFor(() => expect(pill(astraId)!.querySelector("input")).toBeNull());

      // "+" starts adding; picking an agent instead means not a new one after
      // all, and the list below is that agent's again.
      document
        .querySelector<HTMLButtonElement>('[data-room-agents-bar] [data-room-add-agent="true"]')!
        .click();
      await waitForElement(() => pill("new"), "Adding an agent should show a new pill.");
      pill(astraId)!.click();
      await vi.waitFor(() => {
        expect(pill("new")).toBeNull();
        expect(pill(astraId)?.getAttribute("aria-checked")).toBe("true");
        expect(document.querySelector('[data-model-row-action="switch"]')).not.toBeNull();
      });

      // One tab stop for the group; the arrow keys move along it and pick.
      expect(pill(astraId)?.tabIndex).toBe(0);
      expect(pill("primary")?.tabIndex).toBe(-1);
      // The picker focuses its search box once more a frame and a tick after it
      // (re)renders; on a busy machine that lands late. Let those pass first,
      // or they pull focus off the pill before the arrow key.
      await nextFrames(2);
      await new Promise((resolve) => setTimeout(resolve, 0));
      pill(astraId)!.focus();
      await userEvent.keyboard("{ArrowLeft}");
      await vi.waitFor(() => {
        expect(pill("primary")?.getAttribute("aria-checked")).toBe("true");
        expect(document.activeElement).toBe(pill("primary"));
      });
      // Still open: picking an agent doesn't close the picker.
      expect(document.querySelector("[data-model-picker-variant]")).not.toBeNull();

      // A right-click opens the same menu, which removes the agent.
      pill(astraId)!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }),
      );
      (
        await waitForElement(
          () => menuItem("Remove from thread"),
          "Right-click should open the menu.",
        )
      ).click();
      await vi.waitFor(() =>
        expect(
          wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              (request as { type?: string }).type === "thread.participant.remove",
          ),
        ).toMatchObject({ participantId: astraId }),
      );
      expect(document.querySelector("[data-model-picker-variant]")).not.toBeNull();
      expect(pill("primary")?.getAttribute("aria-checked")).toBe("true");
    } finally {
      useRoomRecipientStore.getState().choose(THREAD_REF, null);
      await mounted.cleanup();
    }
  });

  it("switches an agent with main in a saved room and allows switching back", async () => {
    const astraId = "7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d" as ThreadParticipantId;
    const solId = "8b1c2d3e-4f5a-4b6c-9d7e-8f9a0b1c2d3e" as ThreadParticipantId;
    const base = createSnapshotForTargetUser({
      targetMessageId: "msg-user-room-main" as MessageId,
      targetText: "room main target",
    });
    let liveSequence = 0;
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      configureFixture: withCodexModels,
      snapshot: {
        ...base,
        threads: base.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                participants: [
                  {
                    id: solId,
                    handle: "gpt-6-sol",
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("codex"),
                      model: "gpt-6-sol",
                    },
                    joinedAt: NOW_ISO,
                    leftAt: null,
                  },
                  {
                    id: astraId,
                    handle: "gpt-6-astra",
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("codex"),
                      model: "gpt-6-astra",
                    },
                    joinedAt: NOW_ISO,
                    leftAt: null,
                  },
                ],
              }
            : thread,
        ),
      },
    });

    try {
      const pills = () =>
        [...document.querySelectorAll<HTMLElement>("[data-room-agent-row]")].map(
          (node) => node.dataset.roomAgentRow,
        );
      const pill = (id: string) =>
        document.querySelector<HTMLElement>(`[data-room-agent-row="${id}"]`);
      const menuItem = (text: string) =>
        [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
          (item) => item.textContent === text,
        ) ?? null;
      const openMenu = (id: string) => {
        pill(id)!.dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }),
        );
      };
      const sendMainUpdated = (participantId: ThreadParticipantId | null) => {
        liveSequence += 1;
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "event",
          event: {
            sequence: fixture.snapshot.snapshotSequence + liveSequence,
            eventId: EventId.make(`evt-room-main-${liveSequence}`),
            aggregateKind: "thread",
            aggregateId: THREAD_ID,
            occurredAt: NOW_ISO,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "thread.participant-updated",
            payload: {
              threadId: THREAD_ID,
              participantId,
              mainParticipantId: participantId,
              updatedAt: NOW_ISO,
            },
          },
        });
      };

      const picker = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('[data-chat-provider-model-picker="true"]'),
        "Unable to find the composer's model picker.",
      );
      picker.click();
      await waitForElement(() => pill(astraId), "Unable to find astra's pill.");
      expect(pills()).toEqual(["primary", solId, astraId]);

      openMenu(astraId);
      (
        await waitForElement(
          () => menuItem("Make main agent"),
          "Non-main pill menu should offer Make main agent.",
        )
      ).click();
      await vi.waitFor(() =>
        expect(
          wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              (request as { type?: string }).type === "thread.participant.update",
          ),
        ).toMatchObject({ participantId: astraId, makeMain: true }),
      );

      sendMainUpdated(astraId);
      await vi.waitFor(() => expect(pills()).toEqual([astraId, solId, "primary"]));
      expect(pill(astraId)?.textContent).toContain("main");
      expect(pill("primary")?.textContent).not.toContain("main");
      expect(pill(astraId)?.getAttribute("aria-checked")).toBe("true");
      expect(document.querySelector("[data-model-picker-variant]")).not.toBeNull();

      // The promoted main agent can't be removed or made main again.
      openMenu(astraId);
      await waitForElement(() => menuItem("Rename…"), "Promoted main menu should open.");
      // Wait for the menu popup to take focus before pressing Escape, or the
      // outer model-picker popover catches Escape and closes the picker.
      await vi.waitFor(() =>
        expect(document.activeElement?.closest('[data-slot="menu-popup"]')).not.toBeNull(),
      );
      expect(menuItem("Make main agent")).toBeNull();
      expect(menuItem("Remove from thread")).toBeNull();
      await userEvent.keyboard("{Escape}");
      await vi.waitFor(() => expect(menuItem("Rename…")).toBeNull());

      // The original thread agent can be switched back to main (no one-way door).
      openMenu("primary");
      const switchBack = await waitForElement(
        () => menuItem("Make main agent"),
        "Original agent menu should offer Make main agent.",
      );
      expect(menuItem("Remove from thread")).toBeNull();
      switchBack.click();
      await vi.waitFor(() =>
        expect(
          wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              (request as { type?: string; participantId?: unknown }).type ===
                "thread.participant.update" &&
              (request as { participantId?: unknown }).participantId === null,
          ),
        ).toMatchObject({ participantId: null, makeMain: true }),
      );
    } finally {
      useRoomRecipientStore.getState().choose(THREAD_REF, null);
      await mounted.cleanup();
    }
  });

  it("swaps an added agent with main in a new draft thread", async () => {
    const astraId = "7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d" as ThreadParticipantId;
    setDraftThreadWithoutWorktree();
    const draftStore = useComposerDraftStore.getState();
    draftStore.setModelSelection(THREAD_REF, {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.6-sol",
    });
    draftStore.setDraftRoom(THREAD_REF, {
      agentRole: "Builder",
      agents: [
        {
          id: astraId,
          handle: "gpt-6-astra",
          role: "Reviewer",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6-astra",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
        },
      ],
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      configureFixture: withCodexModels,
      snapshot: createDraftOnlySnapshot(),
    });

    try {
      const pill = (id: string) =>
        document.querySelector<HTMLElement>(`[data-room-agent-row="${id}"]`);
      const menuItem = (text: string) =>
        [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
          (item) => item.textContent === text,
        ) ?? null;

      const picker = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('[data-chat-provider-model-picker="true"]'),
        "Unable to find the composer's model picker.",
      );
      picker.click();
      await waitForElement(() => pill(astraId), "Unable to find draft astra's pill.");

      // Select the added agent first, then swap it with main.
      pill(astraId)!.click();
      await vi.waitFor(() => expect(pill(astraId)?.getAttribute("aria-checked")).toBe("true"));

      pill(astraId)!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }),
      );
      (
        await waitForElement(
          () => menuItem("Make main agent"),
          "Draft non-main pill should offer Make main agent.",
        )
      ).click();

      await vi.waitFor(() => {
        expect(pill("primary")?.textContent).toContain("Reviewer");
        expect(pill("primary")?.textContent).toContain("main");
        expect(pill("primary")?.getAttribute("aria-checked")).toBe("true");
        expect(pill(astraId)?.textContent).toContain("Builder");
      });
      // Draft swaps stay local until the first message creates the thread.
      expect(
        wsRequests.some(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            (request as { type?: string }).type === "thread.participant.update",
        ),
      ).toBe(false);

      const updatedDraft = useComposerDraftStore.getState();
      expect(
        updatedDraft.getComposerDraft(THREAD_REF)?.modelSelectionByProvider[
          ProviderInstanceId.make("codex")
        ],
      ).toEqual({
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6-astra",
        options: [{ id: "reasoningEffort", value: "high" }],
      });
      expect(updatedDraft.getDraftThread(THREAD_REF)?.room).toMatchObject({
        agentRole: "Reviewer",
        agents: [
          {
            id: astraId,
            role: "Builder",
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5.6-sol",
            },
          },
        ],
      });

      // The swapped-out old main is now a regular removable draft agent.
      pill(astraId)!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }),
      );
      await waitForElement(
        () => menuItem("Remove from thread"),
        "Swapped-out old main in a draft should be removable.",
      );
    } finally {
      useRoomRecipientStore.getState().choose(THREAD_REF, null);
      await mounted.cleanup();
    }
  });

  it("shows the context window of the room agent a message is going to", async () => {
    const astraId = "7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d" as ThreadParticipantId;
    const base = createSnapshotForTargetUser({
      targetMessageId: "msg-user-room-context" as MessageId,
      targetText: "room context target",
    });
    const reading = (
      id: string,
      usedTokens: number,
      at: number,
      participantId?: ThreadParticipantId,
    ) => ({
      id: EventId.make(id),
      tone: "info" as const,
      kind: "context-window.updated",
      summary: "Context window updated",
      payload: { usedTokens, maxTokens: 128_000 },
      turnId: `turn-${id}` as TurnId,
      ...(participantId !== undefined ? { participantId } : {}),
      createdAt: isoAt(at),
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      configureFixture: withCodexModels,
      snapshot: {
        ...base,
        threads: base.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                participants: [
                  {
                    id: astraId,
                    handle: "agent-2",
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("codex"),
                      model: "gpt-6-astra",
                    },
                    joinedAt: NOW_ISO,
                    leftAt: null,
                  },
                ],
                // The thread's own agent's reading, then astra's, the latest.
                activities: [reading("own", 32_000, 200), reading("astra", 64_000, 210, astraId)],
              }
            : thread,
        ),
      },
    });

    try {
      const meterLabel = () =>
        document
          .querySelector<HTMLElement>('button[aria-label^="Context window"]')
          ?.getAttribute("aria-label") ?? "";
      await vi.waitFor(() => expect(meterLabel()).toMatch(/^Context window 25(\.0)?% used/), {
        timeout: 8_000,
        interval: 16,
      });

      // Sending to astra: the meter shows astra's own context.
      const picker = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('[data-chat-provider-model-picker="true"]'),
        "Unable to find the composer's model picker.",
      );
      picker.click();
      const astraOption = await waitForElement(
        () =>
          [...document.querySelectorAll<HTMLElement>("[data-room-agent-row]")].find((option) =>
            option.textContent?.includes("gpt-6-astra"),
          ) ?? null,
        "Unable to find astra among the model picker's agents.",
      );
      astraOption.click();
      await vi.waitFor(() => expect(meterLabel()).toMatch(/^Context window 50(\.0)?% used/), {
        timeout: 8_000,
        interval: 16,
      });
      // The model list now belongs to astra: a pick moves it, so it says so,
      // and no number shortcut can move it by accident.
      picker.click();
      await waitForElement(
        () => document.querySelector('[data-model-row-action="switch"]'),
        "The model list should offer to switch the added agent's model.",
      );
      expect(document.querySelector(".model-picker-list kbd")).toBeNull();
    } finally {
      // The choice outlives the view; later tests start from the thread's own agent.
      useRoomRecipientStore.getState().choose(THREAD_REF, null);
      await mounted.cleanup();
    }
  });

  it("asks the user about an agent's invite above the message box, and sends the answer", async () => {
    const guestId = "5c4d3e2f-1a0b-4c9d-8e7f-6a5b4c3d2e1f" as ThreadParticipantId;
    const requestId = "invite-request-1" as RoomAgentRequestId;
    const inviteMessageId = "msg-invite-1" as MessageId;
    const base = createSnapshotForTargetUser({
      targetMessageId: "msg-user-invite" as MessageId,
      targetText: "invite target",
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      // The invited model offers reasoning levels, and the invite names one.
      configureFixture: (nextFixture) => {
        const [codexProvider] = nextFixture.serverConfig.providers;
        if (!codexProvider) return;
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          providers: [
            {
              ...codexProvider,
              models: [
                ...codexProvider.models,
                {
                  slug: "gpt-6-astra",
                  name: "GPT-6 Astra",
                  isCustom: false,
                  capabilities: createModelCapabilities({
                    optionDescriptors: [
                      {
                        id: "reasoningEffort",
                        label: "Reasoning",
                        type: "select" as const,
                        options: [
                          { id: "medium", label: "Medium", isDefault: true },
                          { id: "xhigh", label: "Extra High" },
                        ],
                      },
                    ],
                  }),
                },
              ],
            },
            ...nextFixture.serverConfig.providers.slice(1),
          ],
        };
      },
      snapshot: {
        ...base,
        threads: base.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                participants: [
                  {
                    id: guestId,
                    handle: "GPT-6 Astra",
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("codex"),
                      model: "gpt-6-astra",
                      options: [{ id: "reasoningEffort", value: "xhigh" }],
                    },
                    joinedAt: NOW_ISO,
                    leftAt: NOW_ISO,
                    guest: true,
                  },
                ],
                messages: [
                  ...thread.messages,
                  {
                    id: inviteMessageId,
                    role: "user" as const,
                    text: "Check the retry math.",
                    participantId: guestId,
                    fromAgent: { participantId: null },
                    requestId,
                    requestKind: "invite" as const,
                    invite: {
                      reason: "A second model should check the backoff.",
                      suggestion: "review" as const,
                      billing: {
                        instanceId: ProviderInstanceId.make("codex"),
                        label: "Codex · ChatGPT Pro",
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
                  requestsSinceUser: 1,
                  open: [
                    {
                      requestId,
                      kind: "invite" as const,
                      from: { participantId: null },
                      to: { participantId: guestId },
                      callerTurnId: "turn-invite" as TurnId,
                      chainEpoch: 0,
                      status: "awaiting_user" as const,
                      requestMessageId: inviteMessageId,
                      sideTurnId: "0d9e8f7a-6b5c-4d3e-8f1a-2b3c4d5e6f01" as SideTurnId,
                      createdAt: isoAt(300),
                    },
                  ],
                },
              }
            : thread,
        ),
      },
    });

    try {
      const panel = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-testid="agent-invite-panel"]'),
        "Unable to find the invite card.",
      );
      expect(panel.textContent).toContain("A second model should check the backoff.");
      // What the user is agreeing to pay for: the level, then who bills it.
      await vi.waitFor(() =>
        expect(panel.textContent).toContain("Extra High reasoning · Codex · ChatGPT Pro"),
      );
      // Not a room yet: saying yes to a teammate is said to end revert.
      expect(panel.textContent).toContain("revert turns off for good");
      expect(
        document.querySelector('[data-room-agent-message="invite"] [data-room-invite-status]')
          ?.textContent,
      ).toBe("wants a review, waiting for you");

      const reviewOnly = [...panel.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent === "Review only",
      );
      reviewOnly?.click();
      await vi.waitFor(
        () =>
          expect(
            wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                (request as { type?: string }).type === "thread.agent-invite.respond",
            ),
          ).toMatchObject({ requestId, choice: "review" }),
        { timeout: 8_000, interval: 16 },
      );
      // The server took the answer, but the thread has not caught up yet, so
      // the card is still there. It says what it is doing in place of the
      // buttons: a second answer in that gap would be refused as an invite
      // already answered.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(document.querySelector('[data-testid="agent-invite-panel"]')).toBe(panel);
      expect(panel.querySelector('[data-testid="agent-invite-answering"]')?.textContent).toBe(
        "Asking GPT-6 Astra for a review…",
      );
      expect(
        [...panel.querySelectorAll<HTMLButtonElement>("button")].filter((button) =>
          ["Not now", "Add to thread", "Review only"].includes(button.textContent ?? ""),
        ),
      ).toEqual([]);
    } finally {
      await mounted.cleanup();
    }
  });

  it("marks a message with the account that wrote it here, never one it was moved with", async () => {
    const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
    const wroteAs = { agentModels: { primary: { modelSelection: codex, nameIndex: 1 } } };
    const base = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("msg-user-moved"),
      targetText: "Go on from there.",
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      configureFixture: (next) => {
        const [provider] = next.serverConfig.providers;
        next.serverConfig = {
          ...next.serverConfig,
          providers: [{ ...provider!, displayName: "Codex · Work", accentColor: "#00347D" }],
        };
      },
      snapshot: {
        ...base,
        threads: base.threads.map((thread) => ({
          ...thread,
          movedFrom: {
            environmentId: EnvironmentId.make("environment-other"),
            label: "Mac mini",
            threadId: ThreadId.make("thread-there"),
            movedAt: isoAt(2),
          },
          messages: [
            // From before messages recorded who wrote them.
            {
              ...createAssistantMessage({
                id: MessageId.make("moved-old-answer"),
                text: "Written there long ago.",
                offsetSeconds: 0,
              }),
              turnId: TurnId.make("turn-there"),
              imported: true as const,
            },
            {
              ...createUserMessage({
                id: MessageId.make("msg-user-there"),
                text: "And then?",
                offsetSeconds: 0.5,
              }),
              imported: true as const,
            },
            {
              ...createAssistantMessage({
                id: MessageId.make("moved-answer"),
                text: "Written on the other computer.",
                offsetSeconds: 1,
              }),
              ...wroteAs,
              imported: true as const,
            },
            createUserMessage({
              id: MessageId.make("msg-user-moved"),
              text: "Go on from there.",
              offsetSeconds: 2,
            }),
            {
              ...createAssistantMessage({
                id: MessageId.make("local-answer"),
                text: "Written on this one.",
                offsetSeconds: 3,
              }),
              ...wroteAs,
            },
          ],
        })),
      },
    });
    try {
      await expect.element(page.getByText("Written on this one.")).toBeVisible();
      const rowOf = (id: string) => document.querySelector(`[data-message-id="${id}"]`);
      const markOn = (id: string) =>
        rowOf(id)?.querySelector<HTMLElement>("[data-account-mark]")?.dataset.accountMark;
      await vi.waitFor(() => expect(markOn("local-answer")).toBe("W"));
      const logoOn = (id: string) => rowOf(id)?.querySelector("svg")?.innerHTML;
      for (const moved of ["moved-old-answer", "moved-answer"]) {
        expect(logoOn(moved)).toBe(logoOn("local-answer"));
        expect(markOn(moved)).toBeUndefined();
      }
    } finally {
      await mounted.cleanup();
    }
  });

  it.each([
    { chat: "a chat", participants: [] },
    {
      chat: "a room",
      participants: [
        {
          id: "7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d" as ThreadParticipantId,
          handle: "agent-2",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
          joinedAt: NOW_ISO,
          leftAt: null,
        },
      ],
    },
  ])(
    "marks steps with the account that ran them here, never ones $chat was moved with",
    async ({ participants }) => {
      const base = createSnapshotForTargetUser({
        targetMessageId: MessageId.make("msg-user-moved"),
        targetText: "Go on from there.",
      });
      const from = {
        environmentId: EnvironmentId.make("environment-other"),
        label: "Mac mini",
        threadId: ThreadId.make("thread-there"),
        movedAt: isoAt(2),
      };
      const step = (id: string, offsetSeconds: number, turnId: TurnId | null) => ({
        id: EventId.make(id),
        tone: "tool" as const,
        kind: "tool.completed",
        summary: "Ran command",
        payload: {
          itemType: "command_execution",
          toolCallId: `call-${id}`,
          title: "Ran command",
          detail: id,
        },
        turnId,
        createdAt: isoAt(offsetSeconds),
      });
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        configureFixture: (next) => {
          withCodexModels(next);
          const [provider] = next.serverConfig.providers;
          next.serverConfig = {
            ...next.serverConfig,
            providers: [{ ...provider!, displayName: "Codex · Work", accentColor: "#00347D" }],
          };
        },
        snapshot: {
          ...base,
          threads: base.threads.map((thread) => ({
            ...thread,
            participants,
            movedFrom: from,
            messages: [
              createUserMessage({
                id: MessageId.make("msg-user-moved"),
                text: "Go on from there.",
                offsetSeconds: 3,
              }),
            ],
            activities: [
              step("step-there", 1, null),
              {
                id: EventId.make("moved-in"),
                tone: "info" as const,
                kind: "thread.moved-in",
                summary: "Moved here from Mac mini",
                payload: { fromLabel: from.label, movedAt: from.movedAt },
                turnId: null,
                createdAt: isoAt(2),
              },
              {
                id: EventId.make("preparing-here"),
                tone: "info" as const,
                kind: "provider.turn.preparing",
                summary: "Preparing",
                payload: { modelSelection: thread.modelSelection },
                turnId: null,
                createdAt: isoAt(3),
              },
              step("step-here", 4, TurnId.make("turn-here")),
            ],
          })),
        },
      });
      try {
        // The Feed of the steps it came with, above the line the move left, then this turn's.
        const feeds = () => [...document.querySelectorAll("[data-feed]")];
        await vi.waitFor(() =>
          expect(
            feeds().map((feed) =>
              Array.from(
                feed.querySelectorAll<HTMLElement>("[data-account-mark]"),
                (mark) => mark.dataset.accountMark,
              ),
            ),
          ).toEqual([[], ["W", "W"]]),
        );
        const [there, here] = feeds().map((feed) => feed.querySelector("svg")?.innerHTML);
        expect(there).toBe(here);
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("asks before an agent starts threads, and names the thread whose answer came back", async () => {
    const base = createSnapshotForTargetUser({
      targetMessageId: "msg-user-child-threads" as MessageId,
      targetText: "child threads target",
    });
    const childThreadId = "thread-child-changelog" as ThreadId;
    const batchId = ChildRequestBatchId.make("batch-1");
    const parentThread = base.threads.find((thread) => thread.id === THREAD_ID)!;
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      // The thread for the linked computer runs on a model with reasoning levels,
      // and on that computer's "codex", not on the account here with that id.
      configureFixture: (nextFixture) => {
        const [codexProvider] = nextFixture.serverConfig.providers;
        if (!codexProvider) return;
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          providers: [
            {
              ...codexProvider,
              displayName: "Codex · Work",
              accentColor: "#00347D",
              models: [
                ...codexProvider.models,
                {
                  slug: "gpt-6.1-sol",
                  name: "GPT-6.1 Sol",
                  isCustom: false,
                  capabilities: createModelCapabilities({
                    optionDescriptors: [
                      {
                        id: "reasoningEffort",
                        label: "Reasoning",
                        type: "select" as const,
                        options: [
                          { id: "low", label: "Low", isDefault: true },
                          { id: "xhigh", label: "Extra High" },
                        ],
                      },
                    ],
                  }),
                },
              ],
            },
            ...nextFixture.serverConfig.providers.slice(1),
          ],
        };
      },
      snapshot: {
        ...base,
        threads: [
          ...base.threads.map((thread) =>
            thread.id === THREAD_ID
              ? {
                  ...thread,
                  messages: [
                    ...thread.messages,
                    {
                      id: "msg-child-report" as MessageId,
                      role: "user" as const,
                      text: "The changelog is written:\n\n```text\n0.7.1: replies read as markdown\n```",
                      fromThread: {
                        threadId: childThreadId,
                        requestId: ChildRequestId.make("request-earlier"),
                        kind: "report" as const,
                      },
                      turnId: null,
                      streaming: false,
                      createdAt: isoAt(300),
                      updatedAt: isoAt(300),
                    },
                    {
                      id: "msg-remote-child-report" as MessageId,
                      role: "user" as const,
                      text: "The Windows build passed.",
                      fromThread: {
                        threadId: "thread-child-windows-build" as ThreadId,
                        requestId: ChildRequestId.make("request-windows-build"),
                        kind: "report" as const,
                        environmentId: EnvironmentId.make("environment-windows"),
                      },
                      turnId: null,
                      streaming: false,
                      createdAt: isoAt(302),
                      updatedAt: isoAt(302),
                    },
                    {
                      id: "msg-never-made-report" as MessageId,
                      role: "user" as const,
                      text: "Couldn't start 'Tidy the docs': Couldn't set up its worktree: disk full",
                      fromThread: {
                        threadId: "thread-child-never-made" as ThreadId,
                        requestId: ChildRequestId.make("request-never-made"),
                        kind: "report" as const,
                        neverMade: true,
                      },
                      turnId: null,
                      streaming: false,
                      createdAt: isoAt(304),
                      updatedAt: isoAt(304),
                    },
                  ],
                  childRequests: {
                    ...EMPTY_CHILD_REQUEST_STATE,
                    startsSinceUser: 1,
                    // A child on a computer this app has no thread list for.
                    remoteChildren: [
                      {
                        environmentId: EnvironmentId.make("environment-windows"),
                        label: "Windows PC",
                        threadId: "thread-child-windows-build" as ThreadId,
                        handle: "Codex",
                        title: "Check the Windows build",
                        attachmentEpoch: 0,
                        cachedStatus: "idle",
                        updatedAt: isoAt(300),
                      },
                    ],
                    open: [
                      {
                        requestId: ChildRequestId.make("request-start-1"),
                        batchId,
                        kind: "start" as const,
                        from: { participantId: null },
                        callerTurnId: "turn-start" as TurnId,
                        deliveryEpoch: 0,
                        status: "awaiting_user" as const,
                        childThreadId: "thread-child-flake" as ThreadId,
                        childMessageId: "msg-child-flake" as MessageId,
                        launch: {
                          title: "Fix the flaky cleanup test",
                          prompt: "Find out why the cleanup test flakes.",
                          modelSelection: {
                            instanceId: ProviderInstanceId.make("codex"),
                            model: "gpt-5",
                          },
                          runtimeMode: "full-access" as const,
                          interactionMode: "default" as const,
                          reportBack: true,
                          runSetup: true,
                          workspace: { kind: "project_folder" as const },
                        },
                        createdAt: isoAt(301),
                      },
                      {
                        requestId: ChildRequestId.make("request-start-review"),
                        batchId,
                        kind: "start" as const,
                        from: { participantId: null },
                        callerTurnId: "turn-start" as TurnId,
                        deliveryEpoch: 0,
                        status: "awaiting_user" as const,
                        childThreadId: "thread-child-review" as ThreadId,
                        childMessageId: "msg-child-review" as MessageId,
                        launch: {
                          title: "Review the changelog",
                          prompt: "Review the uncommitted changelog.",
                          modelSelection: {
                            instanceId: ProviderInstanceId.make("codex"),
                            model: "gpt-5",
                          },
                          runtimeMode: "approval-required" as const,
                          interactionMode: "default" as const,
                          reportBack: true,
                          runSetup: false,
                          workspace: { kind: "project_folder" as const },
                          checkout: {
                            threadId: childThreadId,
                            title: "Write the changelog",
                            worktreePath: "/repo/worktrees/changelog",
                            branch: "docs/changelog",
                          },
                        },
                        createdAt: isoAt(301),
                      },
                      {
                        requestId: ChildRequestId.make("request-start-2"),
                        batchId,
                        kind: "start" as const,
                        from: { participantId: null },
                        callerTurnId: "turn-start" as TurnId,
                        deliveryEpoch: 0,
                        status: "awaiting_user" as const,
                        childThreadId: "thread-child-remote" as ThreadId,
                        childMessageId: "msg-child-remote" as MessageId,
                        launch: {
                          title: "Run the Windows installer tests",
                          prompt: "Run the installer tests on Windows.",
                          modelSelection: {
                            instanceId: ProviderInstanceId.make("codex"),
                            model: "gpt-6.1-sol",
                            options: [{ id: "reasoningEffort", value: "xhigh" }],
                          },
                          runtimeMode: "full-access" as const,
                          interactionMode: "default" as const,
                          reportBack: true,
                          runSetup: true,
                          workspace: {
                            kind: "remote" as const,
                            projectKey: "github.com/example/repo",
                            checkout: "worktree" as const,
                          },
                          target: {
                            environmentId: EnvironmentId.make("environment-windows"),
                            label: "Windows PC",
                          },
                        },
                        createdAt: isoAt(301),
                      },
                    ],
                  },
                }
              : thread,
          ),
          {
            ...parentThread,
            id: childThreadId,
            title: "Write the changelog",
            messages: [],
            parentThreadId: THREAD_ID,
            attachedToParent: true,
          },
        ],
      },
    });

    try {
      const panel = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-testid="child-threads-panel"]'),
        "Unable to find the approval card.",
      );
      expect(panel.textContent).toContain("wants to start 3 threads");
      expect(panel.textContent).toContain("Fix the flaky cleanup test");
      // No git to isolate it in: the card says it shares the folder.
      expect(panel.textContent).toContain("shares this folder");
      // One put in another thread's checkout names that thread, and its
      // access where the agent asked for less than its own.
      const review = [...panel.querySelectorAll('[data-testid="child-threads-panel-thread"]')].find(
        (row) => row.textContent?.includes("Review the changelog"),
      );
      expect(review?.querySelector("[data-child-thread-checkout]")?.textContent).toBe(
        "in\u00a0Write the changelog's checkout",
      );
      expect(review?.querySelector("[data-child-thread-access]")?.textContent).toBe("Supervised");
      // One for a linked computer says where it would run, and at the
      // reasoning the agent settled for it there.
      expect(panel.textContent).toContain("on Windows PC");
      const rows = [...panel.querySelectorAll('[data-testid="child-threads-panel-thread"]')];
      expect(rows.at(-1)?.querySelector("[data-child-thread-reasoning]")?.textContent).toBe(
        "Extra High",
      );
      expect(rows.map((row) => row.querySelector("[data-account-mark]") !== null)).toEqual([
        true,
        true,
        false,
      ]);
      // The answer that came back is the child's, never the user's.
      const reportOf = (text: string) =>
        [...document.querySelectorAll('[data-thread-message="report"]')].find((report) =>
          report.textContent?.includes(text),
        );
      expect(
        reportOf("The changelog is written")?.querySelector("[data-thread-message-author]")
          ?.textContent,
      ).toBe("Write the changelog");
      // An agent wrote it: it shows folded to its first line, and opens to
      // markdown, a code block and no fences.
      const report = reportOf("The changelog is written")!;
      const fold = report.querySelector<HTMLButtonElement>("[data-agent-message-fold]");
      expect(fold?.textContent).toBe("The changelog is written:");
      expect(report.querySelector(".chat-markdown pre")).toBeNull();
      fold?.click();
      await vi.waitFor(() =>
        expect(report.querySelector(".chat-markdown pre")?.textContent).toContain(
          "0.7.1: replies read as markdown",
        ),
      );
      expect(report.textContent).not.toContain("```");
      // One from a linked computer is named from the parent's own record, with
      // the computer it ran on; the app has no thread there to open.
      const remoteReport = reportOf("The Windows build passed.");
      expect(remoteReport?.querySelector("[data-thread-message-author]")?.textContent).toBe(
        "Check the Windows build",
      );
      expect(remoteReport?.querySelector("[data-thread-message-kind]")?.textContent).toBe(
        "reply from Windows PC",
      );
      expect(remoteReport?.querySelector("button[data-thread-message-author]")).toBeNull();
      // One about a thread whose setup failed before it was made opens nothing.
      const neverMadeReport = reportOf("Couldn't start 'Tidy the docs'");
      expect(neverMadeReport?.querySelector("[data-thread-message-author]")?.textContent).toBe(
        "A thread it asked for",
      );
      expect(neverMadeReport?.querySelector("button[data-thread-message-author]")).toBeNull();

      // This server can't take a partial answer: no checkboxes, and Start
      // answers for the whole batch.
      expect(panel.querySelector('[data-slot="checkbox"]')).toBeNull();
      [...panel.querySelectorAll<HTMLButtonElement>("button")]
        .find((button) => button.textContent === "Start")
        ?.click();
      await vi.waitFor(
        () =>
          expect(
            wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                (request as { type?: string }).type === "thread.child-request.respond",
            ),
          ).toMatchObject({ batchId, choice: "start" }),
        { timeout: 8_000, interval: 16 },
      );
      const respond = wsRequests.find(
        (request) =>
          request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          (request as { type?: string }).type === "thread.child-request.respond",
      ) as { requestIds?: unknown } | undefined;
      expect(respond?.requestIds).toBeUndefined();
    } finally {
      await mounted.cleanup();
    }
  });

  it("starts only the threads left checked, where the server takes a partial answer", async () => {
    const base = createSnapshotForTargetUser({
      targetMessageId: "msg-user-child-select" as MessageId,
      targetText: "child select target",
    });
    const batchId = ChildRequestBatchId.make("batch-select");
    const capabilities = { repositoryIdentity: true, childStartSelection: true };
    const ask = (index: number, title: string) => ({
      requestId: ChildRequestId.make(`request-select-${index}`),
      batchId,
      kind: "start" as const,
      from: { participantId: null },
      callerTurnId: "turn-select" as TurnId,
      deliveryEpoch: 0,
      status: "awaiting_user" as const,
      childThreadId: `thread-child-select-${index}` as ThreadId,
      childMessageId: `msg-child-select-${index}` as MessageId,
      launch: {
        title,
        prompt: `${title}.`,
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        reportBack: true,
        runSetup: true,
        workspace: { kind: "project_folder" as const },
      },
      createdAt: isoAt(301),
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          environment: { ...nextFixture.serverConfig.environment, capabilities },
        };
        nextFixture.welcome = {
          ...nextFixture.welcome,
          environment: { ...nextFixture.welcome.environment, capabilities },
        };
      },
      snapshot: {
        ...base,
        threads: base.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                childRequests: {
                  ...EMPTY_CHILD_REQUEST_STATE,
                  startsSinceUser: 3,
                  open: [
                    ask(1, "Fix the flaky test"),
                    ask(2, "Update the docs"),
                    ask(3, "Bump the version"),
                  ],
                },
              }
            : thread,
        ),
      },
    });
    try {
      const panel = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-testid="child-threads-panel"]'),
        "Unable to find the approval card.",
      );
      const startButton = () =>
        [...panel.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
          button.textContent?.startsWith("Start"),
        );
      expect(startButton()?.textContent).toBe("Start all");
      await page.getByRole("checkbox", { name: "Start Update the docs" }).click();
      await vi.waitFor(() => expect(startButton()?.textContent).toBe("Start 2"));
      startButton()?.click();
      await vi.waitFor(
        () =>
          expect(
            wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                (request as { type?: string }).type === "thread.child-request.respond",
            ),
          ).toMatchObject({
            batchId,
            choice: "start",
            requestIds: ["request-select-1", "request-select-3"],
          }),
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens a thread started on a computer this app can't see, read through the link", async () => {
    const windows = EnvironmentId.make("environment-windows");
    const childId = "thread-child-windows" as ThreadId;
    const childKey = scopedThreadKey(scopeThreadRef(windows, childId));
    const base = createSnapshotForTargetUser({
      targetMessageId: "msg-user-linked-child" as MessageId,
      targetText: "linked child target",
    });
    const reads: Array<Record<string, unknown>> = [];
    const wholeAnswer = `The Windows build passes.\n\n${"Every test ran twice.\n\n".repeat(200)}`;
    let answeredAgain = false;
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...base,
        threads: base.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                childRequests: {
                  ...EMPTY_CHILD_REQUEST_STATE,
                  remoteChildren: [
                    {
                      environmentId: windows,
                      label: "Windows PC",
                      threadId: childId,
                      handle: "Codex",
                      title: "Check the Windows build",
                      attachmentEpoch: 0,
                      cachedStatus: "working",
                      updatedAt: isoAt(300),
                    },
                  ],
                },
              }
            : thread,
        ),
      },
      configureFixture: withLinkedThreadReadFixture,
      resolveRpc: (body) => {
        if (body._tag !== WS_METHODS.linksReadThread) return undefined;
        reads.push(body);
        const answer = {
          messageId: "m-answer",
          sequence: 2,
          at: isoAt(302),
          role: "assistant",
          author: "Codex",
          origin: "agent",
        };
        if (body.messageId === answer.messageId) {
          return {
            outcome: "ok",
            messages: [{ ...answer, text: wholeAnswer }],
            next: 2,
            more: false,
          };
        }
        return {
          outcome: "ok",
          messages: [
            {
              messageId: "m-ask",
              sequence: 1,
              at: isoAt(301),
              role: "user",
              author: "Browser test thread (on Local environment)",
              origin: "thread_request",
              text: "Check the Windows build.",
            },
            {
              ...answer,
              text: "The Windows build passes.",
              clipped: true,
              length: wholeAnswer.length,
            },
            ...(answeredAgain
              ? [
                  {
                    ...answer,
                    messageId: "m-answer-2",
                    sequence: 3,
                    at: isoAt(303),
                    text: "Packaging it now.",
                  },
                ]
              : []),
          ],
          next: 2,
          more: false,
        };
      },
    });
    try {
      const tab = page.getByTestId(`family-tab-${childKey}`);
      await vi.waitFor(() => expect(tab.element()).not.toHaveAttribute("disabled"), {
        timeout: 10_000,
      });
      await tab.click();
      await waitForURL(
        mounted.router,
        (pathname) => pathname.endsWith(`/linked/${windows}/${childId}`),
        "The tab should open the thread read through the link.",
      );
      await expect.element(page.getByText("The Windows build passes.")).toBeVisible();
      await expect.element(page.getByText("Check the Windows build.")).toBeVisible();
      await vi.waitFor(() =>
        expect(
          document
            .querySelector('[data-testid="linked-thread-place"]')
            ?.textContent?.replace(/\s+/g, " "),
        ).toBe("Windows PC·working"),
      );
      expect(reads[0]).toMatchObject({
        parentThreadId: THREAD_ID,
        environmentId: windows,
        threadId: childId,
        limit: 50,
      });
      // A long message is read whole on request, and closed again from anywhere in it.
      const answer = () =>
        document.querySelector<HTMLElement>('[data-linked-message-role="assistant"]')!;
      await page.getByRole("button", { name: /^Show all/ }).click();
      await vi.waitFor(() => expect(answer().textContent).toContain("Every test ran twice."));
      // The next answer does not pull the reader away from the one they opened.
      answeredAgain = true;
      window.dispatchEvent(new Event("visibilitychange"));
      await vi.waitFor(() => expect(document.body.textContent).toContain("Packaging it now."), {
        timeout: 10_000,
      });
      await nextFrames(2);
      expect(page.getByTestId("linked-thread-messages").element().scrollTop).toBe(0);
      const showLess = await waitForElement(
        () => document.querySelector<HTMLElement>("[data-show-less]"),
        "Show less should float over the open message.",
      );
      showLess.click();
      await vi.waitFor(() => expect(answer().textContent).not.toContain("Every test ran twice."));
      expect(document.activeElement?.textContent).toMatch(/^Show all/);

      // The family row stays, with this thread's tab open.
      await vi.waitFor(() =>
        expect(page.getByTestId(`family-tab-${childKey}`).element()).toHaveAttribute(
          "aria-selected",
          "true",
        ),
      );
      await page.getByTestId(`family-tab-${THREAD_KEY}`).click();
      await waitForURL(
        mounted.router,
        (pathname) => pathname.endsWith(`/${THREAD_ID}`),
        "The parent's tab should open the parent again.",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  describe("peer messages", () => {
    const targetThreadId = "peer-release-review" as ThreadId;
    const crossProject = {
      senderProjectId: "project-build" as ProjectId,
      senderProjectTitle: "Build tools",
      targetProjectId: "project-releases" as ProjectId,
      targetProjectTitle: "Releases",
    };
    const proposed: PeerMessageProposal = {
      runtimeAgentId: "fixture-agent",
      requestId: "peer-approval",
      senderThreadId: THREAD_ID,
      targetThreadId,
      targetTitle: "Release review",
      message: "The prototype is ready for the signing check.",
      mode: "wake",
      turnId: "turn-peer" as TurnId,
      participantId: null,
      sessionKey: "fixture-session",
      canRemember: true,
      ceiling: { runtimeMode: "approval-required", interactionMode: "default" },
      createdAt: NOW_ISO,
    };
    const snapshot = (request: PeerMessageProposal) => {
      const base = createSnapshotForTargetUser({
        targetMessageId: "peer-origin" as MessageId,
        targetText: "Let the review session know.",
      });
      return {
        ...base,
        threads: base.threads.map((thread) => ({
          ...thread,
          title: "Signing prototype",
          peerMessages: { pending: [request], receipts: [], inbox: [] },
        })),
      };
    };
    const answers = () =>
      wsRequests.filter(
        (rpc) =>
          rpc._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          rpc["type"] === "thread.peer-message.respond",
      );

    it("picks a peer destination without sending or sharing its transcript", async () => {
      const base = createSnapshotForTargetUser({
        targetMessageId: "current" as MessageId,
        targetText: "Check the build.",
      });
      const chats = [
        [targetThreadId, "Release review", true],
        ["release-docs" as ThreadId, "Release notes", true],
        ["signing" as ThreadId, "Check the signing certificate", false],
        ["child" as ThreadId, "Attached child", false],
      ] as const;
      const snapshot = chats.reduce((state, [id]) => addThreadToSnapshot(state, id), base);
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: {
          ...snapshot,
          projects: [
            { ...base.projects[0]!, title: "Build tools" },
            {
              ...base.projects[0]!,
              id: crossProject.targetProjectId,
              title: crossProject.targetProjectTitle,
            },
          ],
          threads: snapshot.threads.map((thread) => {
            const chat = chats.find(([id]) => id === thread.id);
            if (!chat) return { ...thread, title: "Signing prototype" };
            return {
              ...thread,
              title: chat[1],
              projectId: chat[2] ? crossProject.targetProjectId : thread.projectId,
              ...(chat[1] === "Attached child"
                ? { attachedToParent: true, parentThreadId: THREAD_ID }
                : {}),
              messages: [
                createUserMessage({
                  id: ("private-" + thread.id) as MessageId,
                  text: "Private draft",
                  offsetSeconds: 1,
                }),
              ],
            };
          }),
        },
      });
      try {
        const editor = page.getByTestId("composer-editor");
        await editor.fill("Send the signing results to");
        await userEvent.keyboard("{End}");
        await page.getByRole("button", { name: "Add to message" }).click();
        const action = page.getByText("Chat to message…", { exact: true });
        await expect.element(action).toBeVisible();
        await action.click();
        const dialog = page.getByRole("dialog", { name: "Choose a chat" });
        await expect.element(dialog.getByText("Release review")).toBeVisible();
        expect(dialog.getByText("Attached child").query()).toBeNull();
        expect(dialog.getByText("Signing prototype").query()).toBeNull();
        await page.getByPlaceholder("Search chats and projects").fill("releases review");
        await expect.element(dialog.getByText("Release notes")).not.toBeInTheDocument();
        await userEvent.keyboard("{Enter}");
        const remove = page.getByRole("button", { name: "Remove Releases / Release review" });
        await expect.element(remove).toBeVisible();
        expect(composerDraftFor(THREAD_ID)?.prompt).toBe(
          "Send the signing results to @thread_peer_send(targetProjectId=project-releases,threadId=peer-release-review) ",
        );
        expect(answers()).toEqual([]);
        const sent = () =>
          wsRequests.find(
            (r) =>
              r._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              (r.type === "thread.turn.start" || r.type === "thread.follow-up.submit"),
          );
        expect(sent()).toBeUndefined();
        await expect.element(editor).toHaveFocus();
        await userEvent.keyboard("{Enter}");
        await vi.waitFor(() =>
          expect(sent()).toMatchObject({
            threadId: THREAD_ID,
            titleSeed: "Send the signing results to another chat",
            message: {
              text: "Send the signing results to @thread_peer_send(targetProjectId=project-releases,threadId=peer-release-review)",
            },
          }),
        );
        await expect
          .element(page.getByText("Releases / Release review", { exact: true }))
          .toBeVisible();
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps higher-access chats and existing recipients out of keyboard selection", async () => {
      const base = addThreadToSnapshot(
        addThreadToSnapshot(
          createSnapshotForTargetUser({
            targetMessageId: "current" as MessageId,
            targetText: "Check the build.",
          }),
          targetThreadId,
        ),
        "restricted" as ThreadId,
      );
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: {
          ...base,
          threads: base.threads.map((thread) => ({
            ...thread,
            title: thread.id === targetThreadId ? "Release review" : "Signing",
            runtimeMode: thread.id === "restricted" ? "full-access" : "approval-required",
          })),
        },
      });
      try {
        const open = async () => {
          await page.getByRole("button", { name: "Add to message" }).click();
          await page.getByText("Chat to message…", { exact: true }).click();
          const dialog = page.getByRole("dialog", { name: "Choose a chat" });
          await expect.element(dialog.getByText("Has more access than this chat")).toBeVisible();
          return dialog;
        };
        const picker = await open();
        await expect.element(picker.getByRole("option").getByText("Release review")).toBeVisible();
        await userEvent.keyboard("{Enter}");
        await expect
          .element(page.getByRole("button", { name: "Remove Project / Release review" }))
          .toBeVisible();
        const reopened = await open();
        await expect.element(reopened.getByText("Already in draft")).toBeVisible();
        expect(reopened.getByRole("option").query()).toBeNull();
        await userEvent.keyboard("{Escape}");
        await expect.element(page.getByTestId("composer-editor")).toHaveFocus();
      } finally {
        await mounted.cleanup();
      }
    });

    const approvalCases = [
      {
        decision: "allowSession",
        label: "Allow this session",
        mode: "wake",
        cross: true,
      },
      {
        decision: "deny",
        label: "Deny",
        mode: "quiet",
        cross: false,
      },
    ] as const;
    it.each(approvalCases)(
      "reviews and records $decision (cross-project: $cross)",
      async ({ decision, label, mode, cross }) => {
        const request = {
          ...proposed,
          mode,
          canRemember: decision !== "deny",
          ...(cross ? { crossProject } : {}),
        };
        const mounted = await mountChatView({
          viewport: DEFAULT_VIEWPORT,
          snapshot: snapshot(request),
        });
        try {
          const card = await waitForElement(
            () => document.querySelector<HTMLElement>('section[aria-label="Message approval"]'),
            "The pending message did not reach the composer.",
          );
          expect(card.textContent).toContain("Signing prototype");
          expect(card.textContent).toContain(request.targetTitle);
          expect(card.textContent).toContain(
            mode === "wake" ? "Wake if idle, queue if busy" : "Leave a quiet note",
          );
          expect(card.querySelector("blockquote")?.textContent).toBe(request.message);
          expect(card.textContent?.includes("any eligible chat in this project")).toBe(
            request.canRemember && !cross,
          );
          if (cross) {
            const [from, to] = card.querySelectorAll("dd");
            expect(from?.textContent).toBe("Build tools / Signing prototype");
            expect(to?.textContent).toBe("Releases / Release review");
            expect(card.textContent?.includes("this chat only")).toBe(request.canRemember);
          }
          const controls = [...card.querySelectorAll("button")];
          expect(controls.some((button) => button.textContent === "Allow this session")).toBe(
            request.canRemember,
          );
          const button = controls.find((item) => item.textContent === label)!;
          button.click();
          button.click();
          await vi.waitFor(() =>
            expect(answers()).toEqual([
              expect.objectContaining({
                threadId: THREAD_ID,
                requestId: request.requestId,
                decision,
              }),
            ]),
          );
          if (cross) {
            expect(answers()[0]?.["confirmedTargetProjectId"]).toBe(crossProject.targetProjectId);
          } else {
            expect(answers()[0]).not.toHaveProperty("confirmedTargetProjectId");
          }
          rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
            kind: "event",
            event: {
              sequence: fixture.snapshot.snapshotSequence + 1,
              eventId: EventId.make("peer-resolved"),
              aggregateKind: "thread",
              aggregateId: THREAD_ID,
              occurredAt: NOW_ISO,
              commandId: null,
              causationEventId: null,
              correlationId: null,
              metadata: {},
              type: "thread.peer-message-resolved",
              payload: {
                threadId: THREAD_ID,
                receipt: {
                  proposal: request,
                  decision: cross && decision === "allowSession" ? "allowOnce" : decision,
                  ...(cross && decision === "allowSession"
                    ? { destinationGrantCeiling: request.ceiling }
                    : {}),
                  createdAt: NOW_ISO,
                },
              },
            },
          });
          await vi.waitFor(() => expect(card.isConnected).toBe(false));
          const destination = cross ? "Releases / Release review" : "Release review";
          const receiptText = {
            allowSession: `Message sent to ${destination}. ${cross ? "Session approval saved for this destination chat." : "Session approval saved."}`,
            deny: `Quiet message to ${destination} denied.`,
          }[decision];
          await expect
            .element(page.getByRole("status").filter({ hasText: receiptText }))
            .toBeVisible();
        } finally {
          await mounted.cleanup();
        }
      },
    );

    it("keeps a dismissed receipt hidden on reopen and shows the next one", async () => {
      const receipt = { proposal: proposed, decision: "allowSession" as const, createdAt: NOW_ISO };
      const line = <PeerMessageReceiptLine threadKey={THREAD_KEY} receipt={receipt} />;
      const first = await render(line);
      const dismiss = page.getByRole("button", { name: "Dismiss message receipt" });
      await dismiss.click();
      await expect.element(page.getByRole("status")).not.toBeInTheDocument();
      await first.unmount();

      const reopened = await render(line);
      await expect.element(page.getByRole("status")).not.toBeInTheDocument();
      await reopened.rerender(
        <PeerMessageReceiptLine
          threadKey={THREAD_KEY}
          receipt={{ ...receipt, proposal: { ...proposed, requestId: "peer-next" } }}
        />,
      );
      await expect.element(page.getByRole("status")).toBeVisible();
      await reopened.unmount();
    });

    it("tells the user when another decision reached the host before their tap", async () => {
      const mounted = await mountChatView({
        viewport: PHONE_VIEWPORT,
        snapshot: snapshot(proposed),
      });
      try {
        const api = readEnvironmentApi(LOCAL_ENVIRONMENT_ID)!;
        const dispatchCommand = vi.fn().mockRejectedValue(new Error(PEER_MESSAGE_ALREADY_DECIDED));
        __setEnvironmentApiOverrideForTests(LOCAL_ENVIRONMENT_ID, {
          ...api,
          orchestration: { ...api.orchestration, dispatchCommand },
        });
        await page.getByRole("button", { name: "Deny" }).click();
        await expect
          .element(page.getByText("This message request was already settled", { exact: true }))
          .toBeVisible();
        expect(dispatchCommand).toHaveBeenCalledTimes(1);
      } finally {
        __resetEnvironmentApiOverridesForTests();
        await mounted.cleanup();
      }
    });

    it("shows an incoming quiet message while the recipient is idle", async () => {
      const snapshot = createSnapshotForTargetUser({
        targetMessageId: "peer-target" as MessageId,
        targetText: "Check the release notes.",
      });
      const mounted = await mountChatView({ viewport: PHONE_VIEWPORT, snapshot });
      try {
        await waitForThreadDetailSubscription(THREAD_ID);
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "event",
          event: {
            sequence: snapshot.snapshotSequence + 1,
            eventId: EventId.make("peer-quiet"),
            aggregateKind: "thread",
            aggregateId: THREAD_ID,
            occurredAt: NOW_ISO,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "thread.peer-message-received",
            payload: {
              threadId: THREAD_ID,
              incoming: {
                requestId: "quiet-note",
                senderThreadId: targetThreadId,
                senderTitle: "Release review",
                targetThreadId: THREAD_ID,
                mode: "quiet",
                message: "The signing check passed.",
                crossProject,
                ceiling: { runtimeMode: "approval-required", interactionMode: "default" },
                createdAt: NOW_ISO,
              },
            },
          },
        });
        await page.getByText("Quiet messages (1)").click();
        await expect.element(page.getByText("The signing check passed.")).toBeVisible();
        await expect
          .element(page.getByText("From Build tools / Release review", { exact: false }))
          .toBeVisible();
        expect(answers()).toEqual([]);
      } finally {
        await mounted.cleanup();
      }
    });
  });

  describe("an agent's settings change", () => {
    const settingsRequest = (
      id: string,
      changes: OrchestrationSettingsChangeRequest["changes"],
    ): OrchestrationSettingsChangeRequest => ({
      requestId: SettingsChangeRequestId.make(id),
      participantId: null,
      turnId: "turn-settings" as TurnId,
      changes,
      status: "waiting",
      createdAt: isoAt(301),
      noted: false,
    });
    const snapshotWith = (requests: ReadonlyArray<OrchestrationSettingsChangeRequest>) => {
      const base = createSnapshotForTargetUser({
        targetMessageId: "msg-user-settings-change" as MessageId,
        targetText: "switch me to light theme and stop streaming",
      });
      return {
        ...base,
        threads: base.threads.map((thread) =>
          thread.id === THREAD_ID ? { ...thread, settingsRequests: requests } : thread,
        ),
      };
    };
    /** Sends the open thread a live event, as its computer would. */
    let liveSequence = 0;
    const sendLive = <T extends OrchestrationEvent["type"]>(
      type: T,
      payload: Extract<OrchestrationEvent, { type: T }>["payload"],
    ) => {
      liveSequence += 1;
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
        kind: "event",
        event: {
          sequence: fixture.snapshot.snapshotSequence + liveSequence,
          eventId: EventId.make(`evt-settings-change-${liveSequence}`),
          aggregateKind: "thread",
          aggregateId: THREAD_ID,
          occurredAt: NOW_ISO,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type,
          payload,
        },
      });
    };
    const respondRequests = () =>
      wsRequests.filter((request) => request._tag === WS_METHODS.settingsChangeRespond);
    const reportRequests = () =>
      wsRequests.filter((request) => request._tag === WS_METHODS.settingsChangeReportDevice);
    const panel = () =>
      waitForElement(
        () => document.querySelector<HTMLElement>('[data-testid="settings-change-panel"]'),
        "Unable to find the settings change card.",
      );
    const button = (card: HTMLElement, name: string) =>
      [...card.querySelectorAll<HTMLButtonElement>("button")].find(
        (candidate) => candidate.textContent === name,
      )!;
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((settle) => {
        resolve = settle;
      });
      return { promise, resolve };
    };

    it("previews both System modes and commits the pair together after approval", async () => {
      localStorage.setItem("threadlines:theme", "dark");
      const themeAction = {
        kind: "pair",
        light: { kind: "starter", id: "meadow" },
        dark: { kind: "starter", id: "aurora" },
      } as const;
      const request = settingsRequest("settings-request-pair", [
        { place: "appearance.systemThemes", value: themeActionValue(themeAction), themeAction },
      ]);
      const answer = deferred<unknown>();
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: snapshotWith([request]),
        resolveRpc: (body) =>
          body._tag === WS_METHODS.settingsChangeRespond ? answer.promise : undefined,
      });
      try {
        const card = await panel();
        await vi.waitFor(() => expect(card.textContent).toContain("Light → Meadow"));
        expect(card.textContent).toContain("Dark → Aurora");
        expect(card.textContent).toContain("switch from Dark to System");
        expect(card.textContent).toContain("Same theme on all my devices");
        expect(button(card, "Delete")).toBeUndefined();

        await vi.waitFor(() => expect(button(card, "Change").disabled).toBe(false));
        button(card, "Change").click();
        await vi.waitFor(() => expect(respondRequests()).toHaveLength(1));
        expect(readThemeState().committed).toEqual({ kind: "builtin", id: "dark" });
        answer.resolve({ outcome: "changed", makeDeviceChanges: true });
        await vi.waitFor(() => expect(readThemeState().committed).toEqual(themeAction), {
          timeout: 8000,
        });
        expect(readThemeState().systemPair).toEqual(themeAction);
      } finally {
        await mounted.cleanup();
      }
    });

    it.each(["failed", "uncertain"] as const)(
      "keeps the device theme when the live pair result is %s before the answer",
      async (ending) => {
        localStorage.setItem("threadlines:theme", "dark");
        const themeAction = {
          kind: "pair",
          light: { kind: "builtin", id: "light" },
          dark: { kind: "builtin", id: "dark" },
        } as const;
        const request = settingsRequest(`settings-pair-${ending}`, [
          { place: "appearance.systemThemes", value: themeActionValue(themeAction), themeAction },
        ]);
        const answer = deferred<unknown>();
        const mounted = await mountChatView({
          viewport: DEFAULT_VIEWPORT,
          snapshot: snapshotWith([request]),
          resolveRpc: (body) =>
            body._tag === WS_METHODS.settingsChangeRespond ? answer.promise : undefined,
        });
        try {
          const card = await panel();
          await vi.waitFor(() => expect(button(card, "Change").disabled).toBe(false));
          button(card, "Change").click();
          await vi.waitFor(() => expect(respondRequests()).toHaveLength(1));
          const claim = respondRequests()[0]!["claim"] as { claimId: string; deviceLabel: string };
          sendLive("thread.settings-change-claimed", {
            threadId: THREAD_ID,
            requestId: request.requestId,
            claim,
            claimedAt: isoAt(302),
          });
          await vi.waitFor(async () =>
            expect(button(await panel(), "Changing…").disabled).toBe(true),
          );

          sendLive("thread.settings-change-settled", {
            threadId: THREAD_ID,
            requestId: request.requestId,
            ending,
            settledAt: isoAt(303),
          });

          await vi.waitFor(() =>
            expect(document.querySelector('[data-testid="settings-change-panel"]')).toBeNull(),
          );
          expect(readThemePreference()).toBe("dark");
          expect(reportRequests()).toHaveLength(0);
        } finally {
          answer.resolve({ outcome: ending, makeDeviceChanges: false });
          await mounted.cleanup();
        }
      },
    );

    it("shows the active System defaults when a previous pair is remembered", async () => {
      const themeAction = {
        kind: "pair",
        light: { kind: "starter", id: "meadow" },
        dark: { kind: "starter", id: "aurora" },
      } as const;
      rememberSystemPair(themeAction);
      applyThemePick({ kind: "builtin", id: "system" }, null);
      const request = settingsRequest("settings-active-system", [
        { place: "appearance.systemThemes", value: themeActionValue(themeAction), themeAction },
      ]);

      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: snapshotWith([request]),
      });

      try {
        const card = await panel();
        await vi.waitFor(() => expect(card.textContent).toContain("Light → Meadow"));
        expect(card.textContent).toContain("Dark → Aurora");
        expect(card.textContent).toContain("remembers Meadow and Aurora");
        expect(respondRequests()).toHaveLength(0);
      } finally {
        await mounted.cleanup();
      }
    });

    it("identifies the System side that will stay the same", async () => {
      applyThemePick({ kind: "builtin", id: "system" }, null);
      const themeAction = {
        kind: "pair",
        light: { kind: "builtin", id: "light" },
        dark: { kind: "starter", id: "aurora" },
      } as const;
      const request = settingsRequest("settings-same-light", [
        { place: "appearance.systemThemes", value: themeActionValue(themeAction), themeAction },
      ]);
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: snapshotWith([request]),
      });
      try {
        const card = await panel();
        await vi.waitFor(() => expect(card.textContent).toContain("Already Light"));
        expect(card.textContent).toContain("Dark → Aurora");
        expect(respondRequests()).toHaveLength(0);
      } finally {
        await mounted.cleanup();
      }
    });

    const dusk = {
      kind: "library",
      entryId: "dusk-entry",
      hash: "a".repeat(64),
      name: "Dusk",
      revision: 4,
      revisedBy: "desk",
      base: "dark",
    } as const;
    const duskEntry = {
      ...dusk,
      deleted: false,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
      backdropMode: null,
      background: "#251934",
      foreground: "#ede5fa",
      accent: "#cc9aff",
      thumbnail: null,
    };
    const deleteDusk = {
      place: "appearance.themes",
      value: themeActionValue({ kind: "delete", theme: dusk }),
      themeAction: { kind: "delete", theme: dusk },
    } as const;

    it.each([
      { choice: "Not now", allow: false, outcome: "declined", claim: undefined },
      {
        choice: "Delete",
        allow: true,
        outcome: "changed",
        claim: expect.objectContaining({ deleteThemeEntryId: dusk.entryId }),
      },
    ])(
      "confirms only the saved theme shown on the phone card: $choice",
      async ({ choice, allow, outcome, claim }) => {
        const request = settingsRequest(`settings-delete-${choice}`, [deleteDusk]);
        const mounted = await mountChatView({
          viewport: PHONE_VIEWPORT,
          snapshot: snapshotWith([request]),
          resolveRpc: (body) =>
            body._tag === WS_METHODS.settingsChangeRespond
              ? { outcome, makeDeviceChanges: allow }
              : undefined,
        });
        try {
          useThemeLibraryStore.getState().put(LOCAL_ENVIRONMENT_ID, { entries: [duskEntry] });
          const card = await panel();
          await vi.waitFor(() => expect(card.querySelector("[data-theme-preview]")).not.toBeNull());
          expect(card.textContent).toContain("Dusk");
          expect(card.textContent).toContain("every computer");
          expect(button(card, "Change")).toBeUndefined();

          await vi.waitFor(() => expect(button(card, choice).disabled).toBe(false));
          button(card, choice).click();
          await vi.waitFor(() => expect(respondRequests()).toHaveLength(1));
          const sent = respondRequests()[0]!;
          expect(sent.allow).toBe(allow);
          expect(sent.claim).toEqual(claim);
          expect(wsRequests.some((item) => item._tag === WS_METHODS.themesDelete)).toBe(false);
        } finally {
          useThemeLibraryStore.getState().keepOnly(new Set());
          await mounted.cleanup();
        }
      },
    );

    it("distinguishes deleting a remembered System theme from changing the active pair", async () => {
      const current = {
        kind: "pair",
        light: { kind: "starter", id: "meadow" },
        dark: { kind: "starter", id: "aurora" },
      } as const;
      const request = settingsRequest("settings-delete-remembered", [deleteDusk]);
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: snapshotWith([]),
        resolveRpc: (body) =>
          body._tag === WS_METHODS.settingsChangeRespond
            ? { outcome: "changed", makeDeviceChanges: true }
            : undefined,
      });
      try {
        applyThemePick(current, null);
        rememberSystemPair({
          kind: "pair",
          light: { kind: "builtin", id: "light" },
          dark: { ...dusk, environmentId: LOCAL_ENVIRONMENT_ID },
        });
        sendLive("thread.settings-change-requested", { threadId: THREAD_ID, request });
        const card = await panel();
        useThemeLibraryStore.getState().put(LOCAL_ENVIRONMENT_ID, { entries: [duskEntry] });
        await vi.waitFor(() => expect(button(card, "Delete").disabled).toBe(false));
        expect(card.textContent).not.toContain("System will use Dark");
        expect(card.textContent).toContain("clear its remembered System pair");
        expect(card.textContent).toContain("Your current theme will stay the same");

        button(card, "Delete").click();
        await vi.waitFor(() => expect(readThemeState().systemPair).toBeNull());
        expect(readThemeState().committed).toEqual(current);
      } finally {
        useThemeLibraryStore.getState().keepOnly(new Set());
        await mounted.cleanup();
      }
    });

    it("names the saved theme while a trial prevents approval", async () => {
      const request = settingsRequest("settings-delete-trial", [deleteDusk]);
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: snapshotWith([]),
      });
      const trial = startThemeTrial({ choice: { kind: "builtin", id: "light" }, manifest: null });
      try {
        sendLive("thread.settings-change-requested", { threadId: THREAD_ID, request });
        const card = await panel();
        await vi.waitFor(() => expect(card.textContent).toContain("Finish trying the theme"));
        expect(card.textContent).toContain("Dusk");
        expect(button(card, "Delete").disabled).toBe(true);
        expect(respondRequests()).toHaveLength(0);
      } finally {
        endThemeTrial(trial.id);
        await mounted.cleanup();
      }
    });

    it("waits for the first library snapshot before enabling Delete", async () => {
      const request = settingsRequest("settings-delete-loading", [deleteDusk]);
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: snapshotWith([request]),
      });
      const library = useThemeLibraryStore.getState();
      try {
        library.keepOnly(new Set());
        const card = await panel();
        await vi.waitFor(() => expect(card.textContent).toContain("Waiting for this computer"));
        expect(button(card, "Delete").disabled).toBe(true);

        library.put(LOCAL_ENVIRONMENT_ID, { entries: [duskEntry] });

        await vi.waitFor(() => expect(button(card, "Delete").disabled).toBe(false));
        expect(card.textContent).not.toContain("Waiting for this computer");
        expect(respondRequests()).toHaveLength(0);
      } finally {
        library.keepOnly(new Set());
        await mounted.cleanup();
      }
    });

    it("keeps Delete available when the shared theme catches up as the card opens", async () => {
      const request = settingsRequest("settings-delete-catching-up", [deleteDusk]);
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: snapshotWith([request]),
      });
      const library = useThemeLibraryStore.getState();
      try {
        library.keepOnly(new Set());
        const card = await panel();
        await vi.waitFor(() => expect(card.textContent).toContain("Waiting for this computer"));

        // This device was closed when the theme changed elsewhere, so the pick sync applies it now.
        library.put(LOCAL_ENVIRONMENT_ID, { entries: [duskEntry] });
        applyThemePick({ kind: "starter", id: "meadow" }, "light");
        await vi.waitFor(() => expect(button(card, "Delete").disabled).toBe(false));

        // A change after the card can be approved still calls for a new request.
        applyThemePick({ kind: "starter", id: "aurora" }, "dark");
        await vi.waitFor(() => expect(button(card, "Delete").disabled).toBe(true));
        expect(card.textContent).toContain("Ask the agent for a new request");
        expect(respondRequests()).toHaveLength(0);
      } finally {
        library.keepOnly(new Set());
        await mounted.cleanup();
      }
    });

    it("disables Delete when the saved theme changes while the card is open", async () => {
      const request = settingsRequest("settings-delete-stale", [deleteDusk]);
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: snapshotWith([request]),
      });
      try {
        const library = useThemeLibraryStore.getState();
        library.put(LOCAL_ENVIRONMENT_ID, { entries: [duskEntry] });
        const card = await panel();
        await vi.waitFor(() => expect(button(card, "Delete").disabled).toBe(false));
        library.put(LOCAL_ENVIRONMENT_ID, { entries: [{ ...duskEntry, revision: 5 }] });
        await vi.waitFor(() => expect(button(card, "Delete").disabled).toBe(true));
        expect(card.textContent).toContain("Ask the agent for a new request");
        button(card, "Delete").click();
        expect(respondRequests()).toHaveLength(0);
      } finally {
        useThemeLibraryStore.getState().keepOnly(new Set());
        await mounted.cleanup();
      }
    });

    it("shows each setting and where it lands, and makes this device's changes once its claim wins", async () => {
      localStorage.setItem("threadlines:theme", "dark");
      const request = settingsRequest("settings-request-change", [
        { place: "general.streamReplies", value: false, from: true },
        { place: "appearance.theme", value: "light" },
        { place: "general.timeFormat", value: "24-hour" },
      ]);
      const answer = deferred<unknown>();
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: snapshotWith([request]),
        resolveRpc: (body) =>
          body._tag === WS_METHODS.settingsChangeRespond ? answer.promise : undefined,
      });

      try {
        const card = await panel();
        expect(
          card.querySelector('[data-testid="settings-change-panel-heading"]')?.textContent,
        ).toBe("The agent wants to change 3 settings");
        const lines = [
          ...card.querySelectorAll<HTMLElement>('[data-testid="settings-change-panel-line"]'),
        ].map((line) => ({
          name: line.querySelector("[data-place-link]")?.textContent,
          value: line.querySelector("[data-settings-change-value]")?.textContent,
          lands: line.querySelector("[data-settings-change-lands]")?.textContent,
        }));
        expect(lines).toEqual([
          {
            name: "Stream replies",
            value: "On → Off",
            lands: readPrimaryEnvironmentDescriptor()?.label,
          },
          { name: "Theme", value: "Dark → Light", lands: "this device" },
          { name: "Time format", value: "System default → 24-hour", lands: "this device" },
        ]);
        // The names open their rows.
        expect(card.querySelector('a[data-place-link="appearance.theme"]')).not.toBeNull();

        button(card, "Change").click();
        await vi.waitFor(() => expect(respondRequests()).toHaveLength(1), {
          timeout: 8_000,
          interval: 16,
        });
        const sent = respondRequests()[0]!;
        expect(sent).toMatchObject({
          threadId: THREAD_ID,
          requestId: request.requestId,
          allow: true,
          claim: { claimId: expect.any(String), deviceLabel: expect.any(String) },
        });
        // Nothing on this device changes before the claim has won.
        expect(getClientSettings().timestampFormat).toBe("locale");
        expect(readThemePreference()).toBe("dark");

        answer.resolve({ outcome: "changed", makeDeviceChanges: true });
        await vi.waitFor(
          () => {
            expect(getClientSettings().timestampFormat).toBe("24-hour");
            expect(readThemePreference()).toBe("light");
            expect(reportRequests()).toEqual([
              expect.objectContaining({
                threadId: THREAD_ID,
                requestId: request.requestId,
                claimId: (sent["claim"] as { claimId: string }).claimId,
                device: { applied: ["general.timeFormat", "appearance.theme"], failed: [] },
              }),
            ]);
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    });

    it("makes the device changes from the thread when the answer is lost, once", async () => {
      const request = settingsRequest("settings-request-lost", [
        { place: "general.timeFormat", value: "12-hour" },
      ]);
      const answer = deferred<unknown>();
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: snapshotWith([request]),
        resolveRpc: (body) =>
          body._tag === WS_METHODS.settingsChangeRespond ? answer.promise : undefined,
      });

      try {
        button(await panel(), "Change").click();
        await vi.waitFor(() => expect(respondRequests()).toHaveLength(1), {
          timeout: 8_000,
          interval: 16,
        });
        const claim = respondRequests()[0]!["claim"] as { claimId: string; deviceLabel: string };

        // The answer never comes; the thread says this app's claim won.
        sendLive("thread.settings-change-claimed", {
          threadId: THREAD_ID,
          requestId: request.requestId,
          claim,
          claimedAt: isoAt(302),
        });
        await vi.waitFor(
          async () => expect(button(await panel(), "Changing…").disabled).toBe(true),
          { timeout: 8_000, interval: 16 },
        );
        expect(getClientSettings().timestampFormat).toBe("locale");
        sendLive("thread.settings-change-settled", {
          threadId: THREAD_ID,
          requestId: request.requestId,
          ending: "changed",
          settledAt: isoAt(303),
        });
        await vi.waitFor(
          () => {
            expect(getClientSettings().timestampFormat).toBe("12-hour");
            expect(reportRequests()).toHaveLength(1);
            expect(document.querySelector('[data-testid="settings-change-panel"]')).toBeNull();
          },
          { timeout: 8_000, interval: 16 },
        );

        // The answer turns up late: the changes aren't made or reported again.
        answer.resolve({ outcome: "changed", makeDeviceChanges: true });
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(reportRequests()).toHaveLength(1);
      } finally {
        await mounted.cleanup();
      }
    });

    it("changes nothing when another device answered first, and asks for an update it can't make", async () => {
      localStorage.setItem("threadlines:theme", "dark");
      const first = settingsRequest("settings-request-answered", [
        { place: "appearance.theme", value: "light" },
      ]);
      const newer = settingsRequest("settings-request-newer", [
        { place: "general.streamReplies", value: false, from: true },
        { place: "general.settingFromANewerApp", value: true },
      ]);
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: snapshotWith([first, newer]),
        resolveRpc: (body) =>
          body._tag === WS_METHODS.settingsChangeRespond
            ? body["allow"] === true
              ? { outcome: "already_answered", makeDeviceChanges: false }
              : { outcome: "declined", makeDeviceChanges: false }
            : undefined,
      });

      try {
        button(await panel(), "Change").click();
        await vi.waitFor(() => expect(document.body.textContent).toContain("Already answered"), {
          timeout: 8_000,
          interval: 16,
        });
        expect(readThemePreference()).toBe("dark");
        expect(reportRequests()).toHaveLength(0);

        // Its computer settles it: the next card comes up.
        sendLive("thread.settings-change-settled", {
          threadId: THREAD_ID,
          requestId: first.requestId,
          ending: "declined",
          settledAt: isoAt(302),
        });
        await vi.waitFor(
          async () =>
            expect(
              (await panel()).querySelector('[data-testid="settings-change-panel-update"]')
                ?.textContent,
            ).toBe("Update Threadlines on this device to make these changes."),
          { timeout: 8_000, interval: 16 },
        );
        const card = await panel();
        expect(button(card, "Change").disabled).toBe(true);

        // Not now still answers it, and claims nothing.
        button(card, "Not now").click();
        await vi.waitFor(() => expect(respondRequests()).toHaveLength(2), {
          timeout: 8_000,
          interval: 16,
        });
        expect(respondRequests()[1]).toMatchObject({
          threadId: THREAD_ID,
          requestId: newer.requestId,
          allow: false,
        });
        expect(respondRequests()[1]!["claim"]).toBeUndefined();
      } finally {
        await mounted.cleanup();
      }
    });
  });

  describe("an agent's request for a key", () => {
    const CANARY = "sk_test_canary_4f9a";
    const secretRequest = (
      id: string,
      overrides: Partial<OrchestrationSecretRequest> = {},
    ): OrchestrationSecretRequest => ({
      requestId: SecretRequestId.make(id),
      participantId: null,
      turnId: "turn-secret" as TurnId,
      name: "STRIPE_SECRET_KEY",
      reason: "To run the checkout tests against Stripe test mode.",
      use: { kind: "env_file", path: ".env.local" },
      replaces: false,
      status: "waiting",
      createdAt: isoAt(301),
      noted: false,
      ...overrides,
    });
    const snapshotWith = (
      requests: ReadonlyArray<OrchestrationSecretRequest>,
      extraMessages: ReadonlyArray<ReturnType<typeof createUserMessage>> = [],
    ) => {
      const base = createSnapshotForTargetUser({
        targetMessageId: "msg-user-secret-request" as MessageId,
        targetText: "set up stripe",
      });
      return {
        ...base,
        threads: base.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                secretRequests: requests,
                messages: [...thread.messages, ...extraMessages],
              }
            : thread,
        ),
      };
    };
    let liveSequence = 0;
    const sendLive = <T extends OrchestrationEvent["type"]>(
      type: T,
      payload: Extract<OrchestrationEvent, { type: T }>["payload"],
    ) => {
      liveSequence += 1;
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
        kind: "event",
        event: {
          sequence: fixture.snapshot.snapshotSequence + liveSequence,
          eventId: EventId.make(`evt-secret-request-${liveSequence}`),
          aggregateKind: "thread",
          aggregateId: THREAD_ID,
          occurredAt: NOW_ISO,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type,
          payload,
        },
      });
    };
    const respondRequests = () =>
      wsRequests.filter((request) => request._tag === WS_METHODS.secretRequestRespond);
    const panel = () =>
      waitForElement(
        () => document.querySelector<HTMLElement>('[data-testid="secret-request-panel"]'),
        "Unable to find the key card.",
      );
    const field = (card: HTMLElement) =>
      card.querySelector<HTMLInputElement | HTMLTextAreaElement>(
        '[data-testid="secret-request-panel-field"]',
      );
    const button = (card: HTMLElement, name: string) =>
      [...card.querySelectorAll<HTMLButtonElement>("button")].find(
        (candidate) => candidate.textContent === name,
      )!;
    const text = (card: HTMLElement, testId: string) =>
      card.querySelector(`[data-testid="secret-request-panel-${testId}"]`)?.textContent ?? null;
    /** The value as it went over the wire, where the client unwrapped it to encode the frame. */
    const sentValue = (request: Record<string, unknown>) =>
      (request["answer"] as { readonly value?: unknown }).value;
    const claimOf = (request: Record<string, unknown>) => ({
      claimId: request["claimId"] as string,
      deviceLabel: request["deviceLabel"] as string,
    });
    /** Whether the typed value is anywhere the app keeps state. */
    const valueKeptAnywhere = () => {
      const storage = [localStorage, sessionStorage].flatMap((store) =>
        Object.keys(store).map((key) => `${key}=${store.getItem(key) ?? ""}`),
      );
      return (
        storage.some((entry) => entry.includes(CANARY)) ||
        JSON.stringify(useStore.getState()).includes(CANARY)
      );
    };
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((settle) => {
        resolve = settle;
      });
      return { promise, resolve };
    };
    const waitOptions = { timeout: 8_000, interval: 16 };

    it("shows Threadlines' own lines about where the key goes, and Save sends it once", async () => {
      const request = secretRequest("secret-request-save", { replaces: true });
      const answer = deferred<unknown>();
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: snapshotWith([request]),
        resolveRpc: (body) =>
          body._tag === WS_METHODS.secretRequestRespond ? answer.promise : undefined,
      });

      try {
        const card = await panel();
        expect(text(card, "heading")).toMatch(/.+ is asking for a key$/);
        expect(text(card, "name")).toBe("STRIPE_SECRET_KEY");
        expect(text(card, "reason")).toMatch(
          / says: To run the checkout tests against Stripe test mode\.$/,
        );
        const computer = readPrimaryEnvironmentDescriptor()?.label;
        expect(text(card, "replaces")).toBe(
          "Replaces the STRIPE_SECRET_KEY already in .env.local.",
        );
        expect(text(card, "destination")).toBe(
          `Saved as STRIPE_SECRET_KEY in .env.local, in this thread's folder on ${computer}. It stays out of the chat. The agent can read that file.`,
        );
        // A password field no password manager fills or saves, and not part
        // of the message box's form.
        const input = field(card) as HTMLInputElement;
        expect(input.type).toBe("password");
        expect(input.autocomplete).toBe("new-password");
        expect(input.getAttribute("data-1p-ignore")).not.toBeNull();
        expect(input.getAttribute("data-lpignore")).toBe("true");
        expect(input.form).toBeNull();
        expect(button(card, "Save").disabled).toBe(true);
        // The sidebar shows the thread waits on the user.
        const summary = selectSidebarThreadSummaryByRef(useStore.getState(), THREAD_REF);
        expect(summary && resolveThreadStatusPill({ thread: summary })?.label).toBe(
          "Pending Approval",
        );

        await userEvent.fill(input, CANARY);
        const save = button(card, "Save");
        expect(save.disabled).toBe(false);
        save.click();
        save.click();
        await vi.waitFor(() => expect(respondRequests()).toHaveLength(1), waitOptions);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(respondRequests()).toHaveLength(1);
        const sent = respondRequests()[0]!;
        expect(sent).toMatchObject({
          threadId: THREAD_ID,
          requestId: request.requestId,
          claimId: expect.any(String),
          deviceLabel: expect.any(String),
          answer: { type: "save" },
        });
        expect(sentValue(sent)).toBe(CANARY);
        expect(valueKeptAnywhere()).toBe(false);

        // The computer claims and saves it: the card goes.
        sendLive("thread.secret-request-claimed", {
          threadId: THREAD_ID,
          requestId: request.requestId,
          claim: claimOf(sent),
          claimedAt: isoAt(302),
        });
        answer.resolve({ outcome: "saved" });
        sendLive("thread.secret-request-settled", {
          threadId: THREAD_ID,
          requestId: request.requestId,
          ending: "saved",
          savedAt: isoAt(303),
          noted: true,
          settledAt: isoAt(303),
        });
        await vi.waitFor(
          () => expect(document.querySelector('[data-testid="secret-request-panel"]')).toBeNull(),
          waitOptions,
        );
        expect(valueKeptAnywhere()).toBe(false);
      } finally {
        await mounted.cleanup();
      }
    });

    it("keeps the card and the field on a rejected value, and retries under the same claim", async () => {
      const request = secretRequest("secret-request-rejected");
      let calls = 0;
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: snapshotWith([request]),
        resolveRpc: (body) => {
          if (body._tag !== WS_METHODS.secretRequestRespond) return undefined;
          calls += 1;
          return calls === 1
            ? {
                outcome: "rejected",
                detail:
                  "An env file can't hold this value as typed. Ask the agent to request it for its commands instead.",
              }
            : Effect.die(new Error("the socket closed"));
        },
      });

      try {
        const card = await panel();
        await userEvent.fill(field(card)!, CANARY);
        button(card, "Save").click();
        await vi.waitFor(
          () =>
            expect(text(card, "problem")).toBe(
              "An env file can't hold this value as typed. Ask the agent to request it for its commands instead.",
            ),
          waitOptions,
        );
        expect(field(card)?.value).toBe(CANARY);

        // A send that never got its answer keeps the field too, and the
        // next Save is a retry under the same claim.
        button(card, "Save").click();
        await vi.waitFor(
          () =>
            expect(text(card, "problem")).toBe(
              `Couldn't reach ${readPrimaryEnvironmentDescriptor()?.label}. Try again.`,
            ),
          waitOptions,
        );
        expect(field(card)?.value).toBe(CANARY);
        const [first, second] = respondRequests();
        expect(claimOf(second!).claimId).toBe(claimOf(first!).claimId);
      } finally {
        await mounted.cleanup();
      }
    });

    it("clears typed text when the card is replaced or answered on another device, and says why", async () => {
      const first = secretRequest("secret-request-first");
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: snapshotWith([first]),
      });

      try {
        await userEvent.fill(field(await panel())!, CANARY);
        // The agent asks again for the same key: a fresh card, empty.
        const newer = secretRequest("secret-request-newer", { createdAt: isoAt(302) });
        sendLive("thread.secret-request-created", {
          threadId: THREAD_ID,
          request: newer,
          replaces: [first.requestId],
        });
        await vi.waitFor(async () => {
          const card = await panel();
          expect(card.parentElement?.innerHTML).not.toContain(CANARY);
          expect(field(card)?.value).toBe("");
          expect(document.body.textContent).toContain(
            "The agent asked for STRIPE_SECRET_KEY again",
          );
        }, waitOptions);

        // Typed again, then answered on a phone.
        await userEvent.fill(field(await panel())!, CANARY);
        sendLive("thread.secret-request-claimed", {
          threadId: THREAD_ID,
          requestId: newer.requestId,
          claim: { claimId: "claim-phone", deviceLabel: "iPhone" },
          claimedAt: isoAt(303),
        });
        await vi.waitFor(async () => {
          const card = await panel();
          expect(text(card, "status")).toBe("Answered on iPhone");
          expect(field(card)).toBeNull();
        }, waitOptions);
        expect(respondRequests()).toHaveLength(0);
      } finally {
        await mounted.cleanup();
      }
    });

    it("offers to remove edge spaces without trimming, and Not now declines under a claim", async () => {
      const request = secretRequest("secret-request-spaces", {
        use: { kind: "commands" },
      });
      const second = secretRequest("secret-request-second", {
        name: "OPENAI_API_KEY",
        createdAt: isoAt(302),
      });
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: snapshotWith([request, second]),
        resolveRpc: (body) =>
          body._tag === WS_METHODS.secretRequestRespond ? { outcome: "declined" } : undefined,
      });

      try {
        const card = await panel();
        expect(text(card, "position")).toBe("1 of 2");
        expect(text(card, "destination")).toMatch(
          /^Kept in a private file on .+ until .+\. It stays out of the chat\. The agent can read it\.$/,
        );
        // A one-line field would drop the line break of a two-line paste and
        // save an altered key: the paste is refused with the reason instead.
        const pasted = new DataTransfer();
        pasted.setData("text/plain", `${CANARY}\nsecond-line`);
        field(card)!.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: pasted, bubbles: true, cancelable: true }),
        );
        await vi.waitFor(() => expect(text(card, "problem")).toContain("line break"), waitOptions);
        expect(field(card)?.value).toBe("");

        await userEvent.fill(field(card)!, ` ${CANARY} `);
        await vi.waitFor(
          () => expect(text(card, "spaces")).toContain("This starts or ends with a space."),
          waitOptions,
        );
        expect(field(card)?.value).toBe(` ${CANARY} `);
        button(card, "Remove spaces").click();
        await vi.waitFor(() => expect(field(card)?.value).toBe(CANARY), waitOptions);
        expect(text(card, "spaces")).toBeNull();

        button(card, "Not now").click();
        await vi.waitFor(() => expect(respondRequests()).toHaveLength(1), waitOptions);
        expect(respondRequests()[0]).toMatchObject({
          requestId: request.requestId,
          claimId: expect.any(String),
          answer: { type: "decline" },
        });
        expect(sentValue(respondRequests()[0]!)).toBeUndefined();
      } finally {
        await mounted.cleanup();
      }
    });

    it("turns Save off when the connection to the computer isn't encrypted", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: snapshotWith([]),
      });

      try {
        await waitForElement(
          () => document.querySelector<HTMLElement>('[data-chat-composer-form="true"]'),
          "Unable to find the composer.",
        );
        // This app reaches its server by a plain address on the network.
        window.desktopBridge = {
          getLocalEnvironmentBootstrap: () => ({
            httpBaseUrl: "http://192.168.1.20:3773",
            wsBaseUrl: "ws://192.168.1.20:3773",
          }),
        } as unknown as NonNullable<typeof window.desktopBridge>;
        sendLive("thread.secret-request-created", {
          threadId: THREAD_ID,
          request: secretRequest("secret-request-unprotected"),
        });
        const card = await panel();
        expect(text(card, "unprotected")).toBe(
          `The connection to ${readPrimaryEnvironmentDescriptor()?.label} isn't encrypted, so a key can't be sent from here. Answer on that computer.`,
        );
        expect(button(card, "Save").disabled).toBe(true);
        expect(field(card)?.disabled).toBe(true);
      } finally {
        await mounted.cleanup();
      }
    });

    it("draws the saved message as a quiet row, with Remove now while the file is there", async () => {
      const saved = secretRequest("secret-request-saved", {
        use: { kind: "commands" },
        status: "saved",
        claim: { claimId: "claim-1", deviceLabel: "This Mac" },
        savedAt: isoAt(303),
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        settledAt: isoAt(303),
        noted: true,
      });
      const message = createUserMessage({
        id: secretAnswerMessageId(saved.requestId),
        text: "I saved STRIPE_SECRET_KEY for your commands in a private file.",
        offsetSeconds: 400,
      });
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: snapshotWith([saved], [message]),
        resolveRpc: (body) =>
          body._tag === WS_METHODS.secretRequestRemove ? Effect.void : undefined,
      });

      try {
        const row = await waitForElement(
          () =>
            document.querySelector<HTMLElement>(`[data-secret-answer-row="${saved.requestId}"]`),
          "Unable to find the saved row.",
        );
        expect(row.querySelector("[data-secret-answer-text]")?.textContent).toMatch(
          /^You saved STRIPE_SECRET_KEY for the agent's commands\. Removed at .+ tomorrow\.$/,
        );
        // A quiet row, not the bubble the agent's message text would be.
        expect(document.body.textContent).not.toContain("in a private file.");
        row.querySelector<HTMLButtonElement>("[data-secret-answer-remove]")!.click();
        await vi.waitFor(
          () =>
            expect(
              wsRequests.filter((request) => request._tag === WS_METHODS.secretRequestRemove),
            ).toEqual([
              expect.objectContaining({ threadId: THREAD_ID, requestId: saved.requestId }),
            ]),
          waitOptions,
        );
        sendLive("thread.secret-request-removed", {
          threadId: THREAD_ID,
          requestId: saved.requestId,
          removedAt: isoAt(404),
        });
        await vi.waitFor(() => {
          expect(row.querySelector("[data-secret-answer-text]")?.textContent).toBe(
            "You saved STRIPE_SECRET_KEY for the agent's commands. Removed.",
          );
          expect(row.querySelector("[data-secret-answer-remove]")).toBeNull();
        }, waitOptions);
      } finally {
        await mounted.cleanup();
      }
    });
  });

  it("updates the open @ mention menu when a room agent joins or leaves", async () => {
    const existingId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" as ThreadParticipantId;
    const joinedId = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff" as ThreadParticipantId;
    const base = createSnapshotForTargetUser({
      targetMessageId: "msg-user-mention-live" as MessageId,
      targetText: "room mention live test",
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      configureFixture: withCodexModels,
      snapshot: {
        ...base,
        threads: base.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                participants: [
                  {
                    id: existingId,
                    handle: "Astra",
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("codex"),
                      model: "gpt-6-astra",
                    },
                    joinedAt: NOW_ISO,
                    leftAt: null,
                  },
                ],
              }
            : thread,
        ),
      },
    });
    let liveSequence = 0;
    const sendLive = <T extends OrchestrationEvent["type"]>(
      type: T,
      payload: Extract<OrchestrationEvent, { type: T }>["payload"],
    ) => {
      liveSequence += 1;
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
        kind: "event",
        event: {
          sequence: fixture.snapshot.snapshotSequence + liveSequence,
          eventId: EventId.make(`evt-mention-live-${liveSequence}`),
          aggregateKind: "thread",
          aggregateId: THREAD_ID,
          occurredAt: NOW_ISO,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type,
          payload,
        },
      });
    };

    try {
      await waitForThreadDetailSubscription(THREAD_ID);
      await waitForComposerEditor();
      await page.getByTestId("composer-editor").fill("@");
      await waitForComposerMenuItem(`agent:${existingId}`);

      sendLive("thread.participant-added", {
        threadId: THREAD_ID,
        participant: {
          id: joinedId,
          handle: "Sol",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.6-sol",
          },
          joinedAt: NOW_ISO,
          leftAt: null,
        },
        updatedAt: NOW_ISO,
      });
      await waitForComposerMenuItem(`agent:${joinedId}`);

      sendLive("thread.participant-removed", {
        threadId: THREAD_ID,
        participantId: existingId,
        updatedAt: NOW_ISO,
      });
      await vi.waitFor(
        () => {
          expect(
            document.querySelector(`[data-composer-item-id="agent:${existingId}"]`),
          ).toBeNull();
          expect(
            document.querySelector(`[data-composer-item-id="agent:${joinedId}"]`),
          ).not.toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("uses the addressed room agent's capabilities for Build/Plan, image support, and ultracode", async () => {
    const claudeId = "cccccccc-dddd-4eee-8fff-111111111111" as ThreadParticipantId;
    const base = createSnapshotForTargetUser({
      targetMessageId: "msg-user-room-caps" as MessageId,
      targetText: "room capabilities test",
    });
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          providers: [
            {
              ...nextFixture.serverConfig.providers[0]!,
              showInteractionModeToggle: true,
              models: [
                {
                  slug: "gpt-5-codex",
                  name: "gpt-5-codex",
                  isCustom: false,
                  capabilities: createModelCapabilities({
                    optionDescriptors: [],
                    inputModalities: ["text", "image"],
                  }),
                },
              ],
            },
            {
              ...CLAUDE_TEST_PROVIDER,
              driver: ProviderDriverKind.make("claudeAgent"),
              showInteractionModeToggle: false,
              models: [
                {
                  slug: "claude-opus-5-5",
                  name: "Opus 5.5",
                  isCustom: false,
                  capabilities: createModelCapabilities({
                    optionDescriptors: [],
                    inputModalities: ["text"],
                  }),
                },
              ],
            },
          ],
        };
      },
      snapshot: {
        ...base,
        threads: base.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                participants: [
                  {
                    id: claudeId,
                    handle: "Opus",
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("claudeAgent"),
                      model: "claude-opus-5-5",
                    },
                    joinedAt: NOW_ISO,
                    leftAt: null,
                  },
                ],
              }
            : thread,
        ),
      },
    });
    const chosenBefore = useRoomRecipientStore.getState().chosen;

    try {
      useRoomRecipientStore.getState().choose(THREAD_REF, null);
      const footer = await waitForElement(
        findVisibleComposerFooter,
        "Unable to find composer footer.",
      );
      await waitForComposerEditor();
      await page.getByTestId("composer-editor").fill("run ultracode on this");

      // Addressing the primary Codex agent: Build/Plan shown, images supported, no Claude ultracode highlight.
      await vi.waitFor(
        () => {
          expect(footer.querySelector("[data-chat-composer-mode]")).not.toBeNull();
          expect(composerAcceptsImages(THREAD_KEY)).toBe(true);
          expect(document.querySelector("[data-composer-workflow-keyword]")).toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );

      // Addressing the added Claude agent: Build/Plan hidden, images disabled, ultracode highlighted.
      useRoomRecipientStore.getState().choose(THREAD_REF, claudeId);
      await vi.waitFor(
        () => {
          expect(footer.querySelector("[data-chat-composer-mode]")).toBeNull();
          expect(composerAcceptsImages(THREAD_KEY)).toBe(false);
          expect(
            document.querySelector('[data-composer-workflow-keyword="workflow"]'),
          ).not.toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      useRoomRecipientStore.setState({ chosen: chosenBefore });
      await mounted.cleanup();
    }
  });

  it("does not starve background-run detection while streaming deltas arrive faster than 250ms", async () => {
    const turnId = "turn-streaming-bg-detect" as TurnId;
    const assistantId = MessageId.make("msg-assistant-streaming-bg");
    const base = createSnapshotForTargetUser({
      targetMessageId: "msg-user-streaming-bg" as MessageId,
      targetText: "start the dev server",
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      resolveRpc: (body) =>
        body._tag === WS_METHODS.serverResolveBackgroundRuns
          ? Effect.succeed({
              runs: [
                {
                  id: "detected:4173",
                  pid: 4242,
                  port: 4173,
                  elapsed: "00:05",
                  canStop: true,
                  command: "vite --port 4173",
                  detail: "localhost:4173",
                  statusLabel: "Running",
                  urls: ["http://127.0.0.1:4173"],
                },
              ],
            })
          : undefined,
      snapshot: {
        ...base,
        threads: base.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                messages: [
                  ...thread.messages,
                  {
                    id: assistantId,
                    role: "assistant" as const,
                    text: "Dev server listening on http://127.0.0.1:4173\n",
                    turnId,
                    streaming: true,
                    createdAt: isoAt(120),
                    updatedAt: isoAt(120),
                  },
                ],
                latestTurn: {
                  turnId,
                  state: "running" as const,
                  requestedAt: isoAt(119),
                  startedAt: isoAt(120),
                  completedAt: null,
                  assistantMessageId: assistantId,
                },
              }
            : thread,
        ),
      },
    });
    let liveSequence = 0;
    const sendLiveDelta = (delta: string) => {
      liveSequence += 1;
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
        kind: "event",
        event: {
          sequence: fixture.snapshot.snapshotSequence + liveSequence,
          eventId: EventId.make(`evt-bg-stream-${liveSequence}`),
          aggregateKind: "thread",
          aggregateId: THREAD_ID,
          occurredAt: isoAt(120 + liveSequence),
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "thread.message-sent",
          payload: {
            threadId: THREAD_ID,
            messageId: assistantId,
            role: "assistant",
            text: delta,
            turnId,
            streaming: true,
            createdAt: isoAt(120),
            updatedAt: isoAt(120 + liveSequence),
          },
        },
      });
    };

    try {
      await waitForElement(
        () => document.querySelector<HTMLElement>(`[data-message-id="${assistantId}"]`),
        "Unable to find streaming assistant message.",
      );
      // Emit streaming deltas every 75ms for 600ms (faster than the 250ms initial delay).
      for (let tick = 1; tick <= 8; tick += 1) {
        await new Promise((resolve) => window.setTimeout(resolve, 75));
        sendLiveDelta(`Streaming progress chunk ${tick}.\n`);
      }

      const resolveCalls = wsRequests.filter(
        (request) => request._tag === WS_METHODS.serverResolveBackgroundRuns,
      );
      expect(resolveCalls.length).toBeGreaterThanOrEqual(1);
    } finally {
      await mounted.cleanup();
    }
  });

  it("does not republish AgentsPanelSource on streaming text deltas in a room", async () => {
    const turnId = "turn-quiet-agents-panel" as TurnId;
    const assistantId = MessageId.make("msg-assistant-quiet-agents-panel");
    const astraId = "dddddddd-eeee-4fff-8111-222222222222" as ThreadParticipantId;
    const base = createSnapshotForTargetUser({
      targetMessageId: "msg-user-quiet-agents-panel" as MessageId,
      targetText: "stream without waking route",
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      configureFixture: withCodexModels,
      snapshot: {
        ...base,
        threads: base.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                participants: [
                  {
                    id: astraId,
                    handle: "Astra",
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("codex"),
                      model: "gpt-6-astra",
                    },
                    joinedAt: NOW_ISO,
                    leftAt: null,
                  },
                ],
                messages: [
                  ...thread.messages,
                  {
                    id: assistantId,
                    role: "assistant" as const,
                    text: "Starting reply.\n",
                    turnId,
                    streaming: true,
                    createdAt: isoAt(120),
                    updatedAt: isoAt(120),
                  },
                ],
                latestTurn: {
                  turnId,
                  state: "running" as const,
                  requestedAt: isoAt(119),
                  startedAt: isoAt(120),
                  completedAt: null,
                  assistantMessageId: assistantId,
                },
              }
            : thread,
        ),
      },
    });

    try {
      await waitForThreadDetailSubscription(THREAD_ID);
      await waitForElement(
        () => document.querySelector<HTMLElement>(`[data-message-id="${assistantId}"]`),
        "Unable to find streaming assistant message.",
      );
      await vi.waitFor(
        () => expect(useAgentsPanelStore.getState().source?.threadId).toBe(THREAD_ID),
        { timeout: 8_000, interval: 16 },
      );

      let sourceUpdates = 0;
      const unsubscribe = useAgentsPanelStore.subscribe((state, prev) => {
        if (state.source !== prev.source) {
          sourceUpdates += 1;
        }
      });

      try {
        for (let tick = 1; tick <= 10; tick += 1) {
          rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
            kind: "event",
            event: {
              sequence: fixture.snapshot.snapshotSequence + tick,
              eventId: EventId.make(`evt-quiet-stream-${tick}`),
              aggregateKind: "thread",
              aggregateId: THREAD_ID,
              occurredAt: isoAt(120 + tick),
              commandId: null,
              causationEventId: null,
              correlationId: null,
              metadata: {},
              type: "thread.message-sent",
              payload: {
                threadId: THREAD_ID,
                messageId: assistantId,
                role: "assistant",
                text: `Streaming delta ${tick}.\n`,
                turnId,
                streaming: true,
                createdAt: isoAt(120),
                updatedAt: isoAt(120 + tick),
              },
            },
          });
          await new Promise((resolve) => window.setTimeout(resolve, 25));
        }
        await vi.waitFor(
          () => {
            expect(
              document.querySelector(`[data-message-id="${assistantId}"]`)?.textContent,
            ).toContain("Streaming delta 10.");
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        unsubscribe();
      }

      expect(sourceUpdates).toBe(0);
    } finally {
      await mounted.cleanup();
    }
  });
});
