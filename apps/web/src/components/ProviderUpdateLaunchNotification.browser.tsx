import "../index.css";

import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerConfig,
  type ServerProvider,
} from "@threadlines/contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";

import { writePrimaryEnvironmentDescriptor } from "../environments/primary";
import { __resetClientSettingsPersistenceForTests, updateSettings } from "../hooks/useSettings";
import { formatLocalCalendarDay } from "../lib/githubStarPrompt.logic";
import { resetTestPage } from "../lib/testPage.browser-harness";
import { __resetLocalApiForTests } from "../localApi";
import { AppAtomRegistryProvider, resetAppAtomRegistryForTests } from "../rpc/atomRegistry";
import { setServerConfigSnapshot } from "../rpc/serverState";
import { useStore } from "../store";

vi.mock("./setup/firstRunGateState", () => ({ useHoldLaunchPromptsForSetup: () => false }));

import { ProviderUpdateLaunchNotification } from "./ProviderUpdateLaunchNotification";
import { ToastProvider, toastManager } from "./ui/toast";

const environmentId = EnvironmentId.make("environment-local");
const environment = {
  environmentId,
  label: "Local environment",
  platform: { os: "darwin" as const, arch: "arm64" as const },
  serverVersion: "0.0.0-test",
  capabilities: { repositoryIdentity: true },
};
const checkedAt = "2026-10-23T10:00:00.000Z";

const agent = (
  id: string,
  latestVersion: string,
  auth: ServerProvider["auth"]["status"] = "authenticated",
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(id),
  driver: ProviderDriverKind.make(id),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: auth },
  checkedAt,
  models: [],
  slashCommands: [],
  skills: [],
  versionAdvisory: {
    status: "behind_latest",
    currentVersion: "1.0.0",
    latestVersion,
    message: "Update available.",
    checkedAt,
    updateCommand: `npm install -g ${id}`,
    canUpdate: true,
    installCommand: null,
    canInstall: false,
  },
});

function showAgents(providers: ReadonlyArray<ServerProvider>) {
  setServerConfigSnapshot({
    environment,
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie", "bearer-session-token"],
      sessionCookieName: "threadlines_session",
    },
    cwd: "/repo/project",
    keybindingsConfigPath: "/repo/project/.threadlines/keybindings.json",
    keybindings: [],
    issues: [],
    providers,
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/repo/project/.threadlines/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings: DEFAULT_SERVER_SETTINGS,
  } satisfies ServerConfig);
}

function openApp() {
  const rootRoute = createRootRoute({
    component: () => (
      <ToastProvider>
        <ProviderUpdateLaunchNotification />
      </ToastProvider>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return render(
    <AppAtomRegistryProvider>
      <RouterProvider router={router} />
    </AppAtomRegistryProvider>,
  );
}

const noticeTitles = () =>
  Array.from(document.querySelectorAll("[data-slot='toast-title']"))
    .filter((title) => title.closest("[data-ending-style]") === null)
    .map((title) => title.textContent);
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

const initialStore = useStore.getState();

afterEach(async () => {
  toastManager.close();
  useStore.setState(initialStore, true);
  writePrimaryEnvironmentDescriptor(null);
  await __resetLocalApiForTests();
  resetAppAtomRegistryForTests();
  __resetClientSettingsPersistenceForTests();
  window.localStorage.clear();
  await resetTestPage();
});

it("offers updates for signed-in agents in use, after the first day, until put away", async () => {
  writePrimaryEnvironmentDescriptor(environment);
  const threads = Object.fromEntries(
    ["codex", "cursor", "claudeAgent"].map((id) => [
      `thread-${id}`,
      { modelSelection: { instanceId: ProviderInstanceId.make(id), model: "test" } },
    ]),
  );
  useStore.setState({
    environmentStateById: {
      [environmentId]: { bootstrapComplete: true, threadShellById: threads },
    } as never,
  });
  const today = formatLocalCalendarDay(new Date());
  const firstMessageOn = (startedDay: string) =>
    updateSettings({
      gettingStarted: {
        startedDay,
        lastDay: today,
        environmentId,
        threadId: ThreadId.make("thread-codex"),
        done: [],
        closed: [],
      },
    });
  // Used, used but signed out, and never used.
  const agents = [
    agent("codex", "1.1.0"),
    agent("cursor", "1.1.0", "unauthenticated"),
    agent("grok", "1.7.0"),
  ];

  firstMessageOn(today);
  showAgents(agents);
  let app = await openApp();
  await settle();
  expect(noticeTitles()).toEqual([]);
  await app.unmount();

  __resetClientSettingsPersistenceForTests();
  window.localStorage.clear();
  app = await openApp();
  await vi.waitFor(() => expect(noticeTitles()).toHaveLength(1));
  expect(noticeTitles()[0]).toContain("Codex");
  expect(document.body.textContent).not.toMatch(/Grok|Cursor/);
  await page.getByRole("button", { name: "Dismiss notification" }).click();
  await vi.waitFor(() => expect(noticeTitles()).toEqual([]));
  await settle();
  await app.unmount();

  // The next start reads what was saved, so another agent's update comes alone.
  __resetClientSettingsPersistenceForTests();
  showAgents([agent("codex", "1.1.0"), agent("claudeAgent", "2.1.0")]);
  app = await openApp();
  await vi.waitFor(() => expect(noticeTitles()).toHaveLength(1));
  expect(noticeTitles()[0]).toContain("Claude");
  expect(document.body.textContent).not.toContain("Codex");
  // A newer version is news again.
  showAgents([agent("codex", "1.2.0")]);
  await vi.waitFor(() => expect(noticeTitles()[0]).toContain("Codex"));
  await app.unmount();
});
