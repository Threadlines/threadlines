import {
  MessageId,
  ORCHESTRATION_WS_METHODS,
  WS_METHODS,
  type OrchestrationReadModel,
  type ProjectScript,
} from "@threadlines/contracts";
import { page } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createSnapshotForTargetUser,
  DEFAULT_VIEWPORT,
  mountChatView,
  registerChatViewSuiteHooks,
  THREAD_ID,
  waitForServerConfigToApply,
  withPrimaryCapabilities,
  wsRequests,
} from "./ChatView.browser-harness";

const WORKTREE = "/repo/worktrees/feature";
const SETUP: ProjectScript = {
  id: "setup",
  name: "Install",
  command: "npm install",
  icon: "configure",
  runOnWorktreeCreate: true,
};
const CLEANUP: ProjectScript = {
  id: "stop-db",
  name: "Stop database",
  command: "docker compose down",
  icon: "configure",
  runOnWorktreeCreate: false,
  runOnWorktreeDelete: true,
};

function dispatchedCommands() {
  return wsRequests
    .filter((req) => req._tag === ORCHESTRATION_WS_METHODS.dispatchCommand)
    .map((req) => req as unknown as Record<string, unknown>);
}

/** The app with the thread in a worktree of a project with these actions. */
async function mountInWorktree(
  project: Partial<OrchestrationReadModel["projects"][number]>,
  suggestions: ReadonlyArray<{ readonly name: string; readonly value: string }> = [],
) {
  const base = createSnapshotForTargetUser({
    targetMessageId: MessageId.make("msg-user-worktree-ports"),
    targetText: "Run the app",
  });
  const mounted = await mountChatView({
    viewport: DEFAULT_VIEWPORT,
    snapshot: {
      ...base,
      projects: base.projects.map((entry) => ({ ...entry, ...project })),
      threads: base.threads.map((thread) =>
        thread.id === THREAD_ID ? { ...thread, worktreePath: WORKTREE } : thread,
      ),
    },
    configureFixture: (fixture) => withPrimaryCapabilities(fixture, { worktreePorts: true }),
    resolveRpc: (body) =>
      body._tag === WS_METHODS.worktreePortsInspect
        ? { suggestions, firstPort: 24_310 }
        : undefined,
  });
  await waitForServerConfigToApply();
  wsRequests.length = 0;
  return mounted;
}

describe("ChatView (full app): worktree ports and cleanup", () => {
  registerChatViewSuiteHooks();

  it("offers the ports found in the project's files and saves what the user makes of them", async () => {
    const mounted = await mountInWorktree({}, [
      { name: "PORT", value: "{port}" },
      { name: "API_PORT", value: "{port+1}" },
    ]);
    try {
      await page.getByRole("button", { name: "Add action" }).click();
      await page.getByRole("menuitem", { name: "Worktree ports" }).click();
      await expect.element(page.getByText("PORT=24310", { exact: true })).toBeInTheDocument();
      await expect.element(page.getByText("API_PORT=24311")).toBeInTheDocument();

      await page.getByRole("button", { name: "Remove API_PORT" }).click();
      await page.getByRole("button", { name: "Add variable" }).click();
      const names = page.getByRole("textbox", { name: "Variable" });
      const save = page.getByRole("button", { name: "Save", exact: true });
      await names.nth(1).fill("PORT");
      await save.click();
      await expect
        .element(page.getByText("PORT is listed twice. Remove or rename one."))
        .toBeInTheDocument();

      await names.nth(1).fill("API_URL");
      await page
        .getByRole("textbox", { name: "Value of API_URL" })
        .fill("http://localhost:{port+1}");
      await expect.element(page.getByText("API_URL=http://localhost:24311")).toBeInTheDocument();
      await save.click();
      await vi.waitFor(() =>
        expect(dispatchedCommands()).toMatchObject([
          {
            type: "project.meta.update",
            worktreeVariables: [
              { name: "PORT", value: "{port}" },
              { name: "API_URL", value: "http://localhost:{port+1}" },
            ],
          },
        ]),
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("never puts the cleanup script behind the Run button, and moves the switch between actions", async () => {
    const mounted = await mountInWorktree({ scripts: [CLEANUP] });
    try {
      await expect
        .element(page.getByRole("button", { name: "Run Stop database" }))
        .not.toBeInTheDocument();
      await page.getByRole("button", { name: "Actions", exact: true }).click();
      await expect
        .element(page.getByRole("menuitem", { name: /Stop database \(cleanup\)/ }))
        .toBeInTheDocument();
      await page.getByRole("menuitem", { name: "Add action" }).click();
      await page.getByLabelText("Name").fill("Drop database");
      await page.getByLabelText("Command").fill("dropdb app");
      await page.getByText("Run before deleting a worktree").click();
      await page.getByRole("button", { name: "Save action" }).click();
      await vi.waitFor(() =>
        expect(dispatchedCommands()).toMatchObject([
          {
            type: "project.meta.update",
            scripts: [
              { id: "stop-db", runOnWorktreeDelete: false },
              { command: "dropdb app", runOnWorktreeDelete: true },
            ],
          },
        ]),
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps the setup script behind the Run button when the only other action is the cleanup script", async () => {
    const mounted = await mountInWorktree({ scripts: [CLEANUP, SETUP] });
    try {
      await expect.element(page.getByRole("button", { name: "Run Install" })).toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });
});
