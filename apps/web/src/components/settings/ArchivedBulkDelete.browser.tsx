import "../../index.css";

import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type EnvironmentApi,
  type LocalApi,
  type OrchestrationEstimateThreadStorageInput,
  type OrchestrationEstimateThreadStorageResult,
  type OrchestrationMeasureDeletedThreadRecoveryResult,
  type VcsRemoveWorktreeInput,
} from "@threadlines/contracts";
import { scopeProjectRef } from "@threadlines/client-runtime";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { page } from "vite-plus/test/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";
import { useState, type ReactNode } from "react";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";

import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import { __resetLocalApiForTests } from "../../localApi";
import { resetAppAtomRegistryForTests } from "../../rpc/atomRegistry";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { resetServerStateForTests } from "../../rpc/serverState";
import { resetTestPage } from "../../lib/testPage.browser-harness";
import { useStore } from "../../store";
import { ToastProvider } from "../ui/toast";
import { ArchivedThreadsPanel } from "./SettingsPanels";

function TestProviders({ children }: { children: ReactNode }) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  );
  return (
    <QueryClientProvider client={queryClient}>
      <AppAtomRegistryProvider>
        <ToastProvider>{children}</ToastProvider>
      </AppAtomRegistryProvider>
    </QueryClientProvider>
  );
}

function renderWithRouter(children: ReactNode) {
  const rootRoute = createRootRoute({ component: () => children });
  const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/" });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return render(<RouterProvider router={router} />);
}

describe("ArchivedThreadsPanel bulk delete storage savings", () => {
  beforeEach(async () => {
    resetServerStateForTests();
    resetAppAtomRegistryForTests();
    __resetEnvironmentApiOverridesForTests();
    await __resetLocalApiForTests();
    localStorage.clear();
  });

  afterEach(async () => {
    Reflect.deleteProperty(window, "nativeApi");
    __resetEnvironmentApiOverridesForTests();
    await resetTestPage();
    resetServerStateForTests();
    resetAppAtomRegistryForTests();
    await __resetLocalApiForTests();
  });

  it("shows upfront estimate, asks once upfront for orphaned worktrees (unchecked by default), and reports verified recovered space", async () => {
    const environmentId = EnvironmentId.make("env-archive-bulk");
    const projectId = ProjectId.make("proj-1");
    const oldArchivedAt = "2025-06-01T12:00:00.000Z";
    const t1 = ThreadId.make("thread-old-1");
    const t2 = ThreadId.make("thread-old-2");
    const wt1 = "/Users/will/.threadlines/worktrees/threadlines/old-1";
    const wt2 = "/Users/will/.threadlines/worktrees/threadlines/old-2";

    const confirmSpy = vi.fn().mockResolvedValue(true);
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings: vi.fn(async (patch: object) => patch),
        subscribeClientSettings: () => () => undefined,
      },
      server: {
        updateSettings: vi.fn().mockResolvedValue(DEFAULT_SERVER_SETTINGS),
      },
      dialogs: {
        confirm: confirmSpy,
      },
    } as unknown as LocalApi;

    const projectRow = {
      id: projectId,
      kind: "workspace" as const,
      title: "threadlines",
      workspaceRoot: "/Users/will/src/threadlines",
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: oldArchivedAt,
    };

    useStore.getState().syncServerShellSnapshot(
      {
        snapshotSequence: 1,
        projects: [projectRow],
        threads: [],
        updatedAt: "2026-12-08T00:00:00.000Z",
      },
      environmentId,
    );

    let archivedThreadList = [
      {
        id: t1,
        projectId,
        title: "Old thread 1",
        modelSelection: { provider: "codex" as const, model: "gpt-5" },
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        session: null,
        branch: "feat/old-1",
        worktreePath: wt1,
        latestTurn: null,
        archivedAt: oldArchivedAt,
        createdAt: "2025-05-01T00:00:00.000Z",
        updatedAt: oldArchivedAt,
        diffStat: null,
      },
      {
        id: t2,
        projectId,
        title: "Old thread 2",
        modelSelection: { provider: "codex" as const, model: "gpt-5" },
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        session: null,
        branch: "feat/old-2",
        worktreePath: wt2,
        latestTurn: null,
        archivedAt: oldArchivedAt,
        createdAt: "2025-05-02T00:00:00.000Z",
        updatedAt: oldArchivedAt,
        diffStat: null,
      },
    ];

    const estimateSpy = vi.fn(
      async (
        input: OrchestrationEstimateThreadStorageInput,
      ): Promise<OrchestrationEstimateThreadStorageResult> => ({
        estimateToken: input.includeWorktrees ? "tok-with-wt" : "tok-fast",
        threadCount: input.threadIds.length,
        fileBytes: 120 * 1024 * 1024,
        databaseBytes: 35 * 1024 * 1024,
        databaseBytesPartial: false,
        databaseAutoReclaimsSpace: false,
        unmeasuredProviderCount: 0,
        orphanedWorktrees: [
          {
            worktreePath: wt1,
            projectCwd: projectRow.workspaceRoot,
            bytes: input.includeWorktrees ? 600 * 1024 * 1024 : null,
            bytesPartial: false,
            threadIds: [t1],
          },
          {
            worktreePath: wt2,
            projectCwd: projectRow.workspaceRoot,
            bytes: input.includeWorktrees ? 400 * 1024 * 1024 : null,
            bytesPartial: false,
            threadIds: [t2],
          },
        ],
      }),
    );

    const dispatchSpy = vi.fn(async (cmd: { type: string; threadId?: ThreadId }) => {
      if (cmd.type === "thread.delete" && cmd.threadId) {
        archivedThreadList = archivedThreadList.filter((entry) => entry.id !== cmd.threadId);
      }
      return { sequence: 2 };
    });

    const removeWorktreeSpy = vi.fn(async (_input: VcsRemoveWorktreeInput) => undefined);

    const measureRecoverySpy = vi.fn(
      async (): Promise<OrchestrationMeasureDeletedThreadRecoveryResult> => ({
        verified: true,
        freedFileBytes: 120 * 1024 * 1024,
        pendingFileBytes: 0,
        remainingFileBytes: 0,
        clearedDatabaseBytes: 0,
        queuedDatabaseBytes: 35 * 1024 * 1024,
        databaseBytesPartial: false,
        databaseAutoReclaimsSpace: false,
        removedWorktreeCount: 2,
        removedWorktreeBytes: 1000 * 1024 * 1024,
        removedWorktreeBytesPartial: false,
        removedWorktreeBytesUnknownCount: 0,
        unmeasuredProviderCount: 0,
      }),
    );

    __setEnvironmentApiOverrideForTests(environmentId, {
      orchestration: {
        getArchivedShellSnapshot: vi.fn(async () => ({
          snapshotSequence: 2,
          projects: [projectRow],
          threads: archivedThreadList,
          updatedAt: "2026-12-08T00:00:00.000Z",
        })),
        estimateThreadStorage: estimateSpy,
        measureDeletedThreadRecovery: measureRecoverySpy,
        dispatchCommand: dispatchSpy,
      },
      vcs: {
        removeWorktree: removeWorktreeSpy,
      },
    } as unknown as EnvironmentApi);

    await renderWithRouter(
      <TestProviders>
        <ArchivedThreadsPanel hostedStatic={false} />
      </TestProviders>,
    );

    // 1. Row shows fast upfront estimate without walking worktrees yet.
    await expect
      .element(
        page.getByText(
          "2 threads archived for 90+ days. ~120.0 MB files, ~35.0 MB database, 2 orphaned worktrees.",
        ),
      )
      .toBeVisible();
    expect(estimateSpy).toHaveBeenCalledWith({
      threadIds: [t2, t1],
      includeWorktrees: false,
    });

    // 2. Opening dialog fetches worktree sizes and shows single unchecked checkbox + paths.
    await page.getByRole("button", { name: "Delete 2 threads" }).click();
    const dialog = page.getByTestId("archived-bulk-delete-dialog");
    await expect.element(dialog).toBeVisible();
    await expect.element(dialog.getByText("~120.0 MB")).toBeVisible();
    await expect.element(dialog.getByText("~35.0 MB")).toBeVisible();
    await expect.element(dialog.getByText("~1000.0 MB")).toBeVisible();
    await expect.element(dialog.getByText("Also delete 2 orphaned worktrees")).toBeVisible();
    await expect.element(dialog.getByText("threadlines/old-1")).toBeVisible();
    await expect.element(dialog.getByText("threadlines/old-2")).toBeVisible();
    await expect
      .element(
        dialog.getByText(
          "Untracked ignored files (such as .env) in these folders cannot be recovered.",
        ),
      )
      .toBeVisible();

    const checkbox = page.getByTestId("archived-bulk-delete-worktrees-checkbox");
    expect(checkbox.element().getAttribute("aria-checked")).toBe("false");

    // A new-thread box was left open in one of the worktrees.
    const draftId = DraftId.make("draft-in-old-worktree");
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(environmentId, projectId), draftId, {
        threadId: ThreadId.make("thread-in-old-worktree"),
        worktreePath: wt1,
      });

    // 3. Check the upfront worktrees box and confirm.
    await checkbox.click();
    expect(checkbox.element().getAttribute("aria-checked")).toBe("true");
    await page.getByTestId("archived-bulk-delete-confirm").click();

    await vi.waitFor(() => {
      expect(measureRecoverySpy).toHaveBeenCalledTimes(1);
    });

    // Zero native confirm prompts fired (no per-thread worktree prompts!).
    expect(confirmSpy).not.toHaveBeenCalled();

    // Both threads deleted with expectedArchivedAt precondition.
    expect(dispatchSpy).toHaveBeenCalledTimes(2);
    expect(dispatchSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "thread.delete",
        threadId: t1,
        expectedArchivedAt: oldArchivedAt,
      }),
    );

    // Both worktrees removed with onlyIfUnreferenced: true.
    expect(removeWorktreeSpy).toHaveBeenCalledTimes(2);
    expect(removeWorktreeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: projectRow.workspaceRoot,
        path: wt1,
        force: true,
        onlyIfUnreferenced: true,
      }),
    );

    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.worktreePath).toBeNull();
    useComposerDraftStore.getState().clearDraftThread(draftId);

    // Recovery measured with the upgraded worktree-sizing token and both removed paths.
    expect(measureRecoverySpy).toHaveBeenCalledWith({
      estimateToken: "tok-with-wt",
      deletedThreadIds: [t2, t1],
      removedWorktreePaths: [wt1, wt2],
    });

    // Toast shows confirmed recovered space.
    await expect.element(page.getByText("Deleted 2 archived threads")).toBeVisible();
    await expect
      .element(page.getByText("Freed ~1.09 GB on disk (including 2 worktrees)."))
      .toBeVisible();
  });

  it("keeps worktrees when checkbox is left unchecked and skips threads refused with archive_changed", async () => {
    const environmentId = EnvironmentId.make("env-archive-skip");
    const projectId = ProjectId.make("proj-2");
    const oldArchivedAt = "2025-06-01T12:00:00.000Z";
    const t1 = ThreadId.make("thread-ok-1");
    const t2 = ThreadId.make("thread-restored-2");
    const wt1 = "/Users/will/.threadlines/worktrees/threadlines/ok-1";
    const wt2 = "/Users/will/.threadlines/worktrees/threadlines/restored-2";

    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings: vi.fn(async (patch: object) => patch),
        subscribeClientSettings: () => () => undefined,
      },
      server: {
        updateSettings: vi.fn().mockResolvedValue(DEFAULT_SERVER_SETTINGS),
      },
      dialogs: {
        confirm: vi.fn().mockResolvedValue(true),
      },
    } as unknown as LocalApi;

    const projectRow = {
      id: projectId,
      kind: "workspace" as const,
      title: "threadlines",
      workspaceRoot: "/Users/will/src/threadlines",
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: oldArchivedAt,
    };

    useStore.getState().syncServerShellSnapshot(
      {
        snapshotSequence: 1,
        projects: [projectRow],
        threads: [],
        updatedAt: "2026-12-08T00:00:00.000Z",
      },
      environmentId,
    );

    const removeWorktreeSpy = vi.fn(async (_input: VcsRemoveWorktreeInput) => undefined);
    const dispatchSpy = vi.fn(async (cmd: { type: string; threadId?: ThreadId }) => {
      if (cmd.threadId === t2) {
        throw { _tag: "OrchestrationDispatchCommandError", refusal: "archive_changed" };
      }
      return { sequence: 2 };
    });
    const measureRecoverySpy = vi.fn(
      async (): Promise<OrchestrationMeasureDeletedThreadRecoveryResult> => ({
        verified: true,
        freedFileBytes: 10 * 1024 * 1024,
        pendingFileBytes: 0,
        remainingFileBytes: 0,
        clearedDatabaseBytes: 0,
        queuedDatabaseBytes: 2 * 1024 * 1024,
        databaseBytesPartial: false,
        databaseAutoReclaimsSpace: true,
        removedWorktreeCount: 0,
        removedWorktreeBytes: 0,
        removedWorktreeBytesPartial: false,
        removedWorktreeBytesUnknownCount: 0,
        unmeasuredProviderCount: 0,
      }),
    );

    __setEnvironmentApiOverrideForTests(environmentId, {
      orchestration: {
        getArchivedShellSnapshot: vi.fn(async () => ({
          snapshotSequence: 2,
          projects: [projectRow],
          threads: [
            {
              id: t1,
              projectId,
              title: "Ok thread",
              modelSelection: { provider: "codex" as const, model: "gpt-5" },
              runtimeMode: "full-access" as const,
              interactionMode: "default" as const,
              session: null,
              branch: "feat/ok-1",
              worktreePath: wt1,
              latestTurn: null,
              archivedAt: oldArchivedAt,
              createdAt: "2025-05-01T00:00:00.000Z",
              updatedAt: oldArchivedAt,
              diffStat: null,
            },
            {
              id: t2,
              projectId,
              title: "Restored thread",
              modelSelection: { provider: "codex" as const, model: "gpt-5" },
              runtimeMode: "full-access" as const,
              interactionMode: "default" as const,
              session: null,
              branch: "feat/restored-2",
              worktreePath: wt2,
              latestTurn: null,
              archivedAt: oldArchivedAt,
              createdAt: "2025-05-02T00:00:00.000Z",
              updatedAt: oldArchivedAt,
              diffStat: null,
            },
          ],
          updatedAt: "2026-12-08T00:00:00.000Z",
        })),
        estimateThreadStorage: vi.fn(async (input: OrchestrationEstimateThreadStorageInput) => ({
          estimateToken: "tok-skip",
          threadCount: input.threadIds.length,
          fileBytes: 20 * 1024 * 1024,
          databaseBytes: 4 * 1024 * 1024,
          databaseBytesPartial: false,
          databaseAutoReclaimsSpace: true,
          unmeasuredProviderCount: 0,
          orphanedWorktrees: [
            {
              worktreePath: wt1,
              projectCwd: projectRow.workspaceRoot,
              bytes: input.includeWorktrees ? 100 * 1024 * 1024 : null,
              bytesPartial: false,
              threadIds: [t1],
            },
            {
              worktreePath: wt2,
              projectCwd: projectRow.workspaceRoot,
              bytes: input.includeWorktrees ? 100 * 1024 * 1024 : null,
              bytesPartial: false,
              threadIds: [t2],
            },
          ],
        })),
        measureDeletedThreadRecovery: measureRecoverySpy,
        dispatchCommand: dispatchSpy,
      },
      vcs: {
        removeWorktree: removeWorktreeSpy,
      },
    } as unknown as EnvironmentApi);

    await renderWithRouter(
      <TestProviders>
        <ArchivedThreadsPanel hostedStatic={false} />
      </TestProviders>,
    );

    await expect.element(page.getByRole("button", { name: "Delete 2 threads" })).toBeVisible();
    await page.getByRole("button", { name: "Delete 2 threads" }).click();

    // Leave checkbox unchecked and confirm directly.
    await page.getByTestId("archived-bulk-delete-confirm").click();

    await vi.waitFor(() => {
      expect(measureRecoverySpy).toHaveBeenCalledTimes(1);
    });

    // Zero worktrees removed because checkbox stayed unchecked.
    expect(removeWorktreeSpy).not.toHaveBeenCalled();

    // Only the thread that succeeded was passed to recovery verification.
    expect(measureRecoverySpy).toHaveBeenCalledWith({
      estimateToken: "tok-skip",
      deletedThreadIds: [t1],
      removedWorktreePaths: [],
    });

    await expect.element(page.getByText("Deleted one archived thread")).toBeVisible();
    await expect
      .element(page.getByText("Skipped 1 thread that changed before deletion."))
      .toBeVisible();
  });
});
