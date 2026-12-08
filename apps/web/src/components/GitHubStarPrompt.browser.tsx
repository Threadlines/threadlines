import "../index.css";

import {
  DEFAULT_CLIENT_SETTINGS,
  type ClientSettings,
  type LocalApi,
  type RepositoryStarStatus,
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
import { showDowntimeStarPromptToast } from "../lib/githubStarActions";
import { resetSourceControlDiscoveryStateForTests } from "../lib/sourceControlDiscoveryState";
import { resetTestPage } from "../lib/testPage.browser-harness";
import { __resetLocalApiForTests } from "../localApi";
import { AppAtomRegistryProvider, resetAppAtomRegistryForTests } from "../rpc/atomRegistry";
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
  starRepository?: (input: { readonly login: string }) => Promise<StarRepositoryResult>;
  desktopBridge?: boolean;
  getSystemIdleMs?: () => Promise<number>;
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

  if (options.desktopBridge !== false) {
    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: {
        isWindowFocused: () => true,
        onWindowFocusChange: () => () => {},
        openExternal,
        ...(options.getSystemIdleMs ? { getSystemIdleMs: options.getSystemIdleMs } : {}),
      },
    });
  } else {
    Reflect.deleteProperty(window, "desktopBridge");
  }

  window.nativeApi = {
    server: {
      getRepositoryStarStatus,
      starRepository,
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

  return { openExternal, starRepository, getRepositoryStarStatus };
}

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
    routeTree: rootRoute.addChildren([createRoute({ getParentRoute: () => rootRoute, path: "/" })]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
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
    __resetClientSettingsPersistenceForTests();
    resetGitHubStarCacheForTests();
    resetSourceControlDiscoveryStateForTests();
    await resetTestPage();
    await __resetLocalApiForTests();
    resetAppAtomRegistryForTests();
    vi.restoreAllMocks();
  });

  it("stars in one click from the downtime toast and updates in place", async () => {
    const { starRepository } = stubOwnerEnvironment({});
    await mountWithToast();

    showDowntimeStarPromptToast({ environmentId: null, initialLogin: "octocat" });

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
    expect(starRepository).toHaveBeenCalledWith({ login: "octocat" });
    await vi.waitFor(() => {
      expect(getClientSettings().githubStarPromptStatus).toBe("starred");
    });
  });

  it("handles account mismatch without mutating silently", async () => {
    const { starRepository } = stubOwnerEnvironment({
      starRepository: async () => ({ status: "accountMismatch", activeLogin: "workbot" }),
    });
    await mountWithToast();

    showDowntimeStarPromptToast({ environmentId: null, initialLogin: "octocat" });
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
  });

  it("renders a fresh-tap Open GitHub anchor on web when async starring cannot open a popup", async () => {
    stubOwnerEnvironment({
      desktopBridge: false,
      starRepository: async () => ({
        status: "permissionDenied",
        reason: "This GitHub token does not have permission to star repositories.",
      }),
    });
    vi.spyOn(window, "open").mockReturnValue(null);
    await mountWithToast();

    showDowntimeStarPromptToast({ environmentId: null, initialLogin: "octocat" });
    await page.getByRole("button", { name: "Star on GitHub" }).click();

    const link = page.getByRole("link", { name: "Open GitHub" });
    await expect.element(link).toBeVisible();
    await expect.element(link).toHaveAttribute("href", THREADLINES_GITHUB_URL);
  });

  it("upgrades empty-state links to one-click Star on GitHub and switches to View on GitHub once starred", async () => {
    const { starRepository } = stubOwnerEnvironment({});
    setCachedRepositoryStarStatus({ status: "signedIn", login: "octocat", starred: false });
    await mountWithToast(<OpenSourceSupportLinks delay="0s" />);

    const starButton = page.getByRole("button", { name: "Star on GitHub" });
    await expect.element(starButton).toBeVisible();
    await starButton.click();

    expect(starRepository).toHaveBeenCalledWith({ login: "octocat" });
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
    expect(starRepository).toHaveBeenCalledWith({ login: "octocat" });
    await expect.element(page.getByRole("link", { name: "View on GitHub" })).toBeVisible();
  });

  it("allows only one concurrent caller to claim the one-time star prompt", async () => {
    stubOwnerEnvironment({});
    await mountWithToast();

    const [first, second] = await Promise.all([claimGitHubStarPrompt(), claimGitHubStarPrompt()]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(storedClientSettings.githubStarPromptStatus).toBe("shown");
  });

  it("claims and displays the downtime toast end-to-end when eligible", async () => {
    const { getRepositoryStarStatus } = stubOwnerEnvironment({
      getSystemIdleMs: async () => 500,
      initialClientSettings: {
        githubStarPromptStatus: "pending",
        githubStarProgress: {
          days: ["2026-12-06", "2026-12-07"],
          turnKeys: ["t1", "t2", "t3", "t4", "t5"],
        },
      },
    });
    await ensureClientSettingsHydrated();
    await mountWithToast(<GitHubStarPromptRuntime idleMs={20} />);

    await expect.element(page.getByText("Enjoying Threadlines?")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Star on GitHub" })).toBeVisible();
    expect(getRepositoryStarStatus).toHaveBeenCalledTimes(1);
    expect(storedClientSettings.githubStarPromptStatus).toBe("shown");
  });

  it("does not display the downtime toast when desktop idle detection fails", async () => {
    const { getRepositoryStarStatus } = stubOwnerEnvironment({
      getSystemIdleMs: async () => {
        throw new Error("IPC idle unavailable");
      },
      initialClientSettings: {
        githubStarPromptStatus: "pending",
        githubStarProgress: {
          days: ["2026-12-06", "2026-12-07"],
          turnKeys: ["t1", "t2", "t3", "t4", "t5"],
        },
      },
    });
    await ensureClientSettingsHydrated();
    await mountWithToast(<GitHubStarPromptRuntime idleMs={20} />);

    await new Promise((resolve) => window.setTimeout(resolve, 100));
    expect(getRepositoryStarStatus).not.toHaveBeenCalled();
    expect(storedClientSettings.githubStarPromptStatus).toBe("pending");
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
    expect(starRepository).toHaveBeenCalledWith({ login: "workbot" });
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
    expect(starRepository).toHaveBeenCalledWith({ login: "octocat" });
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
