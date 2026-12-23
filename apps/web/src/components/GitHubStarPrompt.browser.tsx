import "../index.css";

import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ThreadId,
  TurnId,
  type ClientSettings,
  type GitHubStarTelemetryEvent,
  type LocalApi,
  type RepositoryStarStatus,
  type StarRepositoryInput,
  type StarRepositoryResult,
} from "@threadlines/contracts";
import { mergeClientSettingsPatch } from "@threadlines/shared/githubStarState";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { page } from "vite-plus/test/browser";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { InboxThreadsProvider } from "../hooks/useInboxThreads";
import {
  __resetClientSettingsPersistenceForTests,
  ensureClientSettingsHydrated,
  getClientSettings,
} from "../hooks/useSettings";
import {
  claimGitHubStarPrompt,
  resetGitHubStarCacheForTests,
  setCachedRepositoryStarStatus,
  THREADLINES_GITHUB_URL,
} from "../lib/githubStar";
import { showStarPromptToast } from "../lib/githubStarActions";
import { resetSourceControlDiscoveryStateForTests } from "../lib/sourceControlDiscoveryState";
import { resetTestPage } from "../lib/testPage.browser-harness";
import { __resetLocalApiForTests } from "../localApi";
import { AppAtomRegistryProvider, resetAppAtomRegistryForTests } from "../rpc/atomRegistry";
import { useStore } from "../store";
import type { SidebarThreadSummary } from "../types";
import { GitHubStarPromptRuntime } from "./GitHubStarPromptRuntime";
import { OpenSourceSupportLinks } from "./OpenSourceSupportLinks";
import { GitHubRepositoryRow } from "./settings/SettingsPanels";
import { SettingsSection } from "./settings/settingsLayout";
import { ToastProvider, toastManager } from "./ui/toast";

let mounted: Awaited<ReturnType<typeof render>> | null = null;
let storedClientSettings: ClientSettings = DEFAULT_CLIENT_SETTINGS;
const clientSettingsSubscribers = new Set<(settings: ClientSettings) => void>();

function stubOwnerEnvironment(options: {
  starStatus?: RepositoryStarStatus;
  starRepository?: (input: StarRepositoryInput) => Promise<StarRepositoryResult>;
  desktopBridge?: boolean;
  initialClientSettings?: Partial<ClientSettings>;
}) {
  storedClientSettings = {
    ...DEFAULT_CLIENT_SETTINGS,
    ...options.initialClientSettings,
  };
  clientSettingsSubscribers.clear();
  resetSourceControlDiscoveryStateForTests();
  resetGitHubStarCacheForTests();

  const openExternal = vi.fn(async () => {});
  const starRepository = vi.fn(
    options.starRepository ?? (async ({ login }) => ({ status: "starred" as const, login })),
  );
  const getRepositoryStarStatus = vi.fn(
    async (): Promise<RepositoryStarStatus> =>
      options.starStatus ?? { status: "signedIn", login: "octocat", starred: false },
  );
  const recordGitHubStarEvent = vi.fn(async (_event: GitHubStarTelemetryEvent) => {});

  if (options.desktopBridge !== false) {
    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: {
        isWindowFocused: () => true,
        onWindowFocusChange: () => () => {},
        openExternal,
      },
    });
  } else {
    Reflect.deleteProperty(window, "desktopBridge");
  }

  window.nativeApi = {
    server: {
      getRepositoryStarStatus,
      starRepository,
      recordGitHubStarEvent,
    },
    shell: { openExternal },
    persistence: {
      getClientSettings: async () => storedClientSettings,
      updateClientSettings: async (patch: Parameters<typeof mergeClientSettingsPatch>[1]) => {
        storedClientSettings = mergeClientSettingsPatch(storedClientSettings, patch);
        for (const listener of clientSettingsSubscribers) listener(storedClientSettings);
        return storedClientSettings;
      },
      subscribeClientSettings: (listener: (settings: ClientSettings) => void) => {
        clientSettingsSubscribers.add(listener);
        return () => clientSettingsSubscribers.delete(listener);
      },
    },
  } as unknown as LocalApi;

  return { openExternal, starRepository, getRepositoryStarStatus, recordGitHubStarEvent };
}

const ENVIRONMENT_ID = EnvironmentId.make("star-prompt-test");
const PROJECT_ID = ProjectId.make("star-prompt-project");
const OPEN_THREAD_ID = ThreadId.make("finished-chat");

function threadSummary(id: ThreadId, state: "completed" | "error"): SidebarThreadSummary {
  const at = "2026-12-23T10:00:00.000Z";
  const status = state === "error" ? ("error" as const) : ("ready" as const);
  return {
    id,
    environmentId: ENVIRONMENT_ID,
    projectId: PROJECT_ID,
    title: id,
    interactionMode: "default",
    session: {
      provider: ProviderDriverKind.make("claudeAgent"),
      status,
      orchestrationStatus: status,
      createdAt: at,
      updatedAt: at,
    },
    latestTurn: {
      turnId: TurnId.make(`${id}-turn`),
      state,
      requestedAt: at,
      startedAt: at,
      completedAt: at,
      assistantMessageId: null,
    },
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    pinnedAt: null,
    doneOverride: null,
    lastSeenAt: null,
    branch: null,
    worktreePath: null,
    effectiveCwd: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    cumulativeDiffStat: null,
    parentThreadId: null,
  };
}

/** A chat with a finished reply, open by default in `mountWithToast`, and another that failed. */
function seedThreads() {
  const failedId = ThreadId.make("failed-chat");
  const threadIds = [OPEN_THREAD_ID, failedId];
  useStore.setState({
    activeEnvironmentId: ENVIRONMENT_ID,
    environmentStateById: {
      [ENVIRONMENT_ID]: {
        projectIds: [PROJECT_ID],
        projectById: {
          [PROJECT_ID]: {
            id: PROJECT_ID,
            environmentId: ENVIRONMENT_ID,
            name: "demo",
            cwd: "/repo/demo",
            kind: "workspace",
            repositoryIdentity: null,
            defaultModelSelection: null,
            scripts: [],
          },
        },
        threadIds,
        threadIdsByProjectId: { [PROJECT_ID]: threadIds },
        threadShellById: {},
        threadSessionById: {},
        threadTurnStateById: {},
        messagesByThreadId: {},
        activitiesByThreadId: {},
        proposedPlanIdsByThreadId: {},
        proposedPlanByThreadId: {},
        turnDiffIdsByThreadId: {},
        turnDiffSummaryByThreadId: {},
        agentRequestsByThreadId: {},
        childRequestsByThreadId: {},
        sidebarThreadSummaryById: {
          [OPEN_THREAD_ID]: threadSummary(OPEN_THREAD_ID, "completed"),
          [failedId]: threadSummary(failedId, "error"),
        },
        bootstrapComplete: true,
      },
    },
  } as never);
}

/** Settles one more turn in the open chat. */
function finishAnotherReply() {
  useStore.setState((state) => {
    const environment = state.environmentStateById[ENVIRONMENT_ID]!;
    const thread = environment.sidebarThreadSummaryById[OPEN_THREAD_ID]!;
    return {
      environmentStateById: {
        ...state.environmentStateById,
        [ENVIRONMENT_ID]: {
          ...environment,
          sidebarThreadSummaryById: {
            ...environment.sidebarThreadSummaryById,
            [OPEN_THREAD_ID]: {
              ...thread,
              latestTurn: { ...thread.latestTurn!, turnId: TurnId.make("another-turn") },
            },
          },
        },
      },
    };
  });
}

/** The open chat as `ChatView` lays it out: `hidden` is how the expanded browser covers it. */
const OpenChat = ({ hidden = false }: { readonly hidden?: boolean }) => (
  <div data-chat-column="" className={hidden ? "hidden" : undefined}>
    <p data-message-role="assistant">Done.</p>
  </div>
);

const scrollChat = () => window.dispatchEvent(new WheelEvent("wheel", { deltaY: 40 }));

async function mountWithToast(element: React.ReactNode = null) {
  const queryClient = new QueryClient();
  const rootRoute = createRootRoute({
    component: () => (
      <QueryClientProvider client={queryClient}>
        <AppAtomRegistryProvider>
          <InboxThreadsProvider>
            <ToastProvider>{element}</ToastProvider>
          </InboxThreadsProvider>
        </AppAtomRegistryProvider>
      </QueryClientProvider>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      createRoute({ getParentRoute: () => rootRoute, path: "/$environmentId/$threadId" }),
    ]),
    history: createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${OPEN_THREAD_ID}`] }),
  });
  mounted = await render(<RouterProvider router={router} />);
}

describe("GitHub star prompts and UI surfaces", () => {
  afterEach(async () => {
    toastManager.close();
    await mounted?.unmount();
    mounted = null;
    Reflect.deleteProperty(window, "nativeApi");
    Reflect.deleteProperty(window, "desktopBridge");
    window.localStorage.removeItem("threadlines:github-star-prompt:cooldown-at");
    useStore.setState({ activeEnvironmentId: null, environmentStateById: {} });
    __resetClientSettingsPersistenceForTests();
    resetGitHubStarCacheForTests();
    resetSourceControlDiscoveryStateForTests();
    await resetTestPage();
    await __resetLocalApiForTests();
    resetAppAtomRegistryForTests();
    vi.restoreAllMocks();
  });

  it("stars in one click from the prompt and updates in place", async () => {
    const { starRepository, recordGitHubStarEvent } = stubOwnerEnvironment({});
    await mountWithToast();

    showStarPromptToast({ environmentId: null, initialLogin: "octocat" });

    await expect.element(page.getByText("Enjoying Threadlines?")).toBeVisible();
    await expect
      .element(
        page.getByText(
          "Helps an indie open-source project grow. One click stars it right here as @octocat.",
        ),
      )
      .toBeVisible();
    await page.getByRole("button", { name: "Star on GitHub" }).click();

    await expect.element(page.getByText("Thanks for the star!")).toBeVisible();
    await expect.element(page.getByText("Starred on GitHub as @octocat.")).toBeVisible();
    expect(starRepository).toHaveBeenCalledWith({ login: "octocat", placement: "popup" });
    expect(recordGitHubStarEvent).toHaveBeenCalledWith({ kind: "prompt_shown", mode: "one_click" });
    await vi.waitFor(() => {
      expect(getClientSettings().githubStarPromptStatus).toBe("starred");
    });
    // Closing the thank-you toast must not report prompt_dismissed.
    toastManager.close();
    expect(recordGitHubStarEvent).not.toHaveBeenCalledWith({ kind: "prompt_dismissed" });
  });

  it("handles account mismatch without mutating silently", async () => {
    const { starRepository } = stubOwnerEnvironment({
      starRepository: async ({ login }) =>
        login === "octocat"
          ? { status: "accountMismatch", activeLogin: "workbot" }
          : { status: "starred", login },
    });
    await mountWithToast();

    showStarPromptToast({ environmentId: null, initialLogin: "octocat" });
    await page.getByRole("button", { name: "Star on GitHub" }).click();

    await expect
      .element(
        page.getByText(
          "GitHub on this computer is now signed in as @workbot. One click stars it right here.",
        ),
      )
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Star on GitHub" })).toBeVisible();
    expect(starRepository).toHaveBeenCalledTimes(1);
    expect(getClientSettings().githubStarPromptStatus).not.toBe("starred");

    await page.getByRole("button", { name: "Star on GitHub" }).click();
    expect(starRepository).toHaveBeenNthCalledWith(2, {
      login: "workbot",
      placement: "popup",
      retry: true,
    });
  });

  it("renders a fresh-tap Open GitHub anchor on web when async starring cannot open a popup", async () => {
    const { recordGitHubStarEvent } = stubOwnerEnvironment({
      desktopBridge: false,
      starRepository: async () => ({
        status: "permissionDenied",
        reason: "This GitHub token does not have permission to star repositories.",
      }),
    });
    vi.spyOn(window, "open").mockReturnValue(null);
    await mountWithToast();

    showStarPromptToast({ environmentId: null, initialLogin: "octocat" });
    await page.getByRole("button", { name: "Star on GitHub" }).click();

    const link = page.getByRole("link", { name: "Open GitHub" });
    await expect.element(link).toBeVisible();
    await expect.element(link).toHaveAttribute("href", THREADLINES_GITHUB_URL);

    // Prevent navigation while verifying click telemetry and no false dismissal.
    const preventNavigation = (event: MouseEvent) => event.preventDefault();
    window.addEventListener("click", preventNavigation);
    try {
      await link.click();
    } finally {
      window.removeEventListener("click", preventNavigation);
    }
    expect(recordGitHubStarEvent).toHaveBeenCalledWith({
      kind: "link_clicked",
      placement: "popup",
      target: "star",
      fallback: true,
    });
    expect(recordGitHubStarEvent).not.toHaveBeenCalledWith({ kind: "prompt_dismissed" });
  });

  it("tracks popup dismissal and distinguishes direct external star clicks from dismissals", async () => {
    const { recordGitHubStarEvent } = stubOwnerEnvironment({});
    await mountWithToast();

    showStarPromptToast({ environmentId: null, initialLogin: "octocat" });
    await page.getByRole("button", { name: "Dismiss", exact: true }).click();
    await vi.waitFor(() => {
      expect(recordGitHubStarEvent).toHaveBeenCalledWith({ kind: "prompt_dismissed" });
    });

    recordGitHubStarEvent.mockClear();
    showStarPromptToast({
      environmentId: null,
      initialLogin: null,
      initialExternalReason: "no_github_cli",
    });
    expect(recordGitHubStarEvent).toHaveBeenCalledWith({
      kind: "prompt_shown",
      mode: "external_link",
      ghStatus: "no_github_cli",
    });
    const link = page.getByRole("link", { name: "Star on GitHub" });
    const preventNavigation = (event: MouseEvent) => event.preventDefault();
    window.addEventListener("click", preventNavigation);
    try {
      await link.click();
    } finally {
      window.removeEventListener("click", preventNavigation);
    }
    expect(recordGitHubStarEvent).toHaveBeenCalledWith({
      kind: "link_clicked",
      placement: "popup",
      target: "star",
      fallback: false,
    });
    expect(recordGitHubStarEvent).not.toHaveBeenCalledWith({ kind: "prompt_dismissed" });
  });

  it("tracks middle-click on an external popup star link without emitting prompt_dismissed", async () => {
    const { recordGitHubStarEvent } = stubOwnerEnvironment({});
    await mountWithToast();

    showStarPromptToast({
      environmentId: null,
      initialLogin: null,
      initialExternalReason: "signed_out",
    });
    const link = page.getByRole("link", { name: "Star on GitHub" });
    await expect.element(link).toBeVisible();

    const preventNavigation = (event: MouseEvent) => event.preventDefault();
    window.addEventListener("auxclick", preventNavigation);
    try {
      await link.click({ button: "middle" });
    } finally {
      window.removeEventListener("auxclick", preventNavigation);
    }

    expect(recordGitHubStarEvent).toHaveBeenCalledWith({
      kind: "link_clicked",
      placement: "popup",
      target: "star",
      fallback: false,
    });
    expect(recordGitHubStarEvent).not.toHaveBeenCalledWith({ kind: "prompt_dismissed" });
  });

  it("tracks desktop fallback open without emitting prompt_dismissed on permissionDenied", async () => {
    const { openExternal, recordGitHubStarEvent } = stubOwnerEnvironment({
      desktopBridge: true,
      starRepository: async () => ({
        status: "permissionDenied",
        reason: "This GitHub token does not have permission to star repositories.",
      }),
    });
    await mountWithToast();

    showStarPromptToast({ environmentId: null, initialLogin: "octocat" });
    await page.getByRole("button", { name: "Star on GitHub" }).click();

    await vi.waitFor(() => {
      expect(openExternal).toHaveBeenCalledWith(THREADLINES_GITHUB_URL);
    });
    expect(recordGitHubStarEvent).toHaveBeenCalledWith({
      kind: "link_clicked",
      placement: "popup",
      target: "star",
      fallback: true,
    });
    expect(recordGitHubStarEvent).not.toHaveBeenCalledWith({ kind: "prompt_dismissed" });
  });

  it("upgrades empty-state links to one-click Star on GitHub and switches to View on GitHub once starred", async () => {
    const { starRepository } = stubOwnerEnvironment({});
    setCachedRepositoryStarStatus({ status: "signedIn", login: "octocat", starred: false });
    await mountWithToast(<OpenSourceSupportLinks delay="0s" />);

    const starButton = page.getByRole("button", { name: "Star on GitHub" });
    await expect.element(starButton).toBeVisible();
    await starButton.click();

    expect(starRepository).toHaveBeenCalledWith({ login: "octocat", placement: "empty_state" });
    await expect.element(page.getByRole("link", { name: "View on GitHub" })).toBeVisible();
  });

  it("renders Threadlines on GitHub row in Settings and stars in one click", async () => {
    const { starRepository } = stubOwnerEnvironment({});
    setCachedRepositoryStarStatus({ status: "signedIn", login: "octocat", starred: false });
    await mountWithToast(
      <SettingsSection place="general.about">
        <GitHubRepositoryRow />
      </SettingsSection>,
    );

    await expect.element(page.getByText("Threadlines on GitHub")).toBeVisible();
    await expect.element(page.getByRole("link", { name: "Sponsor" })).toBeVisible();
    await page.getByRole("button", { name: "Star on GitHub" }).click();
    expect(starRepository).toHaveBeenCalledWith({ login: "octocat", placement: "settings" });
    await expect.element(page.getByRole("link", { name: "View on GitHub" })).toBeVisible();
  });

  it("tracks external Star and Sponsor clicks in Settings and empty states, ignoring View on GitHub and Sponsoring", async () => {
    const { recordGitHubStarEvent } = stubOwnerEnvironment({
      starStatus: { status: "signedOut" },
    });
    setCachedRepositoryStarStatus({ status: "signedOut" });
    await mountWithToast(
      <>
        <SettingsSection place="general.about">
          <GitHubRepositoryRow />
        </SettingsSection>
        <OpenSourceSupportLinks delay="0s" />
      </>,
    );

    const preventNavigation = (event: MouseEvent) => event.preventDefault();
    window.addEventListener("click", preventNavigation);
    try {
      const starLinks = page.getByRole("link", { name: "Star on GitHub" });
      await starLinks.nth(0).click();
      await starLinks.nth(1).click();

      const sponsorLinks = page.getByRole("link", { name: "Sponsor" });
      await sponsorLinks.nth(0).click();
      await sponsorLinks.nth(1).click();
    } finally {
      window.removeEventListener("click", preventNavigation);
    }

    expect(recordGitHubStarEvent).toHaveBeenCalledWith({
      kind: "link_clicked",
      placement: "settings",
      target: "star",
      fallback: false,
    });
    expect(recordGitHubStarEvent).toHaveBeenCalledWith({
      kind: "link_clicked",
      placement: "empty_state",
      target: "star",
      fallback: false,
    });
    expect(recordGitHubStarEvent).toHaveBeenCalledWith({
      kind: "link_clicked",
      placement: "settings",
      target: "sponsor",
    });
    expect(recordGitHubStarEvent).toHaveBeenCalledWith({
      kind: "link_clicked",
      placement: "empty_state",
      target: "sponsor",
    });

    recordGitHubStarEvent.mockClear();
    setCachedRepositoryStarStatus({
      status: "signedIn",
      login: "octocat",
      starred: true,
      sponsoring: true,
    });
    await expect.element(page.getByRole("link", { name: "View on GitHub" }).nth(0)).toBeVisible();
    window.addEventListener("click", preventNavigation);
    try {
      await page.getByRole("link", { name: "View on GitHub" }).nth(0).click();
      await page.getByRole("link", { name: "Sponsoring" }).nth(0).click();
    } finally {
      window.removeEventListener("click", preventNavigation);
    }
    expect(recordGitHubStarEvent).not.toHaveBeenCalled();
  });

  it("allows only one concurrent caller to claim the star prompt", async () => {
    stubOwnerEnvironment({});
    await mountWithToast();

    const [first, second] = await Promise.all([claimGitHubStarPrompt(), claimGitHubStarPrompt()]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(storedClientSettings.githubStarPromptStatus).toBe("shown");
  });

  it("asks someone reading a finished reply, even while another chat has failed", async () => {
    const { getRepositoryStarStatus, recordGitHubStarEvent } = stubOwnerEnvironment({
      initialClientSettings: {
        githubStarPromptStatus: "pending",
        githubStarProgress: { turnKeys: ["t1", "t2", "t3", "t4", "t5"] },
      },
    });
    seedThreads();
    await ensureClientSettingsHydrated();
    await mountWithToast(
      <>
        <GitHubStarPromptRuntime pauseMs={20} />
        <OpenChat />
      </>,
    );
    scrollChat();

    await expect.element(page.getByText("Enjoying Threadlines?")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Star on GitHub" })).toBeVisible();
    expect(getRepositoryStarStatus).toHaveBeenCalledTimes(1);
    expect(storedClientSettings.githubStarPromptStatus).toBe("shown");
    expect(recordGitHubStarEvent).toHaveBeenCalledWith({ kind: "prompt_eligible" });
    expect(recordGitHubStarEvent).toHaveBeenCalledWith({ kind: "prompt_shown", mode: "one_click" });
  });

  it("records prompt_skipped_already_starred when an eligible user already starred", async () => {
    const { recordGitHubStarEvent } = stubOwnerEnvironment({
      starStatus: { status: "signedIn", login: "octocat", starred: true },
      initialClientSettings: {
        githubStarPromptStatus: "pending",
        githubStarProgress: { turnKeys: ["t1", "t2", "t3", "t4", "t5"] },
      },
    });
    await ensureClientSettingsHydrated();
    seedThreads();
    await mountWithToast(
      <>
        <GitHubStarPromptRuntime pauseMs={20} />
        <OpenChat />
      </>,
    );
    scrollChat();

    await vi.waitFor(() => {
      expect(recordGitHubStarEvent).toHaveBeenCalledWith({
        kind: "prompt_skipped_already_starred",
      });
    });
    expect(recordGitHubStarEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: "prompt_shown" }),
    );
    expect(storedClientSettings.githubStarPromptStatus).toBe("starred");
    expect(
      recordGitHubStarEvent.mock.calls.filter(
        ([event]) => event.kind === "prompt_skipped_already_starred",
      ),
    ).toHaveLength(1);
  });

  it("records prompt_skipped_already_starred when Settings discovers an already-starred account after eligibility", async () => {
    const { recordGitHubStarEvent } = stubOwnerEnvironment({
      starStatus: { status: "signedIn", login: "octocat", starred: true },
      initialClientSettings: {
        githubStarPromptStatus: "pending",
        githubStarProgress: { turnKeys: ["t1", "t2", "t3", "t4", "t5"] },
      },
    });
    await ensureClientSettingsHydrated();
    await mountWithToast(
      <>
        <GitHubStarPromptRuntime />
        <SettingsSection place="general.about">
          <GitHubRepositoryRow />
        </SettingsSection>
      </>,
    );

    await vi.waitFor(() => {
      expect(recordGitHubStarEvent).toHaveBeenCalledWith({ kind: "prompt_eligible" });
      expect(recordGitHubStarEvent).toHaveBeenCalledWith({
        kind: "prompt_skipped_already_starred",
      });
    });
    expect(storedClientSettings.githubStarPromptStatus).toBe("starred");
  });

  it("does not ask while nobody is there or they are typing", async () => {
    const { getRepositoryStarStatus, recordGitHubStarEvent } = stubOwnerEnvironment({
      initialClientSettings: {
        githubStarPromptStatus: "pending",
        githubStarProgress: { turnKeys: ["t1", "t2", "t3", "t4", "t5"] },
      },
    });
    await ensureClientSettingsHydrated();
    seedThreads();
    await mountWithToast(
      <>
        <GitHubStarPromptRuntime pauseMs={20} />
        <OpenChat />
        <textarea aria-label="Message" />
      </>,
    );

    await new Promise((resolve) => window.setTimeout(resolve, 100));
    scrollChat();
    page
      .getByLabelText("Message")
      .element()
      .dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    await new Promise((resolve) => window.setTimeout(resolve, 100));
    expect(getRepositoryStarStatus).not.toHaveBeenCalled();
    expect(storedClientSettings.githubStarPromptStatus).toBe("pending");
    // Eligibility was still reached and reported once.
    expect(recordGitHubStarEvent).toHaveBeenCalledWith({ kind: "prompt_eligible" });
    expect(recordGitHubStarEvent).toHaveBeenCalledTimes(1);
  });

  it("does not ask while the browser covers the chat", async () => {
    const { getRepositoryStarStatus } = stubOwnerEnvironment({
      initialClientSettings: {
        githubStarProgress: { turnKeys: ["t1", "t2", "t3", "t4", "t5"] },
      },
    });
    await ensureClientSettingsHydrated();
    seedThreads();
    await mountWithToast(
      <>
        <GitHubStarPromptRuntime pauseMs={20} />
        <OpenChat hidden />
      </>,
    );

    scrollChat();
    await new Promise((resolve) => window.setTimeout(resolve, 100));
    expect(getRepositoryStarStatus).not.toHaveBeenCalled();
  });

  it("counts a scroll made before the fifth reply finished", async () => {
    stubOwnerEnvironment({
      initialClientSettings: {
        githubStarProgress: { turnKeys: ["t1", "t2", "t3", "t4"] },
      },
    });
    await ensureClientSettingsHydrated();
    seedThreads();
    await mountWithToast(
      <>
        <GitHubStarPromptRuntime pauseMs={20} />
        <OpenChat />
      </>,
    );
    scrollChat();
    await new Promise((resolve) => window.setTimeout(resolve, 100));
    expect(storedClientSettings.githubStarPromptStatus).toBe("pending");

    finishAnotherReply();
    await expect.element(page.getByText("Enjoying Threadlines?")).toBeVisible();
  });

  it("asks at the next scroll when saving the first ask failed", async () => {
    const { recordGitHubStarEvent } = stubOwnerEnvironment({
      initialClientSettings: {
        githubStarProgress: { turnKeys: ["t1", "t2", "t3", "t4", "t5"] },
      },
    });
    await ensureClientSettingsHydrated();
    const save = vi
      .spyOn(window.nativeApi!.persistence, "updateClientSettings")
      .mockRejectedValueOnce(new Error("disk full"));
    seedThreads();
    await mountWithToast(
      <>
        <GitHubStarPromptRuntime pauseMs={20} />
        <OpenChat />
      </>,
    );
    scrollChat();
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => window.setTimeout(resolve, 50));
    expect(recordGitHubStarEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: "prompt_shown" }),
    );

    scrollChat();
    await expect.element(page.getByText("Enjoying Threadlines?")).toBeVisible();
    expect(storedClientSettings.githubStarPromptStatus).toBe("shown");
  });

  it("asks a second and last time on another day when nobody answered the first", async () => {
    const { recordGitHubStarEvent } = stubOwnerEnvironment({
      initialClientSettings: {
        githubStarPromptStatus: "shown",
        githubStarPromptLastDay: "2026-12-06",
        githubStarProgress: { turnKeys: ["t1", "t2", "t3", "t4", "t5"] },
      },
    });
    seedThreads();
    await ensureClientSettingsHydrated();
    await mountWithToast(
      <>
        <GitHubStarPromptRuntime pauseMs={20} />
        <OpenChat />
      </>,
    );
    scrollChat();

    await expect.element(page.getByText("Enjoying Threadlines?")).toBeVisible();
    // Final from here on, also for versions that never ask twice.
    expect(storedClientSettings.githubStarPromptStatus).toBe("dismissed");
    expect(recordGitHubStarEvent).toHaveBeenCalledWith({
      kind: "prompt_shown",
      mode: "one_click",
      repeat: true,
    });
  });

  it("offers one-click Star on GitHub when cached active account has not starred despite prior starred status", async () => {
    const { starRepository } = stubOwnerEnvironment({
      initialClientSettings: {
        githubStarPromptStatus: "starred",
      },
    });
    await ensureClientSettingsHydrated();
    setCachedRepositoryStarStatus({ status: "signedIn", login: "workbot", starred: false });
    await mountWithToast(<OpenSourceSupportLinks delay="0s" />);

    await page.getByRole("button", { name: "Star on GitHub" }).click();
    expect(starRepository).toHaveBeenCalledWith({ login: "workbot", placement: "empty_state" });
  });

  it("recognizes existing sponsors in Settings and preserves Sponsoring after starring", async () => {
    const { getRepositoryStarStatus, starRepository } = stubOwnerEnvironment({
      starStatus: { status: "signedIn", login: "octocat", starred: false, sponsoring: true },
    });
    await mountWithToast(
      <SettingsSection place="general.about">
        <GitHubRepositoryRow />
      </SettingsSection>,
    );

    await expect.element(page.getByRole("link", { name: "Sponsoring" })).toBeVisible();
    expect(getRepositoryStarStatus).toHaveBeenCalledTimes(1);

    await page.getByRole("button", { name: "Star on GitHub" }).click();
    expect(starRepository).toHaveBeenCalledWith({ login: "octocat", placement: "settings" });
    await expect.element(page.getByRole("link", { name: "View on GitHub" })).toBeVisible();
    await expect.element(page.getByRole("link", { name: "Sponsoring" })).toBeVisible();
  });

  it("recognizes existing sponsors in empty-state footer links on a cold load", async () => {
    const { getRepositoryStarStatus } = stubOwnerEnvironment({
      starStatus: {
        status: "signedIn",
        login: "octocat",
        starred: true,
        sponsoring: true,
      },
    });
    await mountWithToast(<OpenSourceSupportLinks delay="0s" />);

    await expect.element(page.getByRole("link", { name: "Sponsoring" })).toBeVisible();
    await expect.element(page.getByRole("link", { name: "View on GitHub" })).toBeVisible();
    expect(getRepositoryStarStatus).toHaveBeenCalledTimes(1);
  });
});
