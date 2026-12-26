import "../../index.css";

import { scopeThreadRef } from "@threadlines/client-runtime";
import {
  EnvironmentId,
  GitCommandError,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ScopedThreadRef,
  type GitActionProgressEvent,
  type GitPreparePullRequestDraftResult,
  type GitRunStackedActionResult,
  type EnvironmentApi,
  type LocalApi,
  type ServerConfig,
  type VcsCommitDetailsResult,
  type VcsCommitGraphResult,
  type VcsPullResult,
  type VcsStatusResult,
  type VcsSwitchRefResult,
  type VcsWorktreeStatus,
} from "@threadlines/contracts";
import { DEFAULT_SERVER_SETTINGS } from "@threadlines/contracts/settings";
import { MutationObserver, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { flushSync } from "react-dom";
import { type ReactNode, useEffect, useState } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import { __resetLocalApiForTests } from "../../localApi";
import { AppAtomRegistryProvider, resetAppAtomRegistryForTests } from "../../rpc/atomRegistry";
import { resetServerStateForTests, setServerConfigSnapshot } from "../../rpc/serverState";
import {
  resetPrimaryEnvironmentDescriptorForTests,
  writePrimaryEnvironmentDescriptor,
} from "../../environments/primary/context";
import { showOnScreenKeyboard } from "../../hooks/useOnScreenKeyboardInset.browser-harness";
import { CHAT_HEADER_BOTTOM_CSS_VAR } from "../../rightPanelLayout";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useStore } from "../../store";
import { resetGitActionProgressStateForTests } from "../gitActionProgressState";
import { resetParentRepositoryApprovalForTests } from "./parentRepositoryApproval";
import { gitCheckoutMutationOptions, gitQueryKeys } from "~/lib/gitReactQuery";
import { isMacPlatform } from "~/lib/utils";
import { RightPanelSheet } from "../RightPanelSheet";
import { HeaderSourceChanges } from "../chat/HeaderSourceChanges";
import { SourceControlPanel, type SourceControlProjectTarget } from "./SourceControlPanel";

const gitStatusMock = vi.hoisted(() => ({
  data: null as VcsStatusResult | null,
  refreshGitStatus: vi.fn(async (): Promise<VcsStatusResult | null> => null),
  refreshLocalGitStatus: vi.fn(async () => null),
}));

const gitActionMock = vi.hoisted(() => ({
  runStackedAction: vi.fn(),
  generateCommitMessage: vi.fn(async () => ({
    subject: "Update app change",
    body: "",
    message: "Update app change",
  })),
  startProviderReview: vi.fn(async () => ({
    threadId: ThreadId.make("review-thread-1"),
    turnId: "review-turn-1",
  })),
  toastAdd: vi.fn(() => "toast-1"),
  toastClose: vi.fn(),
  toastPromise: vi.fn(),
  toastUpdate: vi.fn(),
}));

const environmentRuntimeMock = vi.hoisted(() => ({
  connectionListeners: new Set<() => void>(),
}));

vi.mock("~/lib/gitStatusState", () => ({
  // Read synchronously by the draft seeder to skip a checkout already known
  // to be missing; these suites never exercise a deleted checkout.
  getGitStatusSnapshot: () => ({ data: null, error: null, cause: null, isPending: false }),
  GIT_STATUS_STALE_MESSAGE: "Source control status isn't updating.",
  useGitStatus: () => ({
    data: gitStatusMock.data,
    error: null,
    cause: null,
    isPending: false,
  }),
  useGitStatuses: () => new Map(),
  rebuildGitStatusSubscription: () => undefined,
  refreshGitStatus: gitStatusMock.refreshGitStatus,
  refreshLocalGitStatus: gitStatusMock.refreshLocalGitStatus,
  resetGitStatusStateForTests: () => {
    gitStatusMock.data = null;
  },
}));

vi.mock("~/environments/runtime", () => {
  const connection = {
    ensureBootstrapped: vi.fn(async () => undefined),
    reconnect: vi.fn(async () => undefined),
    dispose: vi.fn(async () => undefined),
    client: {
      git: {
        runStackedAction: gitActionMock.runStackedAction,
        generateCommitMessage: gitActionMock.generateCommitMessage,
      },
      server: {
        startProviderReview: gitActionMock.startProviderReview,
      },
    },
  };

  return {
    addSavedEnvironment: vi.fn(async () => undefined),
    connectDesktopSshEnvironment: vi.fn(async () => undefined),
    disconnectSavedEnvironment: vi.fn(async () => undefined),
    ensureEnvironmentConnectionBootstrapped: vi.fn(async () => undefined),
    environmentRequiresRpcAssetTransport: vi.fn(() => false),
    getEnvironmentHttpBaseUrl: vi.fn(() => null),
    getPrimaryEnvironmentConnection: vi.fn(() => connection),
    getSavedEnvironmentRecord: vi.fn(() => null),
    getSavedEnvironmentRuntimeState: vi.fn(() => null),
    hasSavedEnvironmentRegistryHydrated: vi.fn(() => true),
    listSavedEnvironmentRecords: vi.fn(() => []),
    readBackendEnvironmentConnection: vi.fn(() => connection),
    readEnvironmentConnection: vi.fn(() => null),
    reconnectSavedEnvironment: vi.fn(async () => undefined),
    removeSavedEnvironment: vi.fn(async () => undefined),
    requireEnvironmentConnection: vi.fn(() => connection),
    resetEnvironmentServiceForTests: vi.fn(),
    resetSavedEnvironmentRegistryStoreForTests: vi.fn(),
    resetSavedEnvironmentRuntimeStoreForTests: vi.fn(),
    resolveEnvironmentHttpUrl: vi.fn(() => null),
    startEnvironmentConnectionService: vi.fn(() => undefined),
    subscribeEnvironmentConnections: vi.fn((listener: () => void) => {
      environmentRuntimeMock.connectionListeners.add(listener);
      return () => environmentRuntimeMock.connectionListeners.delete(listener);
    }),
    // No saved computers: both stores are empty, in their real shape.
    useSavedEnvironmentRegistryStore: vi.fn((selector: (state: unknown) => unknown) =>
      selector({ byId: {} }),
    ),
    useSavedEnvironmentRuntimeStore: vi.fn((selector: (state: unknown) => unknown) =>
      selector({ byId: {} }),
    ),
    waitForSavedEnvironmentRegistryHydration: vi.fn(async () => undefined),
  };
});

vi.mock("../ui/toast", async () => ({
  failureNotice: (await import("~/components/ui/toastHelpers")).failureNotice,
  stackedThreadToast: vi.fn((options: unknown) => options),
  toastManager: {
    add: gitActionMock.toastAdd,
    close: gitActionMock.toastClose,
    promise: gitActionMock.toastPromise,
    update: gitActionMock.toastUpdate,
  },
}));

const ENVIRONMENT_ID = EnvironmentId.make("source-control-browser-test");
const OTHER_ENVIRONMENT_ID = EnvironmentId.make("source-control-browser-test-other");
const CWD = "/repo/project";
const TARGET: SourceControlProjectTarget = {
  environmentId: ENVIRONMENT_ID,
  projectCwd: CWD,
  cwd: CWD,
  name: "Threadlines",
  environmentLabel: null,
  worktreePath: null,
  effectiveCwd: null,
};

const GRAPH: VcsCommitGraphResult = {
  truncated: false,
  commits: [
    {
      sha: "abc1234abc1234abc1234abc1234abc1234abc1234",
      shortSha: "abc1234",
      parents: [
        "def5678def5678def5678def5678def5678def5678",
        "fed4321fed4321fed4321fed4321fed4321fed4321",
      ],
      refs: ["main", "origin/main", "origin/HEAD", "refs/tags/v1.0.0"],
      subject: "Polish source control graph",
      authorName: "Ada Lovelace",
      committedAt: "2026-05-25T12:00:00.000Z",
    },
    {
      sha: "def5678def5678def5678def5678def5678def5678",
      shortSha: "def5678",
      parents: ["0000001000000100000010000001000000100001"],
      refs: [],
      subject: "Prepare base timeline",
      authorName: "Grace Hopper",
      committedAt: "2026-05-24T12:00:00.000Z",
    },
    {
      sha: "fed4321fed4321fed4321fed4321fed4321fed4321",
      shortSha: "fed4321",
      parents: ["0000001000000100000010000001000000100001"],
      refs: ["origin/feature/source-control"],
      subject: "Refine source control branch",
      authorName: "Grace Hopper",
      committedAt: "2026-05-24T11:00:00.000Z",
    },
    {
      sha: "0000001000000100000010000001000000100001",
      shortSha: "0000001",
      parents: [],
      refs: [],
      subject: "Initial import",
      authorName: "Grace Hopper",
      committedAt: "2026-05-23T12:00:00.000Z",
    },
  ],
};

const COMMIT_DETAILS: VcsCommitDetailsResult = {
  sha: "abc1234abc1234abc1234abc1234abc1234abc1234",
  shortSha: "abc1234",
  subject: "Polish source control graph",
  body: "Show full commit messages when a graph commit is pinned.",
  message:
    "Polish source control graph\n\nShow full commit messages when a graph commit is pinned.",
  commitUrl:
    "https://github.com/threadlines/threadlines/commit/abc1234abc1234abc1234abc1234abc1234abc1234",
};

function createDeferredPromise<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;

  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });

  return { promise, resolve, reject };
}

function makeStatus(overrides: Partial<VcsStatusResult> = {}): VcsStatusResult {
  const baseStatus: VcsStatusResult = {
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: false,
    refName: "main",
    hasWorkingTreeChanges: false,
    workingTree: {
      files: [],
      insertions: 0,
      deletions: 0,
    },
    hasUpstream: true,
    aheadCount: 0,
    behindCount: 0,
    aheadOfDefaultCount: 0,
    pr: null,
  };
  return {
    ...baseStatus,
    ...overrides,
    workingTree: overrides.workingTree ?? baseStatus.workingTree,
  };
}

function getCommitMessageTextarea() {
  const textarea = document.querySelector('textarea[placeholder="Commit message"]');
  expect(textarea).toBeInstanceOf(HTMLTextAreaElement);
  return textarea as HTMLTextAreaElement;
}

/**
 * Hovers a changed file's row so its row actions take the pointer. They only
 * do while the row is hovered, as on a user's way to the button, and a click
 * checks what is under the pointer before it moves there.
 */
async function hoverChangedFileRow(path: string) {
  await page.getByRole("button", { name: `Open diff for ${path}` }).hover();
}

function makeEnvironmentApi(
  overrides: {
    readonly git?: Partial<EnvironmentApi["git"]>;
    readonly vcs?: Partial<EnvironmentApi["vcs"]>;
    readonly orchestration?: Partial<EnvironmentApi["orchestration"]>;
  } = {},
): EnvironmentApi {
  return {
    git: {
      inspectForcePush: vi.fn(async () => ({
        status: "ineligible" as const,
        reason: "Branch is up to date.",
      })),
      preparePullRequestDraft: vi.fn(async () => ({
        provider: {
          kind: "github" as const,
          name: "GitHub",
          baseUrl: "https://github.com",
        },
        repository: "acme/widgets",
        baseBranch: "main",
        headBranch: "feature/preview",
        headSelector: "feature/preview",
        expectedBranch: "feature/preview",
        expectedHeadSha: "0123456789abcdef0123456789abcdef01234567",
        needsPush: true,
        existingPr: null,
        defaultTitle: "Add preview dialog",
        templates: [],
        defaultTemplatePath: null,
        followPrTemplates: true,
      })),
      generatePullRequestDraft: vi.fn(async () => ({
        title: "Generated PR title",
        body: "## Summary\n- Generated details",
      })),
      ...overrides.git,
    },
    orchestration: {
      getArchivedShellSnapshot: vi.fn(async () => ({
        snapshotSequence: 0,
        projects: [],
        threads: [],
        updatedAt: "2026-05-25T12:00:00.000Z",
      })),
      ...overrides.orchestration,
    },
    vcs: {
      listRefs: vi.fn(async () => ({
        isRepo: true,
        hasPrimaryRemote: true,
        nextCursor: null,
        totalCount: 1,
        refs: [
          {
            name: "main",
            current: true,
            isDefault: true,
            worktreePath: null,
          },
        ],
      })),
      commitGraph: vi.fn(async () => GRAPH),
      commitDetails: vi.fn(async () => COMMIT_DETAILS),
      discardChanges: vi.fn(async (input: { readonly filePaths: string[] }) => ({
        discardedPaths: input.filePaths,
      })),
      stageChanges: vi.fn(async (input: { readonly filePaths: string[] }) => ({
        stagedPaths: input.filePaths,
      })),
      unstageChanges: vi.fn(async (input: { readonly filePaths: string[] }) => ({
        unstagedPaths: input.filePaths,
      })),
      listStashes: vi.fn(async () => ({ stashes: [] })),
      createStash: vi.fn(async () => ({
        stash: {
          id: "0123456789abcdef0123456789abcdef01234567",
          selector: "stash@{0}",
          message: "On main: Threadlines stash",
          createdAt: "2026-07-24T12:00:00.000Z",
          recoveryBranch: null,
        },
      })),
      applyStash: vi.fn(async (input: { readonly expectedStashId: string }) => ({
        status: "applied" as const,
        stashId: input.expectedStashId,
        dropped: false,
        conflictedPaths: [],
      })),
      dropStash: vi.fn(async (input: { readonly expectedStashId: string }) => ({
        stashId: input.expectedStashId,
      })),
      createTag: vi.fn(async (input: { readonly tagName: string; readonly targetSha: string }) => ({
        tagName: input.tagName,
        targetSha: input.targetSha,
      })),
      deleteBranch: vi.fn(async (input: { readonly branchName: string }) => ({
        branchName: input.branchName,
      })),
      ...overrides.vcs,
    },
  } as unknown as EnvironmentApi;
}

function makeWorktreeStatus(
  overrides: Partial<VcsWorktreeStatus> & Pick<VcsWorktreeStatus, "path" | "refName">,
): VcsWorktreeStatus {
  return {
    isRoot: false,
    dirty: false,
    dirtyUnknown: false,
    unmergedCommitCount: 0,
    unrelatedHistory: false,
    mergedByContent: false,
    missing: false,
    lockReason: null,
    managed: false,
    changedFileCount: 0,
    lastCommitAt: null,
    baseBranchName: null,
    prunable: false,
    ...overrides,
  };
}

/**
 * Puts one live thread in the store bound to `worktreePath`, which is what
 * makes the cleanup dialog treat that checkout as in use.
 */
function seedWorktreeThread(worktreePath: string): void {
  const threadId = "source-control-live-thread";
  const projectId = "source-control-live-project";
  useStore.setState({
    activeEnvironmentId: ENVIRONMENT_ID,
    environmentStateById: {
      [ENVIRONMENT_ID]: {
        projectIds: [projectId],
        projectById: {
          [projectId]: {
            id: projectId,
            environmentId: ENVIRONMENT_ID,
            kind: "workspace",
            name: "Threadlines",
            cwd: CWD,
          },
        },
        threadIds: [threadId],
        threadIdsByProjectId: { [projectId]: [threadId] },
        threadShellById: {
          [threadId]: {
            id: threadId,
            environmentId: ENVIRONMENT_ID,
            projectId,
            title: "Live work",
            worktreePath,
            branch: null,
            effectiveCwd: null,
            modelSelection: { instanceId: "codex", model: "gpt-5.3-codex" },
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        },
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
        sidebarThreadSummaryById: {},
        bootstrapComplete: true,
      },
    },
  } as never);
}

function resetSeededThreads(): void {
  useStore.setState({ activeEnvironmentId: null, environmentStateById: {} } as never);
}

function createTestRouter(children: ReactNode) {
  const rootRoute = createRootRoute({
    component: () => children,
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
  });
  return createRouter({
    routeTree: rootRoute.addChildren([indexRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
}

async function renderPanel(
  input: {
    readonly status?: VcsStatusResult;
    readonly environmentApi?: EnvironmentApi;
    readonly registerEnvironmentApi?: boolean;
    readonly target?: SourceControlProjectTarget;
    readonly activeThreadRef?: ScopedThreadRef;
    readonly onActiveBranchChange?: (branch: string | null, worktreePath: string | null) => void;
    readonly onOpenDiff?: (filePath?: string) => void;
    readonly onOpenPullRequest?: () => void;
    /** Shows the panel the way a phone does: in the sheet over the chat. */
    readonly inPhoneSheet?: boolean;
  } = {},
) {
  const environmentApi = input.environmentApi ?? makeEnvironmentApi();
  const target = input.target ?? TARGET;
  gitStatusMock.data = input.status ?? makeStatus();
  if (input.registerEnvironmentApi !== false) {
    __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, environmentApi);
  }

  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  const host = document.createElement("div");
  host.style.width = "420px";
  host.style.height = "720px";
  document.body.append(host);

  const panel = (
    <SourceControlPanel
      target={target}
      activeThreadRef={input.activeThreadRef ?? null}
      {...(input.onActiveBranchChange ? { onActiveBranchChange: input.onActiveBranchChange } : {})}
      {...(input.onOpenDiff ? { onOpenDiff: input.onOpenDiff } : {})}
      {...(input.onOpenPullRequest ? { onOpenPullRequest: input.onOpenPullRequest } : {})}
    />
  );
  const router = createTestRouter(
    <AppAtomRegistryProvider>
      <QueryClientProvider client={queryClient}>
        {input.inPhoneSheet ? (
          <RightPanelSheet open onClose={() => {}}>
            {panel}
          </RightPanelSheet>
        ) : (
          panel
        )}
      </QueryClientProvider>
    </AppAtomRegistryProvider>,
  );
  const screen = await render(<RouterProvider router={router} />, { container: host });

  return {
    environmentApi,
    queryClient,
    async cleanup() {
      await screen.unmount();
      queryClient.clear();
      host.remove();
    },
  };
}

describe("SourceControlPanel changes", () => {
  beforeEach(async () => {
    gitStatusMock.refreshGitStatus.mockClear();
    gitStatusMock.refreshLocalGitStatus.mockClear();
    gitActionMock.runStackedAction.mockReset();
    gitActionMock.generateCommitMessage.mockReset();
    gitActionMock.generateCommitMessage.mockResolvedValue({
      subject: "Update app change",
      body: "",
      message: "Update app change",
    });
    gitActionMock.toastAdd.mockClear();
    gitActionMock.toastClose.mockClear();
    gitActionMock.toastPromise.mockClear();
    gitActionMock.toastUpdate.mockClear();
    Reflect.deleteProperty(window, "nativeApi");
    window.localStorage.clear();
    resetAppAtomRegistryForTests();
    resetGitActionProgressStateForTests();
    resetParentRepositoryApprovalForTests();
    await __resetLocalApiForTests();
  });

  afterEach(async () => {
    __resetEnvironmentApiOverridesForTests();
    environmentRuntimeMock.connectionListeners.clear();
    Reflect.deleteProperty(window, "nativeApi");
    await __resetLocalApiForTests();
  });

  it("waits for a disconnected environment and resumes when its API returns", async () => {
    const commitGraph = vi.fn(async () => GRAPH);
    const environmentApi = makeEnvironmentApi({ vcs: { commitGraph } });
    const mounted = await renderPanel({
      environmentApi,
      registerEnvironmentApi: false,
    });

    try {
      await expect.element(page.getByText("Connection lost. Reconnecting…")).toBeVisible();
      expect(commitGraph).not.toHaveBeenCalled();

      __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, environmentApi);
      flushSync(() => {
        for (const listener of environmentRuntimeMock.connectionListeners) {
          listener();
        }
      });

      await vi.waitFor(() => {
        expect(commitGraph).toHaveBeenCalledTimes(1);
      });
      await expect.element(page.getByText("Polish source control graph")).toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps saying in the panel why Git couldn't be initialized", async () => {
    const detail = "Git isn't installed. Click Install and try again when it finishes.";
    const init = vi.fn(async () => {
      throw Object.assign(new Error("Git command failed"), { detail });
    });
    const mounted = await renderPanel({
      status: makeStatus({ isRepo: false, refName: null, hasPrimaryRemote: false }),
      environmentApi: makeEnvironmentApi({ vcs: { init } }),
    });

    try {
      await page.getByRole("button", { name: "Initialize Git" }).click();
      await expect.element(page.getByRole("alert")).toHaveTextContent(detail);
      expect(init).toHaveBeenCalledWith({ cwd: CWD, offerGitSetup: true });
    } finally {
      await mounted.cleanup();
    }
  });

  it("warns about an ancestor repository and unlocks mutations only after confirmation", async () => {
    const stageChanges: EnvironmentApi["vcs"]["stageChanges"] = vi.fn(async (input) => ({
      stagedPaths: input.filePaths,
    }));
    const mounted = await renderPanel({
      status: makeStatus({
        repositoryRoot: "/repo",
        repositoryRootRelation: "ancestor",
        hasWorkingTreeChanges: true,
        workingTree: {
          files: [
            {
              path: "../sibling/app.ts",
              indexStatus: null,
              worktreeStatus: "untracked",
              insertions: 4,
              deletions: 0,
            },
          ],
          insertions: 4,
          deletions: 0,
        },
      }),
      environmentApi: makeEnvironmentApi({ vcs: { stageChanges } }),
    });

    try {
      await expect.element(page.getByText("Parent repository detected")).toBeVisible();
      await expect.element(page.getByText("/repo", { exact: true })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Initialize here" })).toBeVisible();

      const stageButton = page.getByRole("button", {
        name: "Stage changes to ../sibling/app.ts",
      });
      await expect.element(stageButton).toBeDisabled();

      await page.getByRole("button", { name: "Use parent repository" }).click();
      await expect.element(stageButton).not.toBeDisabled();
      await hoverChangedFileRow("../sibling/app.ts");
      await stageButton.click();
      await vi.waitFor(() => {
        expect(stageChanges).toHaveBeenCalledWith({
          cwd: CWD,
          filePaths: ["../sibling/app.ts"],
        });
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("confirms and discards a selected file change", async () => {
    const discardChanges: EnvironmentApi["vcs"]["discardChanges"] = vi.fn(async (input) => ({
      discardedPaths: input.filePaths,
    }));
    const status = makeStatus({
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [
          {
            path: "src/app.ts",
            indexStatus: null,
            worktreeStatus: "modified",
            insertions: 2,
            deletions: 1,
          },
          {
            path: "src/new.ts",
            indexStatus: null,
            worktreeStatus: "untracked",
            insertions: 1,
            deletions: 0,
          },
        ],
        insertions: 3,
        deletions: 1,
      },
    });
    const mounted = await renderPanel({
      status,
      environmentApi: makeEnvironmentApi({ vcs: { discardChanges } }),
    });

    try {
      await expect.element(page.getByText("app.ts")).toBeVisible();
      const statusBadge = document.querySelector('[aria-label="Working tree: Modified"]');
      expect(statusBadge).toBeInstanceOf(HTMLElement);
      expect(statusBadge?.textContent).toBe("M");
      const untrackedBadge = document.querySelector('[aria-label="Untracked"]');
      expect(untrackedBadge).toBeInstanceOf(HTMLElement);
      expect(untrackedBadge?.textContent).toBe("U");

      await hoverChangedFileRow("src/app.ts");
      await page.getByRole("button", { name: "Discard changes to src/app.ts" }).click();

      await expect.element(page.getByText("Discard changes?")).toBeVisible();
      await expect.element(page.getByText(/Staged changes will be preserved/)).toBeVisible();

      await page.getByRole("button", { name: "Discard" }).click();

      await vi.waitFor(() => {
        expect(discardChanges).toHaveBeenCalledWith({
          cwd: CWD,
          filePaths: ["src/app.ts"],
          scope: "unstaged",
        });
      });
      await vi.waitFor(() => {
        expect(gitStatusMock.refreshGitStatus).toHaveBeenCalledWith({
          environmentId: ENVIRONMENT_ID,
          cwd: CWD,
        });
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps commit message generation unavailable while discard is pending", async () => {
    const deferred = createDeferredPromise<{ readonly discardedPaths: readonly string[] }>();
    const discardChanges: EnvironmentApi["vcs"]["discardChanges"] = vi.fn(async (input) =>
      deferred.promise.then(() => ({ discardedPaths: input.filePaths })),
    );
    const status = makeStatus({
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [
          {
            path: "src/app.ts",
            indexStatus: null,
            worktreeStatus: "modified",
            insertions: 2,
            deletions: 1,
          },
        ],
        insertions: 2,
        deletions: 1,
      },
    });
    const mounted = await renderPanel({
      status,
      environmentApi: makeEnvironmentApi({ vcs: { discardChanges } }),
    });

    try {
      await hoverChangedFileRow("src/app.ts");
      await page.getByRole("button", { name: "Discard changes to src/app.ts" }).click();
      await page.getByRole("button", { name: "Discard" }).click();

      await vi.waitFor(() => expect(discardChanges).toHaveBeenCalled());
      await expect
        .element(page.getByRole("button", { name: "Source control actions" }))
        .toBeDisabled();
      expect(gitActionMock.generateCommitMessage).not.toHaveBeenCalled();

      deferred.resolve({ discardedPaths: ["src/app.ts"] });
    } finally {
      await mounted.cleanup();
    }
  });

  it("aligns the primary action row with the secondary action row", async () => {
    const status = makeStatus({
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [
          {
            path: "src/app.ts",
            indexStatus: null,
            worktreeStatus: "modified",
            insertions: 2,
            deletions: 1,
          },
        ],
        insertions: 2,
        deletions: 1,
      },
    });
    const mounted = await renderPanel({ status });

    try {
      const primaryButton = page
        .getByRole("button", { name: "Generate, commit all & push" })
        .element();
      const optionsButton = page.getByRole("button", { name: "Source control actions" }).element();
      const pullButton = page.getByRole("button", { name: "Pull" }).element();
      const newPrButton = page.getByRole("button", { name: "New PR" }).element();

      const primaryRect = primaryButton.getBoundingClientRect();
      const optionsRect = optionsButton.getBoundingClientRect();
      const pullRect = pullButton.getBoundingClientRect();
      const newPrRect = newPrButton.getBoundingClientRect();

      expect(Math.abs(primaryRect.left - pullRect.left)).toBeLessThanOrEqual(1);
      expect(Math.abs(optionsRect.right - newPrRect.right)).toBeLessThanOrEqual(1);
      expect(Math.abs(optionsRect.height - primaryRect.height)).toBeLessThanOrEqual(1);
      expect(Math.abs(optionsRect.height - newPrRect.height)).toBeLessThanOrEqual(1);
      expect(Math.abs(optionsRect.width - 24)).toBeLessThanOrEqual(1);
    } finally {
      await mounted.cleanup();
    }
  });

  it("confirms the visible stash, pull, and restore flow for a dirty branch", async () => {
    const pull: EnvironmentApi["vcs"]["pull"] = vi.fn(async () => ({
      status: "pulled_with_restored_changes" as const,
      refName: "main",
      upstreamRef: "origin/main",
      stashId: "0123456789abcdef0123456789abcdef01234567",
      stashDropped: true,
    }));
    const status = makeStatus({
      hasWorkingTreeChanges: true,
      behindCount: 1,
      workingTree: {
        files: [
          {
            path: "src/app.ts",
            indexStatus: null,
            worktreeStatus: "modified",
            insertions: 2,
            deletions: 1,
          },
        ],
        insertions: 2,
        deletions: 1,
      },
    });
    const mounted = await renderPanel({
      status,
      environmentApi: makeEnvironmentApi({ vcs: { pull } }),
    });

    try {
      await page.getByRole("button", { name: "Stash & pull" }).click();

      await expect.element(page.getByText("Stash, pull, and restore?")).toBeInTheDocument();
      await expect
        .element(page.getByText(/Nothing will be committed or pushed/))
        .toBeInTheDocument();
      expect(pull).not.toHaveBeenCalled();

      await page.getByRole("button", { name: "Stash, pull & restore" }).click();

      await vi.waitFor(() =>
        expect(pull).toHaveBeenCalledWith({
          cwd: CWD,
          stashLocalChanges: true,
        }),
      );
      await expect.element(page.getByText("Stash, pull, and restore?")).not.toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps recovery details visible when protected changes conflict", async () => {
    const pull: EnvironmentApi["vcs"]["pull"] = vi.fn(async () => ({
      status: "pulled_with_restore_conflicts" as const,
      refName: "main",
      upstreamRef: "origin/main",
      stashId: "0123456789abcdef0123456789abcdef01234567",
      recoveryRef: "refs/threadlines/recovery/stash/main/example",
      conflictedPaths: ["src/app.ts"],
    }));
    const mounted = await renderPanel({
      status: makeStatus({
        hasWorkingTreeChanges: true,
        behindCount: 1,
        workingTree: {
          files: [
            {
              path: "src/app.ts",
              indexStatus: null,
              worktreeStatus: "modified",
              insertions: 2,
              deletions: 1,
            },
          ],
          insertions: 2,
          deletions: 1,
        },
      }),
      environmentApi: makeEnvironmentApi({ vcs: { pull } }),
    });

    try {
      await page.getByRole("button", { name: "Stash & pull" }).click();
      await page.getByRole("button", { name: "Stash, pull & restore" }).click();

      await expect
        .element(page.getByText("Branch updated; local changes need attention"))
        .toBeInTheDocument();
      await expect.element(page.getByText("src/app.ts")).toBeInTheDocument();
      await expect
        .element(page.getByText("refs/threadlines/recovery/stash/main/example"))
        .toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("lists and applies an exact stash from the stash manager", async () => {
    const listStashes: EnvironmentApi["vcs"]["listStashes"] = vi.fn(async () => ({
      stashes: [
        {
          id: "0123456789abcdef0123456789abcdef01234567",
          selector: "stash@{0}",
          message: "On main: Explorer fix",
          createdAt: "2026-07-24T12:00:00.000Z",
          recoveryBranch: null,
        },
      ],
    }));
    const applyStash: EnvironmentApi["vcs"]["applyStash"] = vi.fn(async (input) => ({
      status: "applied" as const,
      stashId: input.expectedStashId,
      dropped: false,
      conflictedPaths: [],
    }));
    const mounted = await renderPanel({
      environmentApi: makeEnvironmentApi({ vcs: { listStashes, applyStash } }),
    });

    try {
      await expect.element(page.getByRole("button", { name: "Stashes (1)" })).toBeInTheDocument();
      await page.getByRole("button", { name: "Stashes (1)" }).click();
      await expect.element(page.getByText("On main: Explorer fix")).toBeInTheDocument();

      await page.getByRole("button", { name: "Apply" }).click();

      await vi.waitFor(() =>
        expect(applyStash).toHaveBeenCalledWith({
          cwd: CWD,
          selector: "stash@{0}",
          expectedStashId: "0123456789abcdef0123456789abcdef01234567",
          dropAfterApply: false,
        }),
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("labels a pull recovery backup and explains disabled restore actions", async () => {
    const listStashes: EnvironmentApi["vcs"]["listStashes"] = vi.fn(async () => ({
      stashes: [
        {
          id: "0123456789abcdef0123456789abcdef01234567",
          selector: "stash@{0}",
          message: "On main: Threadlines pull main recovery-operation",
          createdAt: "2026-07-24T12:00:00.000Z",
          recoveryBranch: "main",
        },
      ],
    }));
    const mounted = await renderPanel({
      status: makeStatus({ hasWorkingTreeChanges: true }),
      environmentApi: makeEnvironmentApi({ vcs: { listStashes } }),
    });

    try {
      await page.getByRole("button", { name: "Stashes (1)" }).click();

      await expect
        .element(page.getByText("Before pulling main", { exact: true }))
        .toBeInTheDocument();
      await expect.element(page.getByText("Recovery backup", { exact: true })).toBeInTheDocument();
      await expect
        .element(page.getByText("Created automatically before pulling", { exact: false }))
        .toBeInTheDocument();
      await expect
        .element(
          page.getByText(
            "Apply and Pop are unavailable while this checkout has uncommitted changes.",
            { exact: false },
          ),
        )
        .toBeInTheDocument();
      await expect.element(page.getByRole("button", { name: "Apply" })).toBeDisabled();
      await expect.element(page.getByRole("button", { name: "Pop" })).toBeDisabled();
    } finally {
      await mounted.cleanup();
    }
  });

  it("aligns the empty stash state with the dialog content", async () => {
    const mounted = await renderPanel();

    try {
      await expect.element(page.getByRole("button", { name: "Stashes" })).not.toBeInTheDocument();
      await page.getByRole("button", { name: "Source control actions" }).click();
      await page.getByRole("menuitem", { name: "View stashes" }).click();

      const emptyState = page.getByText("No stashes yet.").element();
      expect(getComputedStyle(emptyState).paddingLeft).toBe("24px");
      expect(getComputedStyle(emptyState).paddingRight).toBe("24px");
    } finally {
      await mounted.cleanup();
    }
  });

  it("confirms a rewritten upstream with an equivalent snapshot before recovering", async () => {
    const results: VcsPullResult[] = [
      {
        status: "requires_history_reconciliation",
        refName: "main",
        upstreamRef: "origin/main",
        localSha: "1111111111111111111111111111111111111111",
        upstreamSha: "2222222222222222222222222222222222222222",
        equivalentUpstreamCommitSha: "3333333333333333333333333333333333333333",
      },
      {
        status: "reconciled",
        refName: "main",
        upstreamRef: "origin/main",
        recoveryRef: "refs/threadlines/recovery/main-20260713T120000Z",
      },
    ];
    const pull: EnvironmentApi["vcs"]["pull"] = vi.fn(async () => {
      const result = results.shift();
      if (!result) {
        throw new Error("Unexpected pull");
      }
      return result;
    });
    const mounted = await renderPanel({
      status: makeStatus({ aheadCount: 18, behindCount: 35 }),
      environmentApi: makeEnvironmentApi({ vcs: { pull } }),
    });

    try {
      const resolveButton = page.getByRole("button", { name: "Resolve" });
      await expect.element(resolveButton).toBeEnabled();
      await resolveButton.click();

      await expect.element(page.getByText("Branch histories are unrelated")).toBeInTheDocument();
      await expect
        .element(page.getByText(/Threadlines found your current file snapshot/))
        .toBeInTheDocument();
      await expect.element(page.getByText(/333333333333/)).toBeInTheDocument();

      await page.getByRole("button", { name: "Back up local & use upstream" }).click();

      await vi.waitFor(() => {
        expect(pull).toHaveBeenCalledTimes(2);
        expect(pull).toHaveBeenLastCalledWith({
          cwd: CWD,
          historyReconciliation: {
            refName: "main",
            upstreamRef: "origin/main",
            expectedLocalSha: "1111111111111111111111111111111111111111",
            expectedUpstreamSha: "2222222222222222222222222222222222222222",
          },
        });
      });
      await expect
        .element(page.getByText("Branch histories are unrelated"))
        .not.toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("warns when rewritten upstream has no equivalent snapshot and cancels safely", async () => {
    const pull: EnvironmentApi["vcs"]["pull"] = vi.fn(async () => ({
      status: "requires_history_reconciliation" as const,
      refName: "main",
      upstreamRef: "origin/main",
      localSha: "1111111111111111111111111111111111111111",
      upstreamSha: "2222222222222222222222222222222222222222",
      equivalentUpstreamCommitSha: null,
    }));
    const mounted = await renderPanel({
      status: makeStatus({ aheadCount: 2, behindCount: 3 }),
      environmentApi: makeEnvironmentApi({ vcs: { pull } }),
    });

    try {
      await page.getByRole("button", { name: "Resolve" }).click();

      await expect
        .element(page.getByText(/Threadlines could not match your current file snapshot/))
        .toBeInTheDocument();
      await expect.element(page.getByText(/backup stays local/i)).toBeInTheDocument();

      await page.getByRole("button", { name: "Cancel" }).click();

      await expect
        .element(page.getByText("Branch histories are unrelated"))
        .not.toBeInTheDocument();
      expect(pull).toHaveBeenCalledTimes(1);
    } finally {
      await mounted.cleanup();
    }
  });

  it("requires a clean working tree before resolving known divergence", async () => {
    const pull: EnvironmentApi["vcs"]["pull"] = vi.fn(async () => ({
      status: "skipped_up_to_date" as const,
      refName: "main",
      upstreamRef: "origin/main",
    }));
    const mounted = await renderPanel({
      status: makeStatus({
        aheadCount: 1,
        behindCount: 1,
        hasWorkingTreeChanges: true,
      }),
      environmentApi: makeEnvironmentApi({ vcs: { pull } }),
    });

    try {
      await expect.element(page.getByRole("button", { name: "Resolve" })).toBeDisabled();
      expect(pull).not.toHaveBeenCalled();
    } finally {
      await mounted.cleanup();
    }
  });

  it.each(["success", "failure"])(
    "refreshes pull queries once on %s without requesting another status fetch",
    async (outcome) => {
      const pull: EnvironmentApi["vcs"]["pull"] = vi.fn(async () => {
        if (outcome === "failure") throw new Error("Pull failed");
        return { status: "pulled" as const, refName: "main", upstreamRef: "origin/main" };
      });
      const mounted = await renderPanel({
        status: makeStatus({ behindCount: 1 }),
        environmentApi: makeEnvironmentApi({ vcs: { pull } }),
      });
      try {
        const invalidate = vi.spyOn(mounted.queryClient, "invalidateQueries");
        const button = page.getByRole("button", { name: "Pull" });
        await button.click();
        await vi.waitFor(() => expect(pull).toHaveBeenCalledOnce());
        await expect.element(button).not.toBeDisabled();
        expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([
          gitQueryKeys.refs(ENVIRONMENT_ID, CWD),
          gitQueryKeys.commitGraphPrefix(ENVIRONMENT_ID, CWD),
        ]);
        expect(gitStatusMock.refreshGitStatus).not.toHaveBeenCalled();
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("holds Pull while a branch switch started elsewhere changes this checkout", async () => {
    const switched = createDeferredPromise<VcsSwitchRefResult>();
    const switchRef: EnvironmentApi["vcs"]["switchRef"] = vi.fn(async () => switched.promise);
    const mounted = await renderPanel({
      status: makeStatus({ behindCount: 1 }),
      environmentApi: makeEnvironmentApi({ vcs: { switchRef } }),
    });

    try {
      const pullButton = page.getByRole("button", { name: "Pull" });
      await expect.element(pullButton).not.toBeDisabled();

      // The composer's branch picker, reading a worktree, switches this checkout.
      void new MutationObserver(
        mounted.queryClient,
        gitCheckoutMutationOptions({
          environmentId: ENVIRONMENT_ID,
          cwd: "/repo/project-worktree",
          queryClient: mounted.queryClient,
        }),
      ).mutate({ cwd: CWD, refName: "main" });

      await expect.element(pullButton).toBeDisabled();
      switched.resolve({ refName: "main" });
      await expect.element(pullButton).not.toBeDisabled();
    } finally {
      await mounted.cleanup();
    }
  });

  it("pulls from the chat header's behind count without opening the Source tab", async () => {
    const pull: EnvironmentApi["vcs"]["pull"] = vi.fn(async () => ({
      status: "pulled" as const,
      refName: "main",
      upstreamRef: "origin/main",
    }));
    const showContextMenu = vi.fn(async () => "pull" as const);
    window.nativeApi = { contextMenu: { show: showContextMenu } } as unknown as LocalApi;
    gitStatusMock.data = makeStatus({ behindCount: 2 });
    __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, makeEnvironmentApi({ vcs: { pull } }));
    const onOpenSourceTab = vi.fn();
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const screen = await render(
      <AppAtomRegistryProvider>
        <QueryClientProvider client={queryClient}>
          <HeaderSourceChanges
            environmentId={ENVIRONMENT_ID}
            cwd={CWD}
            threadRef={null}
            workingTreeChanges={null}
            remoteBehindCount={2}
            onOpenSourceTab={onOpenSourceTab}
          />
        </QueryClientProvider>
      </AppAtomRegistryProvider>,
    );

    try {
      document.querySelector("[data-header-source-changes]")?.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 9,
          clientY: 9,
        }),
      );

      await vi.waitFor(() => expect(pull).toHaveBeenCalledWith({ cwd: CWD }));
      expect(showContextMenu).toHaveBeenCalledWith(
        [
          { id: "pull", label: "Pull 2 commits", disabled: false },
          { id: "open-source-tab", label: "Open Source tab", separatorBefore: true },
        ],
        { x: 9, y: 9 },
      );
      expect(onOpenSourceTab).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
      queryClient.clear();
    }
  });

  it("pulls on a quick-pull click of the header's behind count, and opens the Source tab on a plain one", async () => {
    const pull: EnvironmentApi["vcs"]["pull"] = vi.fn(async () => ({
      status: "pulled" as const,
      refName: "main",
      upstreamRef: "origin/main",
    }));
    gitStatusMock.data = makeStatus({ behindCount: 2 });
    __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, makeEnvironmentApi({ vcs: { pull } }));
    const onOpenSourceTab = vi.fn();
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const screen = await render(
      <AppAtomRegistryProvider>
        <QueryClientProvider client={queryClient}>
          <HeaderSourceChanges
            environmentId={ENVIRONMENT_ID}
            cwd={CWD}
            threadRef={null}
            workingTreeChanges={null}
            remoteBehindCount={2}
            onOpenSourceTab={onOpenSourceTab}
          />
        </QueryClientProvider>
      </AppAtomRegistryProvider>,
    );
    const clickCount = (modifiers: { metaKey?: boolean; ctrlKey?: boolean }) =>
      document
        .querySelector("[data-header-source-changes]")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...modifiers }));

    try {
      clickCount({});
      expect(onOpenSourceTab).toHaveBeenCalledTimes(1);
      expect(pull).not.toHaveBeenCalled();

      clickCount(isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true });
      await vi.waitFor(() => expect(pull).toHaveBeenCalledWith({ cwd: CWD }));
      expect(onOpenSourceTab).toHaveBeenCalledTimes(1);
    } finally {
      await screen.unmount();
      queryClient.clear();
    }
  });

  it("ignores a rewritten-history response after switching checkouts", async () => {
    const deferred = createDeferredPromise<VcsPullResult>();
    const pullFromFirstCheckout: EnvironmentApi["vcs"]["pull"] = vi.fn(
      async () => deferred.promise,
    );
    const pullFromSecondCheckout: EnvironmentApi["vcs"]["pull"] = vi.fn(async () => ({
      status: "skipped_up_to_date" as const,
      refName: "main",
      upstreamRef: "origin/main",
    }));
    const firstEnvironmentApi = makeEnvironmentApi({
      vcs: { pull: pullFromFirstCheckout },
    });
    const secondEnvironmentApi = makeEnvironmentApi({
      vcs: { pull: pullFromSecondCheckout },
    });
    const secondTarget: SourceControlProjectTarget = {
      ...TARGET,
      environmentId: OTHER_ENVIRONMENT_ID,
      projectCwd: "/repo/other",
      cwd: "/repo/other",
      name: "Other checkout",
    };
    gitStatusMock.data = makeStatus({ behindCount: 1 });
    __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, firstEnvironmentApi);
    __setEnvironmentApiOverrideForTests(OTHER_ENVIRONMENT_ID, secondEnvironmentApi);

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    const host = document.createElement("div");
    host.style.width = "420px";
    host.style.height = "720px";
    document.body.append(host);
    let switchCheckout: (() => void) | null = null;

    function PanelHarness() {
      const [panelTarget, setPanelTarget] = useState(TARGET);
      useEffect(() => {
        switchCheckout = () => setPanelTarget(secondTarget);
        return () => {
          switchCheckout = null;
        };
      }, []);

      return (
        <AppAtomRegistryProvider>
          <QueryClientProvider client={queryClient}>
            <SourceControlPanel target={panelTarget} activeThreadRef={null} />
          </QueryClientProvider>
        </AppAtomRegistryProvider>
      );
    }

    const router = createTestRouter(<PanelHarness />);
    const screen = await render(<RouterProvider router={router} />, { container: host });

    try {
      await page.getByRole("button", { name: "Pull" }).click();
      await vi.waitFor(() => expect(pullFromFirstCheckout).toHaveBeenCalledTimes(1));

      flushSync(() => switchCheckout?.());
      deferred.resolve({
        status: "requires_history_reconciliation",
        refName: "main",
        upstreamRef: "origin/main",
        localSha: "1111111111111111111111111111111111111111",
        upstreamSha: "2222222222222222222222222222222222222222",
        equivalentUpstreamCommitSha: "3333333333333333333333333333333333333333",
      });

      await expect.element(page.getByRole("button", { name: "Pull" })).toBeEnabled();
      await expect
        .element(page.getByText("Branch histories are unrelated"))
        .not.toBeInTheDocument();
      await expect
        .element(page.getByRole("button", { name: "Back up local & use upstream" }))
        .not.toBeInTheDocument();
      expect(pullFromFirstCheckout).toHaveBeenCalledTimes(1);
      expect(pullFromSecondCheckout).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
      queryClient.clear();
      host.remove();
    }
  });

  it("opens a manual commit message editor from the actions dropdown", async () => {
    const status = makeStatus({
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [
          {
            path: "src/app.ts",
            indexStatus: null,
            worktreeStatus: "modified",
            insertions: 2,
            deletions: 1,
          },
        ],
        insertions: 2,
        deletions: 1,
      },
    });
    const mounted = await renderPanel({ status });

    try {
      await page.getByRole("button", { name: "Source control actions" }).click();
      await page.getByText("Write message").click();

      const textarea = getCommitMessageTextarea();
      expect(textarea.value).toBe("");
      expect(textarea.disabled).toBe(false);
      await expect
        .element(page.getByRole("button", { name: "Generate, commit all & push" }))
        .toBeVisible();
      expect(gitActionMock.generateCommitMessage).not.toHaveBeenCalled();

      await page.getByPlaceholder("Commit message").fill("Describe the manual change");
      await expect.element(page.getByRole("button", { name: "Commit all & push" })).toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps the commit message above an iPhone keyboard in the phone's panel sheet", async () => {
    // An iPhone SE: the smallest screen, with its keyboard and the bar of
    // field arrows above it.
    const keyboardHeight = 260;
    await page.viewport(375, 667);
    document.documentElement.style.setProperty(CHAT_HEADER_BOTTOM_CSS_VAR, "56px");
    const status = makeStatus({
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [
          {
            path: "src/app.ts",
            indexStatus: null,
            worktreeStatus: "modified",
            insertions: 2,
            deletions: 1,
          },
        ],
        insertions: 2,
        deletions: 1,
      },
    });
    const mounted = await renderPanel({ status, inPhoneSheet: true });

    try {
      await page.getByRole("button", { name: "Source control actions" }).click();
      await page.getByText("Write message").click();
      const textarea = getCommitMessageTextarea();
      // Under 16px, iPhone Safari zooms the page in when the field takes focus.
      expect(getComputedStyle(textarea).fontSize).toBe("16px");

      showOnScreenKeyboard({ height: keyboardHeight, pageScrolledUpBy: 0 });

      await vi.waitFor(() => {
        const popup = textarea.closest<HTMLElement>('[data-slot="drawer-popup"]');
        expect(popup?.getBoundingClientRect().bottom).toBeCloseTo(
          window.innerHeight - keyboardHeight,
          0,
        );
        expect(textarea.getBoundingClientRect().bottom).toBeLessThanOrEqual(
          window.innerHeight - keyboardHeight,
        );
      });
    } finally {
      vi.restoreAllMocks();
      document.documentElement.style.removeProperty(CHAT_HEADER_BOTTOM_CSS_VAR);
      await mounted.cleanup();
      await page.viewport(1_600, 1_300);
    }
  });

  it("clears the commit message draft when discarding changes", async () => {
    const discardChanges: EnvironmentApi["vcs"]["discardChanges"] = vi.fn(async (input) => ({
      discardedPaths: input.filePaths,
    }));
    const status = makeStatus({
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [
          {
            path: "src/app.ts",
            indexStatus: null,
            worktreeStatus: "modified",
            insertions: 2,
            deletions: 1,
          },
        ],
        insertions: 2,
        deletions: 1,
      },
    });
    const mounted = await renderPanel({
      status,
      environmentApi: makeEnvironmentApi({ vcs: { discardChanges } }),
    });

    try {
      await page.getByRole("button", { name: "Source control actions" }).click();
      await page.getByText("Generate message").click();

      await vi.waitFor(() => {
        expect(getCommitMessageTextarea().value).toBe("Update app change");
      });

      await hoverChangedFileRow("src/app.ts");
      await page.getByRole("button", { name: "Discard changes to src/app.ts" }).click();
      await page.getByRole("button", { name: "Discard" }).click();

      await vi.waitFor(() => expect(discardChanges).toHaveBeenCalled());
      await vi.waitFor(() => {
        expect(document.querySelector('textarea[placeholder="Commit message"]')).toBeNull();
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("hides the commit message editor after a generated draft is cleared and blurred", async () => {
    const status = makeStatus({
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [
          {
            path: "src/app.ts",
            indexStatus: null,
            worktreeStatus: "modified",
            insertions: 2,
            deletions: 1,
          },
        ],
        insertions: 2,
        deletions: 1,
      },
    });
    const mounted = await renderPanel({ status });

    try {
      await page.getByRole("button", { name: "Source control actions" }).click();
      await page.getByText("Generate message").click();

      await vi.waitFor(() => {
        expect(getCommitMessageTextarea().value).toBe("Update app change");
      });

      await page.getByPlaceholder("Commit message").fill("");
      expect(getCommitMessageTextarea().value).toBe("");

      getCommitMessageTextarea().blur();

      await vi.waitFor(() => {
        expect(getCommitMessageTextarea().disabled).toBe(true);
      });
      await vi.waitFor(() => {
        expect(document.querySelector('textarea[placeholder="Commit message"]')).toBeNull();
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("closes the empty commit message editor when generation fails without a draft", async () => {
    gitActionMock.generateCommitMessage.mockRejectedValue(new Error("usage limit reached"));
    const status = makeStatus({
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [
          {
            path: "src/app.ts",
            indexStatus: null,
            worktreeStatus: "modified",
            insertions: 2,
            deletions: 1,
          },
        ],
        insertions: 2,
        deletions: 1,
      },
    });
    const mounted = await renderPanel({ status });

    try {
      await page.getByRole("button", { name: "Source control actions" }).click();
      await page.getByText("Generate message").click();

      await vi.waitFor(() => {
        expect(gitActionMock.toastAdd).toHaveBeenCalledWith(
          expect.objectContaining({
            title: "Couldn't write the commit message",
            description: "usage limit reached",
          }),
        );
      });
      await vi.waitFor(() => {
        expect(document.querySelector('textarea[placeholder="Commit message"]')).toBeNull();
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows inline progress while generating a commit message from the dropdown", async () => {
    const deferred = createDeferredPromise<{
      readonly subject: string;
      readonly body: string;
      readonly message: string;
    }>();
    gitActionMock.generateCommitMessage.mockImplementation(async () => deferred.promise);
    const status = makeStatus({
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [
          {
            path: "src/app.ts",
            indexStatus: null,
            worktreeStatus: "modified",
            insertions: 2,
            deletions: 1,
          },
        ],
        insertions: 2,
        deletions: 1,
      },
    });
    const mounted = await renderPanel({ status });

    try {
      await page.getByRole("button", { name: "Source control actions" }).click();
      await page.getByText("Generate message").click();

      await expect.element(page.getByText("Generating commit message...")).toBeVisible();
      await expect.element(page.getByText("Reading the current Git diff")).toBeVisible();
      expect(getCommitMessageTextarea().disabled).toBe(true);

      deferred.resolve({
        subject: "Update app change",
        body: "",
        message: "Update app change",
      });

      await expect.element(page.getByText("Generating commit message...")).not.toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps stacked git action progress inline and reserves toasts for the final result", async () => {
    const actionResult: GitRunStackedActionResult = {
      action: "commit_push",
      branch: { status: "skipped_not_requested" },
      commit: {
        status: "created",
        commitSha: "abc1234def5678",
        subject: "feat: keep progress inline",
      },
      push: {
        status: "pushed",
        branch: "feature/source-control",
        upstreamBranch: "origin/feature/source-control",
      },
      pr: { status: "skipped_not_requested" },
      toast: {
        title: "Pushed abc1234 to origin/feature/source-control",
        description: "feat: keep progress inline",
        cta: { kind: "none" },
      },
    };
    const deferred = createDeferredPromise<GitRunStackedActionResult>();
    gitActionMock.runStackedAction.mockImplementation(
      (
        input: { readonly actionId: string; readonly action: "commit_push"; readonly cwd: string },
        options?: { readonly onProgress?: (event: GitActionProgressEvent) => void },
      ) => {
        options?.onProgress?.({
          actionId: input.actionId,
          action: input.action,
          cwd: input.cwd,
          kind: "phase_started",
          phase: "commit",
          label: "Committing...",
        });
        return deferred.promise;
      },
    );
    const status = makeStatus({
      refName: "feature/source-control",
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [
          {
            path: "src/app.ts",
            indexStatus: null,
            worktreeStatus: "modified",
            insertions: 2,
            deletions: 1,
          },
        ],
        insertions: 2,
        deletions: 1,
      },
    });
    const mounted = await renderPanel({ status });

    try {
      await page.getByRole("button", { name: "Generate, commit all & push" }).click();

      await expect.element(page.getByText("Committing...")).toBeVisible();
      expect(gitActionMock.toastAdd).not.toHaveBeenCalled();
      expect(gitActionMock.toastUpdate).not.toHaveBeenCalled();

      deferred.resolve(actionResult);

      await vi.waitFor(() => {
        expect(gitActionMock.toastAdd).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "success",
            title: "Pushed abc1234 to origin/feature/source-control",
            description: "feat: keep progress inline",
          }),
        );
      });
      await expect.element(page.getByText("Committing...")).not.toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("restores inline stacked git action progress when the panel remounts mid-action", async () => {
    const actionResult: GitRunStackedActionResult = {
      action: "commit_push",
      branch: { status: "skipped_not_requested" },
      commit: {
        status: "created",
        commitSha: "abc1234def5678",
        subject: "feat: survive remounts",
      },
      push: {
        status: "pushed",
        branch: "feature/source-control",
        upstreamBranch: "origin/feature/source-control",
      },
      pr: { status: "skipped_not_requested" },
      toast: {
        title: "Pushed abc1234 to origin/feature/source-control",
        description: "feat: survive remounts",
        cta: { kind: "none" },
      },
    };
    const deferred = createDeferredPromise<GitRunStackedActionResult>();
    gitActionMock.runStackedAction.mockImplementation(
      (
        input: { readonly actionId: string; readonly action: "commit_push"; readonly cwd: string },
        options?: { readonly onProgress?: (event: GitActionProgressEvent) => void },
      ) => {
        options?.onProgress?.({
          actionId: input.actionId,
          action: input.action,
          cwd: input.cwd,
          kind: "phase_started",
          phase: "commit",
          label: "Committing...",
        });
        return deferred.promise;
      },
    );
    gitStatusMock.data = makeStatus({
      refName: "feature/source-control",
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [
          {
            path: "src/app.ts",
            indexStatus: null,
            worktreeStatus: "modified",
            insertions: 2,
            deletions: 1,
          },
        ],
        insertions: 2,
        deletions: 1,
      },
    });
    __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, makeEnvironmentApi());

    // One query client across both mounts: the mutation keeps running in its
    // cache while the panel is unmounted, mirroring the diff viewer round trip.
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    const mountPanel = async () => {
      const host = document.createElement("div");
      host.style.width = "420px";
      host.style.height = "720px";
      document.body.append(host);
      const router = createTestRouter(
        <AppAtomRegistryProvider>
          <QueryClientProvider client={queryClient}>
            <SourceControlPanel target={TARGET} activeThreadRef={null} />
          </QueryClientProvider>
        </AppAtomRegistryProvider>,
      );
      const screen = await render(<RouterProvider router={router} />, { container: host });
      return {
        async unmount() {
          await screen.unmount();
          host.remove();
        },
      };
    };

    let mounted = await mountPanel();
    try {
      await page.getByRole("button", { name: "Generate, commit all & push" }).click();
      await expect.element(page.getByText("Committing...")).toBeVisible();

      await mounted.unmount();
      expect(document.body.textContent ?? "").not.toContain("Committing...");

      mounted = await mountPanel();
      await expect.element(page.getByText("Committing...")).toBeVisible();

      deferred.resolve(actionResult);
      await expect.element(page.getByText("Committing...")).not.toBeInTheDocument();
      await vi.waitFor(() => {
        expect(gitActionMock.toastAdd).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "success",
            title: "Pushed abc1234 to origin/feature/source-control",
          }),
        );
      });
    } finally {
      await mounted.unmount();
      queryClient.clear();
    }
  });

  it("opens changed files in the diff panel on left click", async () => {
    const openInEditor = vi.fn(async () => undefined);
    const onOpenDiff = vi.fn();
    window.nativeApi = {
      shell: { openInEditor, openExternal: vi.fn(async () => undefined) },
      server: { getConfig: vi.fn(async () => ({ availableEditors: ["cursor"] })) },
      contextMenu: { show: vi.fn(async () => null) },
    } as unknown as LocalApi;
    const status = makeStatus({
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [
          {
            path: "src/new.ts",
            indexStatus: null,
            worktreeStatus: "untracked",
            insertions: 246,
            deletions: 0,
          },
        ],
        insertions: 246,
        deletions: 0,
      },
    });
    const mounted = await renderPanel({ status, onOpenDiff });

    try {
      const diffButton = document.querySelector('button[aria-label="Open diff for src/new.ts"]');
      expect(diffButton).toBeInstanceOf(HTMLButtonElement);
      expect(getComputedStyle(diffButton as HTMLButtonElement).cursor).toBe("pointer");

      await page.getByRole("button", { name: "Open diff for src/new.ts" }).click();

      expect(onOpenDiff).toHaveBeenCalledWith("src/new.ts");
      expect(openInEditor).not.toHaveBeenCalled();
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens changed files in the preferred editor from the context menu", async () => {
    const openInEditor = vi.fn(async () => undefined);
    const showContextMenu = vi.fn(async () => "open-in-editor" as const);
    window.nativeApi = {
      shell: { openInEditor, openExternal: vi.fn(async () => undefined) },
      contextMenu: { show: showContextMenu },
    } as unknown as LocalApi;
    // Editors run on the computer hosting the primary server, which is this
    // thread's.
    setServerConfigSnapshot({ availableEditors: ["cursor"] } as unknown as ServerConfig);
    writePrimaryEnvironmentDescriptor({
      environmentId: ENVIRONMENT_ID,
      label: "Local",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.8.0",
      capabilities: { repositoryIdentity: true },
    });
    const status = makeStatus({
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [
          {
            path: "src/new.ts",
            indexStatus: null,
            worktreeStatus: "untracked",
            insertions: 246,
            deletions: 0,
          },
        ],
        insertions: 246,
        deletions: 0,
      },
    });
    const mounted = await renderPanel({ status, onOpenDiff: vi.fn() });

    try {
      const fileButton = document.querySelector('button[aria-label="Open diff for src/new.ts"]');
      expect(fileButton).toBeInstanceOf(HTMLButtonElement);

      fileButton?.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 44,
          clientY: 88,
        }),
      );

      await vi.waitFor(() => {
        expect(showContextMenu).toHaveBeenCalledWith(
          [
            { id: "open-diff", label: "Open diff", disabled: false, separatorBefore: true },
            { id: "open-viewer", label: "Open in file viewer" },
            { id: "open-in-editor", label: "Open in Cursor" },
            { id: "copy-path", label: "Copy path", separatorBefore: true },
            { id: "copy-relative-path", label: "Copy relative path" },
          ],
          { x: 44, y: 88 },
        );
      });
      await vi.waitFor(() => {
        expect(openInEditor).toHaveBeenCalledWith(
          "/repo/project/src/new.ts",
          "cursor",
          "/repo/project",
        );
      });
    } finally {
      writePrimaryEnvironmentDescriptor(null);
      await mounted.cleanup();
    }
  });

  it("defaults changed files to a compact tree and toggles to a list", async () => {
    const status = makeStatus({
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [
          {
            path: "apps/web/src/components/source-control/SourceControlPanel.tsx",
            indexStatus: null,
            worktreeStatus: "modified",
            insertions: 2,
            deletions: 1,
          },
          {
            path: "apps/web/src/components/source-control/SourceControlPanel.browser.tsx",
            indexStatus: null,
            worktreeStatus: "modified",
            insertions: 11,
            deletions: 1,
          },
        ],
        insertions: 13,
        deletions: 2,
      },
    });
    const mounted = await renderPanel({ status });

    try {
      await expect
        .element(page.getByRole("button", { name: "View changes as list" }))
        .toBeVisible();
      await expect
        .element(
          page.getByRole("button", {
            name: "Collapse apps/web/src/components/source-control",
          }),
        )
        .toBeVisible();
      await expect.element(page.getByText("SourceControlPanel.tsx")).toBeVisible();
      await expect.element(page.getByText("SourceControlPanel.browser.tsx")).toBeVisible();

      await page.getByRole("button", { name: "View changes as list" }).click();

      await expect
        .element(page.getByRole("button", { name: "View changes as tree" }))
        .toBeVisible();
      await expect
        .element(
          page.getByRole("button", {
            name: "Collapse apps/web/src/components/source-control",
          }),
        )
        .not.toBeInTheDocument();
      await expect.element(page.getByText("SourceControlPanel.tsx")).toBeVisible();
      await expect.element(page.getByText("SourceControlPanel.browser.tsx")).toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows delayed full names for changed file labels", async () => {
    const longFileName =
      "SourceControlPanelNameThatShouldNeedHoverToReadInTheChangesList.browser.tsx";
    const status = makeStatus({
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [
          {
            path: `apps/web/src/components/source-control/${longFileName}`,
            indexStatus: null,
            worktreeStatus: "modified",
            insertions: 8,
            deletions: 2,
          },
        ],
        insertions: 8,
        deletions: 2,
      },
    });
    const mounted = await renderPanel({ status });

    try {
      const fileLabel = page.getByText(longFileName);
      await expect.element(fileLabel).toBeVisible();

      await fileLabel.hover();
      await new Promise((resolve) => setTimeout(resolve, 600));

      await vi.waitFor(() => {
        const tooltipPopups = Array.from(document.querySelectorAll('[data-slot="tooltip-popup"]'));
        expect(tooltipPopups.some((popup) => popup.textContent?.includes(longFileName))).toBe(true);
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("separates staged and unstaged changes with scoped row actions", async () => {
    const stageChanges: EnvironmentApi["vcs"]["stageChanges"] = vi.fn(async (input) => ({
      stagedPaths: input.filePaths,
    }));
    const unstageChanges: EnvironmentApi["vcs"]["unstageChanges"] = vi.fn(async (input) => ({
      unstagedPaths: input.filePaths,
    }));
    const status = makeStatus({
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [
          {
            path: "README.md",
            indexStatus: "modified",
            worktreeStatus: null,
            insertions: 4,
            deletions: 1,
            stagedInsertions: 4,
            stagedDeletions: 1,
            unstagedInsertions: 0,
            unstagedDeletions: 0,
          },
          {
            path: "src/app.ts",
            indexStatus: null,
            worktreeStatus: "modified",
            insertions: 2,
            deletions: 0,
            stagedInsertions: 0,
            stagedDeletions: 0,
            unstagedInsertions: 2,
            unstagedDeletions: 0,
          },
        ],
        insertions: 6,
        deletions: 1,
      },
    });
    const mounted = await renderPanel({
      status,
      environmentApi: makeEnvironmentApi({ vcs: { stageChanges, unstageChanges } }),
    });

    try {
      await expect.element(page.getByText("Staged Changes")).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Stage changes to src/app.ts" }))
        .toBeVisible();
      const discardFileButton = document.querySelector(
        'button[aria-label="Discard changes to src/app.ts"]',
      );
      const stageFileButton = document.querySelector(
        'button[aria-label="Stage changes to src/app.ts"]',
      );
      const discardAllButton = document.querySelector('button[aria-label="Discard all changes"]');
      const stageAllButton = document.querySelector('button[aria-label="Stage all changes"]');
      if (
        !(discardFileButton instanceof HTMLButtonElement) ||
        !(stageFileButton instanceof HTMLButtonElement) ||
        !(discardAllButton instanceof HTMLButtonElement) ||
        !(stageAllButton instanceof HTMLButtonElement)
      ) {
        throw new Error("Expected source control action buttons to render.");
      }
      expect(discardFileButton.compareDocumentPosition(stageFileButton)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
      expect(discardAllButton.compareDocumentPosition(stageAllButton)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
      for (const button of [discardFileButton, stageFileButton]) {
        const bounds = button.getBoundingClientRect();
        expect(bounds.width).toBeLessThanOrEqual(18);
        expect(bounds.height).toBeLessThanOrEqual(18);
      }

      await hoverChangedFileRow("src/app.ts");
      await page.getByRole("button", { name: "Stage changes to src/app.ts" }).click();
      await vi.waitFor(() => {
        expect(stageChanges).toHaveBeenCalledWith({ cwd: CWD, filePaths: ["src/app.ts"] });
      });

      await hoverChangedFileRow("README.md");
      await page.getByRole("button", { name: "Unstage changes to README.md" }).click();
      await vi.waitFor(() => {
        expect(unstageChanges).toHaveBeenCalledWith({ cwd: CWD, filePaths: ["README.md"] });
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("uses a full-height title strip for the right-panel header", async () => {
    const mounted = await renderPanel();

    try {
      await expect.element(page.getByRole("heading", { name: "Source Control" })).toBeVisible();
      const heading = document.querySelector('h2[aria-label="Source Control"]');
      expect(heading).toBeInstanceOf(HTMLHeadingElement);
      const titleStrip = heading?.closest(".drag-region")?.firstElementChild;
      expect(titleStrip).toBeInstanceOf(HTMLElement);
      expect((titleStrip as HTMLElement).getBoundingClientRect().height).toBeGreaterThanOrEqual(48);
    } finally {
      await mounted.cleanup();
    }
  });

  it("pulses the current commit's halo between the graph's lanes and its node, off the main thread", async () => {
    const mounted = await renderPanel();
    try {
      const halo = await vi.waitFor(() => {
        const found = document.querySelectorAll(".thread-halo[data-graph-node-halo]");
        expect(found).toHaveLength(1);
        return found[0]!;
      });
      expect(halo).toBeInstanceOf(HTMLElement);
      expect(document.querySelectorAll("svg .thread-halo")).toHaveLength(0);
      const lanes = halo.previousElementSibling!;
      const node = halo.nextElementSibling!;
      expect([lanes.tagName, node.tagName]).toEqual(["svg", "svg"]);
      for (const key of ["left", "top", "width", "height"] as const) {
        expect(node.getBoundingClientRect()[key]).toBe(lanes.getBoundingClientRect()[key]);
      }
      for (const animation of halo.getAnimations()) {
        animation.pause();
        animation.currentTime = Number(animation.effect!.getTiming().delay);
      }
      const ring = halo.querySelector("circle")!.getBoundingClientRect();
      const dot = node.querySelector("circle")!.getBoundingClientRect();
      expect(ring.left + ring.width / 2).toBeCloseTo(dot.left + dot.width / 2, 1);
      expect(ring.top + ring.height / 2).toBeCloseTo(dot.top + dot.height / 2, 1);
    } finally {
      await mounted.cleanup();
    }
  });

  it("renders provider-aware links and closes them through the no-drag menu backdrop", async () => {
    const mounted = await renderPanel({
      status: makeStatus({
        sourceControlProvider: {
          kind: "gitlab",
          name: "GitLab",
          baseUrl: "https://gitlab.com",
        },
        remoteWebUrl: "https://gitlab.com/threadlines/threadlines",
      }),
    });

    try {
      await page.getByRole("button", { name: "GitLab links" }).click();
      await expect.element(page.getByText("Merge requests", { exact: true })).toBeVisible();
      await expect.element(page.getByText("Pipelines", { exact: true })).toBeVisible();

      const backdrop = document.querySelector('[data-slot="menu-backdrop"]');
      expect(backdrop).toBeInstanceOf(HTMLElement);
      expect(getComputedStyle(backdrop!).getPropertyValue("-webkit-app-region")).toBe("no-drag");

      backdrop!.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "mouse" }),
      );
      await vi.waitFor(() => {
        expect(document.querySelector('[data-slot="menu-popup"]')).toBeNull();
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps the branch trigger fixed when opening branch actions", async () => {
    const listRefs: EnvironmentApi["vcs"]["listRefs"] = vi.fn(async () => ({
      isRepo: true,
      hasPrimaryRemote: true,
      nextCursor: null,
      totalCount: 3,
      refs: [
        {
          name: "main",
          current: true,
          isDefault: true,
          worktreePath: null,
        },
        {
          name: "feature/source-control",
          current: false,
          isDefault: false,
          worktreePath: null,
        },
        {
          name: "origin/feature/remote",
          current: false,
          isDefault: false,
          isRemote: true,
          worktreePath: null,
        },
      ],
    }));
    const mounted = await renderPanel({
      environmentApi: makeEnvironmentApi({ vcs: { listRefs } }),
    });

    try {
      await expect.element(page.getByRole("button", { name: "Branch: main" })).toBeVisible();
      await expect.element(page.getByText("Polish source control graph")).toBeVisible();
      const branchButton = document.querySelector('button[aria-label="Branch: main"]');
      expect(branchButton).toBeInstanceOf(HTMLButtonElement);
      await vi.waitFor(() => {
        expect((branchButton as HTMLButtonElement).disabled).toBe(false);
      });
      await new Promise((resolve) => window.setTimeout(resolve, 0));

      const before = (branchButton as HTMLButtonElement).getBoundingClientRect();
      await page.getByRole("button", { name: "Branch: main" }).click();
      await expect.element(page.getByText("Create branch...")).toBeVisible();
      await new Promise((resolve) => window.setTimeout(resolve, 0));
      const after = (branchButton as HTMLButtonElement).getBoundingClientRect();

      expect(document.documentElement.hasAttribute("data-base-ui-scroll-locked")).toBe(false);
      expect(Math.abs(after.top - before.top)).toBeLessThan(0.5);
      expect(Math.abs(after.height - before.height)).toBeLessThan(0.5);
    } finally {
      await mounted.cleanup();
    }
  });

  it("can leave a dirty worktree for the primary checkout without rewriting either checkout", async () => {
    const projectCwd = "C:\\Users\\Ada\\Code\\Threadlines";
    const primaryWorktreePath = "c:/users/ada/code/threadlines/";
    const worktreePath = "C:\\Users\\Ada\\.threadlines\\worktrees\\feature-source-control";
    const listRefs: EnvironmentApi["vcs"]["listRefs"] = vi.fn(async () => ({
      isRepo: true,
      hasPrimaryRemote: true,
      nextCursor: null,
      totalCount: 2,
      refs: [
        {
          name: "feature/source-control",
          current: true,
          isDefault: false,
          worktreePath,
        },
        {
          name: "main",
          current: false,
          isDefault: true,
          worktreePath: primaryWorktreePath,
        },
      ],
    }));
    const switchRef: EnvironmentApi["vcs"]["switchRef"] = vi.fn(async (input) => ({
      refName: input.refName,
    }));
    const dispatchCommand = vi.fn(async () => ({ sequence: 1 }));
    const liveThreadId = ThreadId.make("source-control-live-thread");
    seedWorktreeThread(worktreePath);
    const mounted = await renderPanel({
      target: {
        ...TARGET,
        projectCwd,
        cwd: worktreePath,
        worktreePath,
      },
      status: makeStatus({
        refName: "feature/source-control",
        hasWorkingTreeChanges: true,
        workingTree: {
          files: [
            {
              path: "src/changed.ts",
              indexStatus: null,
              worktreeStatus: "modified",
              insertions: 1,
              deletions: 0,
            },
          ],
          insertions: 1,
          deletions: 0,
        },
      }),
      activeThreadRef: scopeThreadRef(ENVIRONMENT_ID, liveThreadId),
      environmentApi: makeEnvironmentApi({
        vcs: { listRefs, switchRef },
        orchestration: { dispatchCommand },
      }),
    });

    try {
      await expect
        .element(page.getByRole("button", { name: "Branch: feature/source-control" }))
        .toBeVisible();
      await page.getByRole("button", { name: "Branch: feature/source-control" }).click();
      await expect.element(page.getByText("Switch to")).toBeVisible();
      await page.getByText("Switch to").hover();
      const mainMenuItem = page.getByRole("menuitem", { name: /main/ });
      await expect.element(mainMenuItem).toBeVisible();
      await mainMenuItem.click();

      expect(switchRef).not.toHaveBeenCalled();
      expect(dispatchCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "thread.checkout.select",
          threadId: "source-control-live-thread",
          branch: "main",
          worktreePath: null,
        }),
      );
      const selected =
        useStore.getState().environmentStateById[ENVIRONMENT_ID]?.threadShellById[liveThreadId];
      expect(selected).toMatchObject({ branch: "main", worktreePath: null, effectiveCwd: null });
    } finally {
      await mounted.cleanup();
      resetSeededThreads();
    }
  });

  it("restores the checkout when the shared selection command is rejected", async () => {
    const worktreePath = "C:\\Users\\Ada\\.threadlines\\worktrees\\feature-source-control";
    const listRefs: EnvironmentApi["vcs"]["listRefs"] = vi.fn(async () => ({
      refs: [
        {
          name: "main",
          current: false,
          isDefault: true,
          isRemote: false,
          worktreePath: CWD,
        },
        {
          name: "feature/source-control",
          current: true,
          isDefault: false,
          isRemote: false,
          worktreePath,
        },
      ],
      isRepo: true,
      hasPrimaryRemote: true,
      nextCursor: null,
      totalCount: 2,
    }));
    const dispatchCommand = vi.fn(async () => {
      throw new Error("offline");
    });
    const liveThreadId = ThreadId.make("source-control-live-thread");
    seedWorktreeThread(worktreePath);
    const mounted = await renderPanel({
      target: { ...TARGET, cwd: worktreePath, worktreePath },
      status: makeStatus({ refName: "feature/source-control" }),
      activeThreadRef: scopeThreadRef(ENVIRONMENT_ID, liveThreadId),
      environmentApi: makeEnvironmentApi({
        vcs: { listRefs },
        orchestration: { dispatchCommand },
      }),
    });

    try {
      await page.getByRole("button", { name: "Branch: feature/source-control" }).click();
      await page.getByText("Switch to").hover();
      await page.getByRole("menuitem", { name: /main/ }).click();

      await vi.waitFor(() => {
        const restored =
          useStore.getState().environmentStateById[ENVIRONMENT_ID]?.threadShellById[liveThreadId];
        expect(restored).toMatchObject({ branch: null, worktreePath, effectiveCwd: null });
      });
      expect(gitActionMock.toastAdd).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Couldn't move the thread" }),
      );
    } finally {
      await mounted.cleanup();
      resetSeededThreads();
    }
  });

  it("cleans up only the worktrees ticked in the cleanup dialog", async () => {
    const safePath = "/repo/.worktrees/feature-safe";
    const riskyPath = "/repo/.worktrees/feature-risky";
    const livePath = "/repo/.worktrees/feature-live";
    const listWorktrees = vi.fn(async () => ({
      worktrees: [
        makeWorktreeStatus({ path: CWD, refName: "main", isRoot: true, unmergedCommitCount: null }),
        makeWorktreeStatus({ path: safePath, refName: "feature/safe" }),
        makeWorktreeStatus({
          path: riskyPath,
          refName: "feature/risky",
          dirty: true,
          unmergedCommitCount: 2,
        }),
        makeWorktreeStatus({ path: livePath, refName: "feature/live" }),
      ],
    }));
    const removeWorktree = vi.fn(async () => undefined);
    const onActiveBranchChange = vi.fn();
    seedWorktreeThread(livePath);
    const mounted = await renderPanel({
      activeThreadRef: scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("source-control-live-thread")),
      environmentApi: makeEnvironmentApi({
        vcs: { listWorktrees, removeWorktree } as unknown as Partial<EnvironmentApi["vcs"]>,
      }),
      onActiveBranchChange,
    });

    const openCleanupDialog = async () => {
      await page.getByRole("button", { name: "Branch: main" }).click();
      const cleanupItem = page.getByRole("menuitem", { name: /Clean up worktrees/ });
      await expect.element(cleanupItem).toBeVisible();
      // Root excluded, the live checkout is in use, so two are cleanable.
      await expect.element(cleanupItem).toMatchTextContent("2 unused");
      await cleanupItem.click();
    };

    try {
      await expect.element(page.getByRole("button", { name: "Branch: main" })).toBeVisible();
      await openCleanupDialog();

      // Inspecting a checkout before deciding moves the thread into it, which
      // is the same switch the composer's branch picker performs.
      await page.getByRole("button", { name: "Switch checkout to feature-risky" }).click();
      await vi.waitFor(() => {
        expect(onActiveBranchChange).toHaveBeenCalledWith("feature/risky", riskyPath);
      });

      // Each open reads a fresh list instead of reusing what the menu saw.
      const listCallsBeforeReopen = listWorktrees.mock.calls.length;
      await openCleanupDialog();
      await expect.element(page.getByText("Clean up worktrees")).toBeVisible();
      await expect
        .element(
          page.getByText("Threadlines has 2 worktrees no active thread is using.", {
            exact: false,
          }),
        )
        .toBeVisible();
      expect(listWorktrees.mock.calls.length).toBeGreaterThan(listCallsBeforeReopen);
      await expect
        .element(page.getByText("uncommitted changes, 2 commits not on main"))
        .toBeVisible();
      await expect.element(page.getByText("used by Live work")).toBeVisible();

      // Only the risk-free checkout starts ticked; Select all pulls in the
      // risky one too and Select none clears both.
      await expect.element(page.getByRole("button", { name: "Delete 1 worktree" })).toBeVisible();
      await page.getByRole("button", { name: "Select all 2" }).click();
      await expect.element(page.getByRole("button", { name: "Delete 2 worktrees" })).toBeVisible();
      await page.getByRole("button", { name: "Select none" }).click();
      await expect.element(page.getByRole("button", { name: "Delete 0 worktrees" })).toBeDisabled();
      await page.getByText("feature-safe", { exact: false }).click();

      const confirm = page.getByRole("button", { name: "Delete 1 worktree" });
      await expect.element(confirm).toBeVisible();
      await confirm.click();

      await vi.waitFor(() => {
        expect(removeWorktree).toHaveBeenCalledTimes(1);
      });
      expect(removeWorktree).toHaveBeenCalledWith({ cwd: CWD, path: safePath, force: true });
      await expect.element(page.getByRole("button", { name: "Close" })).toBeVisible();
    } finally {
      await mounted.cleanup();
      resetSeededThreads();
    }
  });

  it("pre-ticks squash-merged worktrees and retries only the deletions that failed", async () => {
    const shippedPath = "/repo/.worktrees/feature-shipped";
    const pinnedPath = "/repo/.worktrees/feature-pinned";
    const listWorktrees = vi.fn(async () => ({
      worktrees: [
        makeWorktreeStatus({ path: CWD, refName: "main", isRoot: true }),
        // Squash-merged: its commits are not on main, but its changes are.
        makeWorktreeStatus({
          path: shippedPath,
          refName: "feature/shipped",
          unmergedCommitCount: 3,
          mergedByContent: true,
        }),
        makeWorktreeStatus({
          path: pinnedPath,
          refName: "feature/pinned",
          lockReason: "claude agent (pid 42)",
        }),
      ],
    }));
    let shippedAttempts = 0;
    const removeWorktree = vi.fn(async (input: { readonly path: string }) => {
      if (input.path === shippedPath && shippedAttempts++ === 0) {
        throw new GitCommandError({
          operation: "GitVcsDriver.removeWorktree",
          command: `git worktree remove --force ${shippedPath}`,
          cwd: CWD,
          detail: `error: failed to delete '${shippedPath}': Permission denied`,
        });
      }
    });
    const mounted = await renderPanel({
      environmentApi: makeEnvironmentApi({
        vcs: { listWorktrees, removeWorktree } as unknown as Partial<EnvironmentApi["vcs"]>,
      }),
    });

    try {
      await page.getByRole("button", { name: "Branch: main" }).click();
      await page.getByRole("menuitem", { name: /Clean up worktrees/ }).click();

      await expect.element(page.getByText("locked: claude agent (pid 42)")).toBeVisible();
      // Only the shipped one starts ticked; the locked one waits for the user.
      await expect.element(page.getByRole("button", { name: "Delete 1 worktree" })).toBeVisible();
      await page.getByText("feature-pinned", { exact: false }).click();
      await page.getByRole("button", { name: "Delete 2 worktrees" }).click();

      await expect
        .element(
          page.getByText(
            "Some files are still open. Close anything using this folder, then try again.",
          ),
        )
        .toBeVisible();
      expect(removeWorktree).toHaveBeenCalledWith({
        cwd: CWD,
        path: pinnedPath,
        force: true,
        unlock: true,
      });

      await page.getByRole("button", { name: "Try again" }).click();
      await vi.waitFor(() => {
        expect(removeWorktree).toHaveBeenCalledTimes(3);
      });
      expect(removeWorktree).toHaveBeenLastCalledWith({ cwd: CWD, path: shippedPath, force: true });
      await expect.element(page.getByRole("button", { name: "Try again" })).not.toBeInTheDocument();
      await expect.element(page.getByRole("button", { name: "Close" })).toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps recovery snapshots reachable after removing the last worktree and supports restore and discard", async () => {
    writePrimaryEnvironmentDescriptor({
      environmentId: ENVIRONMENT_ID,
      label: "Primary",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.0",
      capabilities: {
        repositoryIdentity: true,
        worktreePickup: true,
        worktreeRecoverySnapshots: true,
      },
    });
    const snapRef = "refs/threadlines/worktree-snapshots/feat-wip/20261206120000-abc123";
    const discardSnapRef = "refs/threadlines/worktree-snapshots/feat-old/20261206110000-def456";
    let snapshots = [
      {
        id: "abc123",
        refName: snapRef,
        commitSha: "1111111111111111111111111111111111111111",
        worktreePath: "/Users/will/.threadlines/worktrees/repo/feat-wip",
        branch: "feat/wip",
        headSha: "2222222222222222222222222222222222222222",
        hasWorkingTreeChanges: true,
        hasStagedChanges: false,
        changedFileCount: 3,
        capturedAt: "2026-12-06T12:00:00.000Z",
        copyWorktreeInclude: true,
      },
      {
        id: "def456",
        refName: discardSnapRef,
        commitSha: "3333333333333333333333333333333333333333",
        worktreePath: "/Users/will/.threadlines/worktrees/repo/feat-old",
        branch: "feat/old",
        headSha: "4444444444444444444444444444444444444444",
        hasWorkingTreeChanges: true,
        hasStagedChanges: false,
        changedFileCount: 1,
        capturedAt: "2026-12-06T11:00:00.000Z",
        copyWorktreeInclude: false,
      },
    ];
    const listWorktrees = vi.fn(async () => ({
      worktrees: [makeWorktreeStatus({ path: CWD, refName: "main", isRoot: true })],
    }));
    const listWorktreeSnapshots = vi.fn(async () => ({ snapshots: [...snapshots] }));
    const restoreWorktreeSnapshot = vi.fn(async (input: { cwd: string; refName: string }) => {
      snapshots = snapshots.filter((entry) => entry.refName !== input.refName);
      return {
        worktree: {
          path: "/Users/will/.threadlines/worktrees/repo/feat-wip",
          refName: "feat/wip",
        },
        restoredChanges: true,
        snapshotDeleted: true,
      };
    });
    const deleteWorktreeSnapshot = vi.fn(async (input: { cwd: string; refName: string }) => {
      snapshots = snapshots.filter((entry) => entry.refName !== input.refName);
    });
    const mounted = await renderPanel({
      environmentApi: makeEnvironmentApi({
        vcs: {
          listWorktrees,
          listWorktreeSnapshots,
          restoreWorktreeSnapshot,
          deleteWorktreeSnapshot,
        } as unknown as Partial<EnvironmentApi["vcs"]>,
      }),
    });

    try {
      await page.getByRole("button", { name: "Branch: main" }).click();
      const cleanupItem = page.getByRole("menuitem", { name: /Clean up worktrees/ });
      await expect.element(cleanupItem).toBeVisible();
      await expect.element(cleanupItem).not.toBeDisabled();
      await expect.element(cleanupItem).toMatchTextContent("2 saved");
      await cleanupItem.click();

      await expect.element(page.getByText("Saved recovery snapshots")).toBeVisible();
      await expect.element(page.getByText("feat/wip")).toBeVisible();
      await expect.element(page.getByText("feat/old")).toBeVisible();

      // Discarding a snapshot requires a second confirmation click.
      await page.getByRole("button", { name: "Discard snapshot for feat-old" }).click();
      expect(deleteWorktreeSnapshot).not.toHaveBeenCalled();
      const confirmDiscard = page.getByRole("button", {
        name: "Confirm discard snapshot for feat-old",
      });
      await expect.element(confirmDiscard).toBeVisible();
      await confirmDiscard.click();
      await vi.waitFor(() => {
        expect(deleteWorktreeSnapshot).toHaveBeenCalledWith({
          cwd: CWD,
          refName: discardSnapRef,
        });
      });

      await page.getByRole("button", { name: "Restore" }).click();
      await vi.waitFor(() => {
        expect(restoreWorktreeSnapshot).toHaveBeenCalledWith({
          cwd: CWD,
          refName: snapRef,
        });
      });
    } finally {
      await mounted.cleanup();
      resetPrimaryEnvironmentDescriptorForTests();
    }
  });

  it("clears prior cleanup selection when restoring a deleted dirty worktree in place without re-checking excluded rows", async () => {
    writePrimaryEnvironmentDescriptor({
      environmentId: ENVIRONMENT_ID,
      label: "Primary",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.0",
      capabilities: {
        repositoryIdentity: true,
        worktreePickup: true,
        worktreeRecoverySnapshots: true,
      },
    });
    const cleanWorktreePath = "/Users/will/.threadlines/worktrees/repo/feat-clean";
    const dirtyWorktreePath = "/Users/will/.threadlines/worktrees/repo/smoke-handoff";
    const snapRef = "refs/threadlines/worktree-snapshots/smoke-handoff/20261206190000-abc123";
    let worktrees = [
      makeWorktreeStatus({ path: CWD, refName: "main", isRoot: true }),
      makeWorktreeStatus({
        path: cleanWorktreePath,
        refName: "feat/clean",
        dirty: false,
        unmergedCommitCount: 0,
        managed: true,
      }),
      makeWorktreeStatus({
        path: dirtyWorktreePath,
        refName: "smoke/handoff",
        dirty: true,
        managed: true,
      }),
    ];
    let snapshots: Array<{
      id: string;
      refName: string;
      commitSha: string;
      worktreePath: string;
      branch: string | null;
      headSha: string;
      hasWorkingTreeChanges: boolean;
      hasStagedChanges: boolean;
      changedFileCount: number;
      capturedAt: string;
      copyWorktreeInclude: boolean;
    }> = [];
    const listWorktrees = vi.fn(async () => ({ worktrees: [...worktrees] }));
    const listWorktreeSnapshots = vi.fn(async () => ({ snapshots: [...snapshots] }));
    const removeWorktree = vi.fn(async (input: { cwd: string; path: string }) => {
      worktrees = worktrees.filter((entry) => entry.path !== input.path);
      snapshots = [
        {
          id: "abc123",
          refName: snapRef,
          commitSha: "1111111111111111111111111111111111111111",
          worktreePath: dirtyWorktreePath,
          branch: "smoke/handoff",
          headSha: "2222222222222222222222222222222222222222",
          hasWorkingTreeChanges: true,
          hasStagedChanges: false,
          changedFileCount: 2,
          capturedAt: "2026-12-06T19:00:00.000Z",
          copyWorktreeInclude: true,
        },
      ];
    });
    let resolveRestore:
      | ((value: {
          worktree: { path: string; refName: string };
          restoredChanges: boolean;
          snapshotDeleted: boolean;
        }) => void)
      | null = null;
    const restoreWorktreeSnapshot = vi.fn(
      (input: { cwd: string; refName: string }) =>
        new Promise<{
          worktree: { path: string; refName: string };
          restoredChanges: boolean;
          snapshotDeleted: boolean;
        }>((resolve) => {
          resolveRestore = (value) => {
            snapshots = snapshots.filter((entry) => entry.refName !== input.refName);
            worktrees = [
              ...worktrees,
              makeWorktreeStatus({
                path: dirtyWorktreePath,
                refName: "smoke/handoff",
                dirty: true,
                managed: true,
              }),
            ];
            resolve(value);
          };
        }),
    );
    const mounted = await renderPanel({
      environmentApi: makeEnvironmentApi({
        vcs: {
          listWorktrees,
          listWorktreeSnapshots,
          removeWorktree,
          restoreWorktreeSnapshot,
        } as unknown as Partial<EnvironmentApi["vcs"]>,
      }),
    });

    try {
      await page.getByRole("button", { name: "Branch: main" }).click();
      await page.getByRole("menuitem", { name: /Clean up worktrees/ }).click();

      const cleanCheckbox = page.getByRole("checkbox", { name: /feat-clean/ });
      const dirtyCheckbox = page.getByRole("checkbox", { name: /smoke-handoff/ });
      await expect.element(cleanCheckbox).toBeChecked();
      await expect.element(dirtyCheckbox).not.toBeChecked();

      // Explicitly exclude the clean worktree, then delete only the dirty one.
      await cleanCheckbox.click();
      await dirtyCheckbox.click();
      await expect.element(cleanCheckbox).not.toBeChecked();
      await expect.element(dirtyCheckbox).toBeChecked();
      await page.getByRole("button", { name: "Delete 1 worktree" }).click();

      await expect.element(page.getByText("Deleted 1 worktree.")).toBeVisible();
      await expect.element(page.getByText("Saved recovery snapshots")).toBeVisible();

      await page.getByRole("button", { name: "Restore" }).click();
      await vi.waitFor(() => {
        expect(resolveRestore).not.toBeNull();
      });
      await expect.element(page.getByRole("button", { name: "Close" })).toBeDisabled();

      // Pressing Escape while restore is in flight must not unmount the dialog.
      await userEvent.keyboard("{Escape}");
      await expect.element(page.getByRole("heading", { name: "Clean up worktrees" })).toBeVisible();

      resolveRestore!({
        worktree: {
          path: dirtyWorktreePath,
          refName: "smoke/handoff",
        },
        restoredChanges: true,
        snapshotDeleted: true,
      });

      await expect.element(page.getByRole("checkbox", { name: /smoke-handoff/ })).not.toBeChecked();
      await expect.element(page.getByRole("checkbox", { name: /feat-clean/ })).not.toBeChecked();
      await expect.element(page.getByRole("button", { name: "Delete 0 worktrees" })).toBeDisabled();
    } finally {
      await mounted.cleanup();
      resetPrimaryEnvironmentDescriptorForTests();
    }
  });

  it("blocks cleanup in unapproved parent repos and marks draft-held worktrees as in use", async () => {
    const draftPath = "/Users/will/.threadlines/worktrees/repo/feat-draft";
    const safePath = "/Users/will/.threadlines/worktrees/repo/feat-safe";
    const listWorktrees = vi.fn(async () => ({
      worktrees: [
        makeWorktreeStatus({ path: CWD, refName: "main", isRoot: true }),
        makeWorktreeStatus({ path: draftPath, refName: "feat/draft", managed: true }),
        makeWorktreeStatus({ path: safePath, refName: "feat/safe", managed: true }),
      ],
    }));

    // 1. Parent-repository confirmation required: cleanup menu item stays disabled
    // and neither cleanup nor worktreePickup queries listWorktrees.
    writePrimaryEnvironmentDescriptor({
      environmentId: ENVIRONMENT_ID,
      label: "Primary",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.0",
      capabilities: {
        repositoryIdentity: true,
        worktreePickup: true,
        worktreeRecoverySnapshots: true,
      },
    });
    const unapprovedMounted = await renderPanel({
      status: makeStatus({
        isRepo: true,
        refName: "main",
        repositoryRoot: "/repo",
        repositoryRootRelation: "ancestor",
      }),
      environmentApi: makeEnvironmentApi({
        vcs: { listWorktrees } as unknown as Partial<EnvironmentApi["vcs"]>,
      }),
    });
    try {
      await page.getByRole("button", { name: "Branch: main" }).click();
      const cleanupItem = page.getByRole("menuitem", { name: /Clean up worktrees/ });
      await expect.element(cleanupItem).toBeVisible();
      await expect.element(cleanupItem).toBeDisabled();
      expect(listWorktrees).not.toHaveBeenCalled();
    } finally {
      await unapprovedMounted.cleanup();
      resetPrimaryEnvironmentDescriptorForTests();
    }

    // 2. Draft thread holding an existing worktree marks that row in use, and
    // initial dialog focus lands on Cancel rather than Delete.
    useComposerDraftStore.setState({
      draftThreadsByThreadKey: {
        "draft-test-1": {
          threadId: ThreadId.make("draft-thread-1"),
          environmentId: ENVIRONMENT_ID,
          projectId: ProjectId.make("project-1"),
          logicalProjectKey: "project-1",
          createdAt: "2026-12-06T12:00:00.000Z",
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "feat/draft",
          worktreePath: draftPath,
          existingWorktree: true,
          envMode: "worktree",
        },
      },
    });
    const mounted = await renderPanel({
      environmentApi: makeEnvironmentApi({
        vcs: { listWorktrees } as unknown as Partial<EnvironmentApi["vcs"]>,
      }),
    });
    try {
      await page.getByRole("button", { name: "Branch: main" }).click();
      const cleanupItem = page.getByRole("menuitem", { name: /Clean up worktrees/ });
      await expect.element(cleanupItem).toMatchTextContent("1 unused");
      await cleanupItem.click();

      await expect.element(page.getByText("used by Draft (feat/draft)")).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Delete 1 worktree" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Cancel" })).toHaveFocus();
    } finally {
      useComposerDraftStore.setState({ draftThreadsByThreadKey: {} });
      await mounted.cleanup();
    }
  });

  it("shows Close for snapshot-only state, Discarding while discarding, and keeps restored clean snapshots unchecked", async () => {
    writePrimaryEnvironmentDescriptor({
      environmentId: ENVIRONMENT_ID,
      label: "Primary",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.0",
      capabilities: {
        repositoryIdentity: true,
        worktreePickup: true,
        worktreeRecoverySnapshots: true,
      },
    });
    const snapKeepRef = "refs/threadlines/worktree-snapshots/detached/20261206120000-keep1";
    const snapDiscardRef = "refs/threadlines/worktree-snapshots/feat-drop/20261206110000-drop1";
    const restoredPath = "/Users/will/.threadlines/worktrees/repo/restored-abc1234";
    let worktrees: VcsWorktreeStatus[] = [
      makeWorktreeStatus({ path: CWD, refName: "main", isRoot: true }),
    ];
    let snapshots = [
      {
        id: "keep1",
        refName: snapKeepRef,
        commitSha: "1111111111111111111111111111111111111111",
        worktreePath: restoredPath,
        branch: null,
        headSha: "2222222222222222222222222222222222222222",
        hasWorkingTreeChanges: false,
        hasStagedChanges: false,
        changedFileCount: 0,
        capturedAt: "2026-12-06T12:00:00.000Z",
        copyWorktreeInclude: false,
      },
      {
        id: "drop1",
        refName: snapDiscardRef,
        commitSha: "3333333333333333333333333333333333333333",
        worktreePath: "/Users/will/.threadlines/worktrees/repo/feat-drop",
        branch: "feat/drop",
        headSha: "4444444444444444444444444444444444444444",
        hasWorkingTreeChanges: true,
        hasStagedChanges: false,
        changedFileCount: 1,
        capturedAt: "2026-12-06T11:00:00.000Z",
        copyWorktreeInclude: false,
      },
    ];
    let resolveDiscard: (() => void) | null = null;
    const deleteWorktreeSnapshot = vi.fn(
      (input: { cwd: string; refName: string }) =>
        new Promise<void>((resolve) => {
          resolveDiscard = () => {
            snapshots = snapshots.filter((entry) => entry.refName !== input.refName);
            resolve();
          };
        }),
    );
    const restoreWorktreeSnapshot = vi.fn(async (input: { cwd: string; refName: string }) => {
      snapshots = snapshots.filter((entry) => entry.refName !== input.refName);
      worktrees = [
        ...worktrees,
        makeWorktreeStatus({
          path: restoredPath,
          refName: "threadlines/restored-abc1234",
          dirty: false,
          unmergedCommitCount: 0,
          managed: true,
          baseBranchName: "main",
        }),
      ];
      return {
        worktree: { path: restoredPath, refName: "threadlines/restored-abc1234" },
        restoredChanges: false,
        snapshotDeleted: true,
      };
    });

    const mounted = await renderPanel({
      environmentApi: makeEnvironmentApi({
        vcs: {
          listWorktrees: vi.fn(async () => ({ worktrees: [...worktrees] })),
          listWorktreeSnapshots: vi.fn(async () => ({ snapshots: [...snapshots] })),
          deleteWorktreeSnapshot,
          restoreWorktreeSnapshot,
        } as unknown as Partial<EnvironmentApi["vcs"]>,
      }),
    });

    try {
      await page.getByRole("button", { name: "Branch: main" }).click();
      await page.getByRole("menuitem", { name: /Clean up worktrees/ }).click();

      await expect
        .element(
          page.getByText(
            "Threadlines has no other worktrees. 2 recovery snapshots can still be restored.",
          ),
        )
        .toBeVisible();
      await expect.element(page.getByRole("button", { name: "Close" })).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: /Delete 0 worktrees/ }))
        .not.toBeInTheDocument();

      // Confirming Discard shows "Discarding..." instead of flipping back to Restore.
      await page.getByRole("button", { name: "Discard snapshot for feat-drop" }).click();
      await page.getByRole("button", { name: "Confirm discard snapshot for feat-drop" }).click();
      await vi.waitFor(() => {
        expect(resolveDiscard).not.toBeNull();
      });
      await expect.element(page.getByText("Discarding...")).toBeVisible();
      await expect.element(page.getByText("Restoring...")).not.toBeInTheDocument();
      resolveDiscard!();
      await expect.element(page.getByText("feat/drop")).not.toBeInTheDocument();

      // Restoring a clean detached snapshot when no checkboxes were touched
      // must NOT pre-check the restored worktree.
      await page.getByRole("button", { name: "Restore", exact: true }).click();
      const restoredCheckbox = page.getByRole("checkbox", { name: /restored-abc1234/ });
      await expect.element(restoredCheckbox).toBeVisible();
      await expect.element(restoredCheckbox).not.toBeChecked();
      await expect.element(page.getByRole("button", { name: "Delete 0 worktrees" })).toBeDisabled();
    } finally {
      await mounted.cleanup();
      resetPrimaryEnvironmentDescriptorForTests();
    }
  });

  it("supports opt-in shipped branch deletion, stopping a batch, continuing, and deleting without snapshot or cleanup script", async () => {
    writePrimaryEnvironmentDescriptor({
      environmentId: ENVIRONMENT_ID,
      label: "Primary",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.0",
      capabilities: {
        repositoryIdentity: true,
        worktreePickup: true,
        worktreeRecoverySnapshots: true,
        worktreeRemoveDeleteBranch: true,
      },
    });
    const shippedOne = "/Users/will/.threadlines/worktrees/repo/feat-one";
    const shippedTwo = "/Users/will/.threadlines/worktrees/repo/feat-two";
    const conflictPath = "/Users/will/.threadlines/worktrees/repo/feat-conflict";
    let worktrees: VcsWorktreeStatus[] = [
      makeWorktreeStatus({ path: CWD, refName: "main", isRoot: true }),
      makeWorktreeStatus({
        path: shippedOne,
        refName: "feat/one",
        managed: true,
        baseBranchName: "main",
      }),
      makeWorktreeStatus({
        path: shippedTwo,
        refName: "feat/two",
        managed: true,
        baseBranchName: "main",
      }),
      makeWorktreeStatus({
        path: conflictPath,
        refName: "feat/conflict",
        dirty: true,
        changedFileCount: 2,
        unmergedCommitCount: 1,
        managed: true,
        baseBranchName: "main",
      }),
    ];
    let resolveFirstDelete: (() => void) | null = null;
    const removeWorktree = vi.fn(
      async (input: {
        cwd: string;
        path: string;
        force?: boolean;
        saveSnapshot?: boolean;
        skipCleanupScript?: boolean;
        deleteBranchName?: string;
      }) => {
        if (input.path === shippedOne) {
          await new Promise<void>((resolve) => {
            resolveFirstDelete = () => {
              worktrees = worktrees.filter((entry) => entry.path !== shippedOne);
              resolve();
            };
          });
          return;
        }
        if (input.path === conflictPath && input.saveSnapshot !== false) {
          throw new GitCommandError({
            operation: "GitVcsDriver.removeWorktree.snapshot.indexTree",
            command: "git write-tree",
            cwd: conflictPath,
            detail: "error: Your index file is unmerged.",
          });
        }
        if (input.path === conflictPath && input.skipCleanupScript !== true) {
          throw new GitCommandError({
            operation: "WorktreeCleanupScripts.remove",
            command: "docker compose down",
            cwd: conflictPath,
            detail:
              'The cleanup script "Stop database" failed with exit code 1, so the worktree wasn\'t deleted.',
            cleanupScriptFailed: {
              scriptName: "Stop database",
              exitCode: 1,
              timedOut: false,
              outputTail: "Cannot connect to the Docker daemon.",
            },
          });
        }
        worktrees = worktrees.filter((entry) => entry.path !== input.path);
      },
    );

    const mounted = await renderPanel({
      environmentApi: makeEnvironmentApi({
        vcs: {
          listWorktrees: vi.fn(async () => ({ worktrees: [...worktrees] })),
          listWorktreeSnapshots: vi.fn(async () => ({ snapshots: [] })),
          removeWorktree,
        } as unknown as Partial<EnvironmentApi["vcs"]>,
      }),
    });

    try {
      await page.getByRole("button", { name: "Branch: main" }).click();
      await page.getByRole("menuitem", { name: /Clean up worktrees/ }).click();

      // Opt into deleting shipped local branches, then start deleting the 2 pre-checked rows.
      await page.getByText("Also delete shipped local branches (2)").click();
      await page.getByRole("button", { name: "Delete 2 worktrees" }).click();

      await vi.waitFor(() => {
        expect(resolveFirstDelete).not.toBeNull();
      });
      await expect.element(page.getByText("Deleting 1 of 2 worktrees...")).toBeVisible();

      // Stop before the second worktree starts.
      await page.getByRole("button", { name: "Stop" }).click();
      resolveFirstDelete!();

      await expect.element(page.getByText("Deleted 1 worktree.")).toBeVisible();
      expect(removeWorktree).toHaveBeenCalledTimes(1);
      expect(removeWorktree).toHaveBeenCalledWith({
        cwd: CWD,
        path: shippedOne,
        force: true,
        deleteBranchName: "feat/one",
      });

      // Continue cleaning remaining rows without reopening the dialog.
      await page.getByRole("button", { name: "Clean remaining" }).click();
      await expect.element(page.getByRole("checkbox", { name: /feat-two/ })).toBeVisible();
      await page.getByRole("checkbox", { name: /feat-two/ }).click();
      await page.getByRole("checkbox", { name: /feat-conflict/ }).click();
      await page.getByRole("button", { name: "Delete 1 worktree" }).click();

      // Snapshot-blocked failure offers explicit "Delete without snapshot" inline confirm.
      await expect
        .element(page.getByRole("button", { name: "Delete without snapshot" }))
        .toBeVisible();
      await page.getByRole("button", { name: "Delete without snapshot" }).click();
      await page
        .getByRole("button", { name: "Confirm delete feat-conflict without snapshot" })
        .click();

      await vi.waitFor(() => {
        expect(removeWorktree).toHaveBeenLastCalledWith({
          cwd: CWD,
          path: conflictPath,
          force: true,
          saveSnapshot: false,
        });
      });

      // The cleanup script fails next. Leaving it out keeps the first choice.
      await expect
        .element(page.getByText(/The cleanup script "Stop database" failed with exit code 1/))
        .toBeVisible();
      await expect.element(page.getByText("Cannot connect to the Docker daemon.")).toBeVisible();
      await page
        .getByRole("button", { name: "Delete feat-conflict without running its cleanup script" })
        .click();
      await vi.waitFor(() => {
        expect(removeWorktree).toHaveBeenLastCalledWith({
          cwd: CWD,
          path: conflictPath,
          force: true,
          saveSnapshot: false,
          skipCleanupScript: true,
        });
      });
    } finally {
      await mounted.cleanup();
      resetPrimaryEnvironmentDescriptorForTests();
    }
  });

  it("offers Move to new worktree on local and Apply changes to local in a worktree", async () => {
    writePrimaryEnvironmentDescriptor({
      environmentId: ENVIRONMENT_ID,
      label: "Primary",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.0",
      capabilities: {
        repositoryIdentity: true,
        worktreeHandoff: true,
      },
    });
    const handoffCheckout = vi.fn(async () => ({
      targetPath: "/Users/will/.threadlines/worktrees/repo/feat-handoff",
      targetBranch: "feat/handoff",
      transferredFileCount: 2,
      snapshotRef: "refs/threadlines/worktree-snapshots/main/20261206120000-xyz",
    }));
    const onActiveBranchChange = vi.fn();
    const mountedLocal = await renderPanel({
      status: makeStatus({
        refName: "main",
        hasWorkingTreeChanges: true,
        workingTree: {
          files: [
            { path: "a.ts", insertions: 2, deletions: 0 },
            { path: "b.ts", insertions: 1, deletions: 1 },
          ],
          insertions: 3,
          deletions: 1,
        },
      }),
      onActiveBranchChange,
      environmentApi: makeEnvironmentApi({
        vcs: { handoffCheckout } as unknown as Partial<EnvironmentApi["vcs"]>,
      }),
    });

    try {
      await page.getByRole("button", { name: "Branch: main" }).click();
      await page.getByRole("menuitem", { name: "Move to new worktree..." }).click();
      await expect
        .element(page.getByRole("heading", { name: "Move to new worktree" }))
        .toBeVisible();
      await userEvent.fill(page.getByLabelText("Branch name (optional)"), "feat/handoff");
      await page.getByRole("button", { name: "Move to worktree" }).click();

      await vi.waitFor(() => {
        expect(handoffCheckout).toHaveBeenCalledWith({
          cwd: CWD,
          projectCwd: CWD,
          direction: "local-to-worktree",
          mode: "move",
          branchName: "feat/handoff",
        });
      });
      expect(onActiveBranchChange).toHaveBeenCalledWith(
        "feat/handoff",
        "/Users/will/.threadlines/worktrees/repo/feat-handoff",
      );
    } finally {
      await mountedLocal.cleanup();
    }

    const worktreePath = "/Users/will/.threadlines/worktrees/repo/feat-handoff";
    const handoffToLocal = vi.fn(async () => ({
      targetPath: CWD,
      targetBranch: "main",
      transferredFileCount: 1,
      snapshotRef: null,
    }));
    const mountedWorktree = await renderPanel({
      target: { ...TARGET, cwd: worktreePath, worktreePath },
      status: makeStatus({
        refName: "feat/handoff",
        hasWorkingTreeChanges: true,
        workingTree: {
          files: [{ path: "a.ts", insertions: 2, deletions: 0 }],
          insertions: 2,
          deletions: 0,
        },
      }),
      environmentApi: makeEnvironmentApi({
        vcs: { handoffCheckout: handoffToLocal } as unknown as Partial<EnvironmentApi["vcs"]>,
      }),
    });

    try {
      await page.getByRole("button", { name: "Branch: feat/handoff" }).click();
      await page.getByRole("menuitem", { name: "Apply changes to local..." }).click();
      await expect
        .element(page.getByRole("heading", { name: "Apply changes to local" }))
        .toBeVisible();
      await page.getByRole("button", { name: "Copy to local" }).click();

      await vi.waitFor(() => {
        expect(handoffToLocal).toHaveBeenCalledWith({
          cwd: worktreePath,
          projectCwd: CWD,
          direction: "worktree-to-local",
          mode: "copy",
        });
      });
    } finally {
      await mountedWorktree.cleanup();
      resetPrimaryEnvironmentDescriptorForTests();
    }
  });

  it("offers Restore worktree & changes when a thread's missing folder has a saved snapshot", async () => {
    writePrimaryEnvironmentDescriptor({
      environmentId: ENVIRONMENT_ID,
      label: "Primary",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.0",
      capabilities: {
        repositoryIdentity: true,
        worktreeRecoverySnapshots: true,
      },
    });
    const missingPath = "/Users/will/.threadlines/worktrees/repo/feat-lost";
    const snapRef = "refs/threadlines/worktree-snapshots/feat-lost/20261206120000-def456";
    const listWorktreeSnapshots = vi.fn(async () => ({
      snapshots: [
        {
          id: "def456",
          refName: snapRef,
          commitSha: "3333333333333333333333333333333333333333",
          worktreePath: missingPath,
          branch: "feat/lost",
          headSha: "4444444444444444444444444444444444444444",
          hasWorkingTreeChanges: true,
          hasStagedChanges: false,
          changedFileCount: 2,
          capturedAt: "2026-12-06T12:00:00.000Z",
          copyWorktreeInclude: true,
        },
      ],
    }));
    const restoreWorktreeSnapshot = vi.fn(async () => ({
      worktree: { path: missingPath, refName: "feat/lost" },
      restoredChanges: true,
      snapshotDeleted: true,
    }));
    const mounted = await renderPanel({
      target: { ...TARGET, cwd: missingPath, worktreePath: missingPath },
      status: {
        ...makeStatus({ isRepo: false, refName: null }),
        pathMissing: true,
      },
      environmentApi: makeEnvironmentApi({
        vcs: {
          listWorktreeSnapshots,
          restoreWorktreeSnapshot,
        } as unknown as Partial<EnvironmentApi["vcs"]>,
      }),
    });

    try {
      const restoreButton = page.getByRole("button", { name: "Restore worktree & changes" });
      await expect.element(restoreButton).toBeVisible();
      await restoreButton.click();
      await vi.waitFor(() => {
        expect(restoreWorktreeSnapshot).toHaveBeenCalledWith({
          cwd: CWD,
          refName: snapRef,
          path: missingPath,
        });
      });
    } finally {
      await mounted.cleanup();
      resetPrimaryEnvironmentDescriptorForTests();
    }
  });
});

describe("SourceControlPanel commit graph", () => {
  let writeText: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    gitStatusMock.refreshGitStatus.mockReset();
    gitStatusMock.refreshGitStatus.mockResolvedValue(null);
    gitActionMock.toastAdd.mockClear();
    writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    Reflect.deleteProperty(window, "nativeApi");
    await __resetLocalApiForTests();
  });

  afterEach(async () => {
    __resetEnvironmentApiOverridesForTests();
    Reflect.deleteProperty(window, "nativeApi");
    await __resetLocalApiForTests();
  });

  it("shows a loading state while the commit graph is loading", async () => {
    const graphDeferred = createDeferredPromise<VcsCommitGraphResult>();
    const commitGraph = vi.fn(() => graphDeferred.promise);
    const mounted = await renderPanel({
      environmentApi: makeEnvironmentApi({ vcs: { commitGraph } }),
    });

    try {
      await expect
        .element(page.getByRole("status", { name: "Loading commit graph" }))
        .toBeVisible();
      expect(document.body.textContent).not.toContain("No commits yet");

      graphDeferred.resolve(GRAPH);

      await expect.element(page.getByText("Polish source control graph")).toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  it("waits for a forced status refresh before reloading the commit graph", async () => {
    const refreshDeferred = createDeferredPromise<null>();
    gitStatusMock.refreshGitStatus.mockReturnValueOnce(refreshDeferred.promise);
    let commitGraphCalls = 0;
    const commitGraph: EnvironmentApi["vcs"]["commitGraph"] = vi.fn(async () => {
      commitGraphCalls += 1;
      return commitGraphCalls === 1
        ? GRAPH
        : {
            truncated: false,
            commits: [
              {
                ...GRAPH.commits[0]!,
                sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                shortSha: "bbbbbbb",
                subject: "Remote main refreshed",
              },
              ...GRAPH.commits,
            ],
          };
    });
    const mounted = await renderPanel({
      environmentApi: makeEnvironmentApi({ vcs: { commitGraph } }),
    });

    try {
      await expect.element(page.getByText("Polish source control graph")).toBeVisible();
      await page.getByRole("button", { name: "Refresh source control" }).click();

      expect(gitStatusMock.refreshGitStatus).toHaveBeenCalledWith(
        { environmentId: ENVIRONMENT_ID, cwd: CWD },
        undefined,
        { force: true },
      );
      expect(commitGraph).toHaveBeenCalledTimes(1);
      await expect
        .element(page.getByRole("button", { name: "Refreshing source control" }))
        .toBeVisible();

      refreshDeferred.resolve(null);

      await expect.element(page.getByText("Remote main refreshed")).toBeVisible();
      expect(commitGraph).toHaveBeenCalledTimes(2);
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps the current graph and surfaces a failed manual refresh", async () => {
    gitStatusMock.refreshGitStatus.mockRejectedValueOnce(new Error("remote fetch timed out"));
    const commitGraph = vi.fn(async () => GRAPH);
    const mounted = await renderPanel({
      environmentApi: makeEnvironmentApi({ vcs: { commitGraph } }),
    });

    try {
      await expect.element(page.getByText("Polish source control graph")).toBeVisible();
      await page.getByRole("button", { name: "Refresh source control" }).click();

      await vi.waitFor(() => {
        expect(gitActionMock.toastAdd).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "error",
            title: "Couldn't refresh the changes",
            description: "remote fetch timed out",
          }),
        );
      });
      expect(commitGraph).toHaveBeenCalledTimes(1);
      await expect.element(page.getByText("Polish source control graph")).toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows a retry state when the commit graph fails before data loads", async () => {
    let commitGraphCalls = 0;
    const commitGraph: EnvironmentApi["vcs"]["commitGraph"] = vi.fn(async () => {
      commitGraphCalls += 1;
      if (commitGraphCalls === 1) {
        throw new Error("graph unavailable");
      }
      return GRAPH;
    });
    const mounted = await renderPanel({
      environmentApi: makeEnvironmentApi({ vcs: { commitGraph } }),
    });

    try {
      await expect.element(page.getByText("Graph failed to load")).toBeVisible();

      await page.getByRole("button", { name: "Retry" }).click();

      await expect.element(page.getByText("Polish source control graph")).toBeVisible();
      expect(commitGraph).toHaveBeenCalledTimes(2);
    } finally {
      await mounted.cleanup();
    }
  });

  it("explains local Git metadata corruption when the commit graph fails", async () => {
    const commitGraph: EnvironmentApi["vcs"]["commitGraph"] = vi.fn(async () => {
      throw new Error(
        "Git command failed in GitVcsDriver.commitGraph: git log --all --topo-order (C:\\repo) - fatal: bad object refs/remotes/origin/HEAD",
      );
    });
    const mounted = await renderPanel({
      environmentApi: makeEnvironmentApi({ vcs: { commitGraph } }),
    });

    try {
      await expect.element(page.getByText("Local Git metadata needs repair")).toBeVisible();
      await expect
        .element(
          page.getByText(
            "Git reported corrupt or missing objects. Repair the repository, then retry.",
          ),
        )
        .toBeVisible();
      await expect.element(page.getByText("git fetch --refetch --prune origin")).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Retry" })).toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows compact commit graph counts", async () => {
    const mounted = await renderPanel({
      environmentApi: makeEnvironmentApi({
        vcs: {
          commitGraph: vi.fn(async () => ({ ...GRAPH, truncated: true })),
        },
      }),
    });

    try {
      await expect.element(page.getByText("Polish source control graph")).toBeVisible();
      await expect.element(page.getByText(`${GRAPH.commits.length} shown`)).toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  it("loads older commits from the truncated graph footer", async () => {
    const makeCommit = (index: number): VcsCommitGraphResult["commits"][number] => {
      const sha = (index + 1).toString(16).padStart(40, "0");
      const parentSha = index >= 47 ? null : (index + 2).toString(16).padStart(40, "0");
      return {
        sha,
        shortSha: sha.slice(0, 7),
        parents: parentSha ? [parentSha] : [],
        refs: index === 0 ? ["main", "origin/main"] : [],
        subject: index === 0 ? "Polish source control graph" : `Graph commit ${index + 1}`,
        authorName: index < 24 ? "Ada Lovelace" : "Margaret Hamilton",
        committedAt: new Date(Date.UTC(2026, 4, 25 - index, 12)).toISOString(),
      };
    };
    const latestCommits = Array.from({ length: 24 }, (_, index) => makeCommit(index));
    const olderCommits = Array.from({ length: 24 }, (_, index) => ({
      ...makeCommit(index + 24),
      subject: index === 0 ? "Historical cleanup" : `Historical cleanup ${index + 1}`,
    }));
    const commitGraph: EnvironmentApi["vcs"]["commitGraph"] = vi.fn(async (input) =>
      input.limit === 24
        ? { commits: latestCommits, truncated: true }
        : { commits: [...latestCommits, ...olderCommits], truncated: false },
    );
    const mounted = await renderPanel({
      environmentApi: makeEnvironmentApi({ vcs: { commitGraph } }),
    });

    try {
      await expect.element(page.getByText("Polish source control graph")).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Load 24 older commits" }))
        .toBeVisible();

      await page.getByRole("button", { name: "Load 24 older commits" }).click();

      await vi.waitFor(() => {
        expect(commitGraph).toHaveBeenLastCalledWith({ cwd: CWD, limit: 48 });
      });
      await expect.element(page.getByText("Historical cleanup", { exact: true })).toBeVisible();
      expect(document.body.textContent).not.toContain("Load 24 more");
      await expect
        .element(page.getByRole("button", { name: "Show 24 fewer commits" }))
        .toBeVisible();

      await page.getByRole("button", { name: "Show 24 fewer commits" }).click();

      await expect
        .element(page.getByText("Historical cleanup", { exact: true }))
        .not.toBeInTheDocument();
      await expect
        .element(page.getByRole("button", { name: "Load 24 older commits" }))
        .toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows commit details on hover without dense inline sha metadata", async () => {
    const mounted = await renderPanel();

    try {
      await expect.element(page.getByText("Polish source control graph")).toBeVisible();
      expect(document.body.textContent).not.toContain("abc1234 -");
      expect(document.body.textContent).not.toContain("origin/HEAD");
      expect(document.querySelectorAll("svg path").length).toBeGreaterThan(0);

      await page.getByText("Polish source control graph").hover();

      await expect.element(page.getByText("Ada Lovelace")).toBeVisible();
      await expect.element(page.getByText("2 parents - merge commit")).toBeVisible();

      await page.getByRole("button", { name: "Copy commit id" }).click();
      await vi.waitFor(() => {
        expect(writeText).toHaveBeenCalledWith("abc1234abc1234abc1234abc1234abc1234abc1234");
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("pins commit details on click and loads the full message body", async () => {
    const commitDetails: EnvironmentApi["vcs"]["commitDetails"] = vi.fn(async () => COMMIT_DETAILS);
    const mounted = await renderPanel({
      environmentApi: makeEnvironmentApi({ vcs: { commitDetails } }),
    });

    try {
      await page
        .getByRole("button", { name: "Commit abc1234: Polish source control graph" })
        .click();

      await vi.waitFor(() => {
        expect(commitDetails).toHaveBeenCalledWith({
          cwd: CWD,
          sha: "abc1234abc1234abc1234abc1234abc1234abc1234",
        });
      });
      await expect
        .element(page.getByText("Show full commit messages when a graph commit is pinned."))
        .toBeVisible();
      await expect.element(page.getByText("Copy full message")).toBeVisible();

      gitActionMock.toastAdd.mockClear();
      // "Copied" turns back after a moment, and on a busy CI machine the
      // click's reply can come later than that. The clock holds still until
      // the label is read, then moves on to check that it turns back.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        await page.getByRole("button", { name: "Copy full message" }).click();
        await vi.waitFor(() => {
          expect(writeText).toHaveBeenCalledWith(COMMIT_DETAILS.message);
        });
        await expect.element(page.getByRole("button", { name: "Copied" })).toBeVisible();
        expect(gitActionMock.toastAdd).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(2_000);
        await expect.element(page.getByRole("button", { name: "Copy full message" })).toBeVisible();
      } finally {
        vi.useRealTimers();
      }

      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

      await expect
        .element(page.getByText("Show full commit messages when a graph commit is pinned."))
        .not.toBeInTheDocument();

      await page
        .getByRole("button", { name: "Commit abc1234: Polish source control graph" })
        .click();
      await expect
        .element(page.getByText("Show full commit messages when a graph commit is pinned."))
        .toBeVisible();

      const graphScroller = document.querySelector<HTMLElement>(
        "[data-commit-graph-scroll-container]",
      );
      expect(graphScroller).toBeInstanceOf(HTMLElement);
      if (!graphScroller) {
        throw new Error("Graph scroller was not rendered.");
      }
      Object.defineProperty(graphScroller, "scrollTop", {
        configurable: true,
        value: 0,
        writable: true,
      });
      graphScroller.scrollTop = 6;
      graphScroller.dispatchEvent(new Event("scroll"));
      await expect
        .element(page.getByText("Show full commit messages when a graph commit is pinned."))
        .toBeVisible();

      graphScroller.scrollTop = 18;
      graphScroller.dispatchEvent(new Event("scroll"));
      await expect
        .element(page.getByText("Show full commit messages when a graph commit is pinned."))
        .not.toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("pins loaded older commits with a selected border and full message fallback", async () => {
    const makeCommit = (
      index: number,
      overrides: Partial<VcsCommitGraphResult["commits"][number]> = {},
    ): VcsCommitGraphResult["commits"][number] => {
      const sha = `loaded${index.toString().padStart(34, "0")}`;
      return {
        sha,
        shortSha: sha.slice(0, 7),
        parents: [],
        refs: index === 0 ? ["main"] : [],
        subject: `Graph commit ${index + 1}`,
        authorName: "Ada Lovelace",
        committedAt: new Date(Date.UTC(2026, 4, 25 - index, 12)).toISOString(),
        ...overrides,
      };
    };
    const latestCommits = Array.from({ length: 24 }, (_, index) => makeCommit(index));
    const olderCommit = makeCommit(24, {
      subject: "Historical cleanup",
      authorName: "Margaret Hamilton",
    });
    const olderMessage =
      "Historical cleanup keeps the full one-line message visible in pinned graph details.";
    const commitGraph: EnvironmentApi["vcs"]["commitGraph"] = vi.fn(async (input) =>
      input.limit === 24
        ? { commits: latestCommits, truncated: true }
        : { commits: [...latestCommits, olderCommit], truncated: false },
    );
    const commitDetails: EnvironmentApi["vcs"]["commitDetails"] = vi.fn(async (input) =>
      input.sha === olderCommit.sha
        ? {
            sha: olderCommit.sha,
            shortSha: olderCommit.shortSha,
            subject: olderCommit.subject,
            body: "",
            message: olderMessage,
            commitUrl: null,
          }
        : COMMIT_DETAILS,
    );
    const mounted = await renderPanel({
      environmentApi: makeEnvironmentApi({ vcs: { commitDetails, commitGraph } }),
    });

    try {
      await page.getByRole("button", { name: "Load 24 older commits" }).click();
      await expect.element(page.getByText("Historical cleanup", { exact: true })).toBeVisible();

      await page.getByText("Historical cleanup", { exact: true }).click();

      await vi.waitFor(() => {
        expect(commitDetails).toHaveBeenCalledWith({ cwd: CWD, sha: olderCommit.sha });
      });
      const pinnedRow = document.querySelector(
        `[aria-label="Commit ${olderCommit.shortSha}: Historical cleanup"]`,
      );
      expect(pinnedRow).toBeInstanceOf(HTMLElement);
      expect(pinnedRow?.className).toContain("ring-primary/80");
      await expect.element(page.getByText(olderMessage)).toBeVisible();
      await expect.element(page.getByText("No commit message.")).not.toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("refreshes the graph when remote status shows the branch fell behind", async () => {
    const initialGraph: VcsCommitGraphResult = {
      truncated: false,
      commits: [
        {
          sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          shortSha: "aaaaaaa",
          parents: [],
          refs: ["main", "origin/main"],
          subject: "Local main tip",
          authorName: "Ada Lovelace",
          committedAt: "2026-05-25T12:00:00.000Z",
        },
      ],
    };
    const updatedGraph: VcsCommitGraphResult = {
      truncated: false,
      commits: [
        {
          sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          shortSha: "bbbbbbb",
          parents: ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
          refs: ["origin/main"],
          subject: "Remote main advanced",
          authorName: "Grace Hopper",
          committedAt: "2026-05-25T12:05:00.000Z",
        },
        ...initialGraph.commits,
      ],
    };
    let commitGraphCalls = 0;
    const commitGraph: EnvironmentApi["vcs"]["commitGraph"] = vi.fn(async () => {
      commitGraphCalls += 1;
      return commitGraphCalls === 1 ? initialGraph : updatedGraph;
    });
    const environmentApi = makeEnvironmentApi({ vcs: { commitGraph } });
    gitStatusMock.data = makeStatus({ behindCount: 0 });
    __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, environmentApi);

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    const host = document.createElement("div");
    host.style.width = "420px";
    host.style.height = "720px";
    document.body.append(host);

    let forcePanelRender: (() => void) | null = null;
    function PanelHarness() {
      const [panelTarget, setPanelTarget] = useState(TARGET);
      useEffect(() => {
        forcePanelRender = () => setPanelTarget((currentTarget) => ({ ...currentTarget }));
        return () => {
          forcePanelRender = null;
        };
      }, []);

      return (
        <AppAtomRegistryProvider>
          <QueryClientProvider client={queryClient}>
            <SourceControlPanel target={panelTarget} activeThreadRef={null} />
          </QueryClientProvider>
        </AppAtomRegistryProvider>
      );
    }

    const router = createTestRouter(<PanelHarness />);
    const screen = await render(<RouterProvider router={router} />, { container: host });

    try {
      await expect.element(page.getByText("Local main tip")).toBeVisible();
      expect(commitGraph).toHaveBeenCalledTimes(1);
      expect(forcePanelRender).not.toBeNull();

      gitStatusMock.data = makeStatus({ behindCount: 1 });
      flushSync(() => {
        forcePanelRender?.();
      });

      await vi.waitFor(
        () => {
          expect(vi.mocked(commitGraph).mock.calls.length).toBeGreaterThanOrEqual(2);
        },
        { timeout: 5_000 },
      );
      await expect.element(page.getByText("Remote main advanced")).toBeVisible();
    } finally {
      await screen.unmount();
      queryClient.clear();
      host.remove();
    }
  });

  it("renders a split/merge topology with continuous lane heights", async () => {
    const mounted = await renderPanel();

    try {
      await expect.element(page.getByText("Polish source control graph")).toBeVisible();

      const commitRows = Array.from(
        document.querySelectorAll<HTMLElement>('[aria-label^="Commit "]'),
      );
      expect(commitRows.length).toBe(GRAPH.commits.length);

      const heights = commitRows.map((row) => Math.round(row.getBoundingClientRect().height));
      const uniqueHeights = new Set(heights);
      expect(uniqueHeights.size).toBe(1);

      const crossLanePaths = document.querySelectorAll('svg path[d^="M "]');
      expect(crossLanePaths.length).toBeGreaterThanOrEqual(2);
      const crossLanePathData = Array.from(crossLanePaths).map(
        (path) => path.getAttribute("d") ?? "",
      );
      expect(crossLanePathData).toEqual(
        expect.arrayContaining([
          "M 8 18.5 C 8 28, 20 18.5, 20 28",
          "M 20 28 C 20 37.5, 8 28, 8 37.5",
        ]),
      );
      expect(document.querySelector("svg circle.fill-amber-400")?.getAttribute("cy")).toBe("14");
    } finally {
      await mounted.cleanup();
    }
  });

  it("draws an interleaved side branch lane until the shared base commit", async () => {
    const graph: VcsCommitGraphResult = {
      truncated: false,
      commits: [
        {
          sha: "1111111111111111111111111111111111111111",
          shortSha: "1111111",
          parents: [
            "2222222222222222222222222222222222222222",
            "3333333333333333333333333333333333333333",
          ],
          refs: ["origin/main"],
          subject: "Merge feature branch",
          authorName: "Ada Lovelace",
          committedAt: "2026-05-27T12:00:00.000Z",
        },
        {
          sha: "3333333333333333333333333333333333333333",
          shortSha: "3333333",
          parents: ["4444444444444444444444444444444444444444"],
          refs: ["feature/visual-graph"],
          subject: "Polish graph side branch",
          authorName: "Grace Hopper",
          committedAt: "2026-05-27T11:00:00.000Z",
        },
        {
          sha: "2222222222222222222222222222222222222222",
          shortSha: "2222222",
          parents: ["4444444444444444444444444444444444444444"],
          refs: [],
          subject: "Advance main line",
          authorName: "Grace Hopper",
          committedAt: "2026-05-27T10:00:00.000Z",
        },
        {
          sha: "4444444444444444444444444444444444444444",
          shortSha: "4444444",
          parents: [],
          refs: ["main"],
          subject: "Shared base",
          authorName: "Grace Hopper",
          committedAt: "2026-05-27T09:00:00.000Z",
        },
      ],
    };
    const mounted = await renderPanel({
      status: makeStatus({ refName: "ui-polish" }),
      environmentApi: makeEnvironmentApi({
        vcs: {
          commitGraph: vi.fn(async () => graph),
        },
      }),
    });

    try {
      await expect.element(page.getByText("Merge feature branch")).toBeVisible();

      const crossLanePathData = Array.from(document.querySelectorAll('svg path[d^="M "]')).map(
        (path) => path.getAttribute("d") ?? "",
      );
      expect(crossLanePathData).toEqual(
        expect.arrayContaining([
          "M 8 18.5 C 8 28, 20 18.5, 20 28",
          "M 20 28 C 20 37.5, 8 28, 8 37.5",
        ]),
      );
      expect(
        document.querySelectorAll("svg circle.fill-background.stroke-primary-graph"),
      ).toHaveLength(1);
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens commit context actions from right click", async () => {
    const mounted = await renderPanel();

    try {
      await expect.element(page.getByText("Polish source control graph")).toBeVisible();
      const row = document.querySelector(
        '[aria-label="Commit abc1234: Polish source control graph"]',
      );
      expect(row).toBeInstanceOf(HTMLElement);

      row?.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 160,
          clientY: 180,
        }),
      );

      await expect.element(page.getByText("Copy commit id")).toBeVisible();
      await page.getByText("Copy commit id").click();

      await vi.waitFor(() => {
        expect(writeText).toHaveBeenCalledWith("abc1234abc1234abc1234abc1234abc1234abc1234");
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("copies the full commit message from the graph context menu", async () => {
    const showContextMenu = vi.fn(async () => "copy-full-message" as const);
    const commitDetails: EnvironmentApi["vcs"]["commitDetails"] = vi.fn(async () => COMMIT_DETAILS);
    window.nativeApi = {
      shell: {
        openInEditor: vi.fn(async () => undefined),
        openExternal: vi.fn(async () => undefined),
      },
      server: { getConfig: vi.fn(async () => ({ availableEditors: ["cursor"] })) },
      contextMenu: { show: showContextMenu },
    } as unknown as LocalApi;
    const mounted = await renderPanel({
      environmentApi: makeEnvironmentApi({ vcs: { commitDetails } }),
    });

    try {
      await expect.element(page.getByText("Polish source control graph")).toBeVisible();
      const row = document.querySelector(
        '[aria-label="Commit abc1234: Polish source control graph"]',
      );
      expect(row).toBeInstanceOf(HTMLElement);

      row?.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 160,
          clientY: 180,
        }),
      );

      await vi.waitFor(() => {
        expect(showContextMenu).toHaveBeenCalledWith(
          expect.arrayContaining([
            { id: "copy-full-sha", label: "Copy commit id" },
            { id: "copy-title", label: "Copy title" },
            { id: "copy-full-message", label: "Copy full message" },
          ]),
          { x: 160, y: 180 },
        );
      });
      await vi.waitFor(() => {
        expect(commitDetails).toHaveBeenCalledWith({
          cwd: CWD,
          sha: "abc1234abc1234abc1234abc1234abc1234abc1234",
        });
        expect(writeText).toHaveBeenCalledWith(COMMIT_DETAILS.message);
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens a GitHub commit from the graph context menu", async () => {
    const showContextMenu = vi.fn(async () => "open-commit" as const);
    const openExternal = vi.fn(async () => undefined);
    window.nativeApi = {
      shell: { openInEditor: vi.fn(async () => undefined), openExternal },
      server: { getConfig: vi.fn(async () => ({ availableEditors: ["cursor"] })) },
      contextMenu: { show: showContextMenu },
    } as unknown as LocalApi;
    const mounted = await renderPanel({
      status: makeStatus({
        sourceControlProvider: {
          kind: "github",
          name: "GitHub",
          baseUrl: "https://github.com",
        },
      }),
    });

    try {
      const row = document.querySelector(
        '[aria-label="Commit abc1234: Polish source control graph"]',
      );
      expect(row).toBeInstanceOf(HTMLElement);

      row?.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 160,
          clientY: 180,
        }),
      );

      await vi.waitFor(() => {
        expect(showContextMenu).toHaveBeenCalledWith(
          expect.arrayContaining([{ id: "open-commit", label: "Open on GitHub" }]),
          { x: 160, y: 180 },
        );
      });
      await vi.waitFor(() => {
        expect(openExternal).toHaveBeenCalledWith(COMMIT_DETAILS.commitUrl);
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("uses the detected host name for commit and pull request links on non-GitHub remotes", async () => {
    const showContextMenu = vi.fn(async () => "open-commit" as const);
    const openExternal = vi.fn(async () => undefined);
    const gitlabCommitUrl =
      "https://gitlab.com/threadlines/threadlines/-/commit/abc1234abc1234abc1234abc1234abc1234abc1234";
    window.nativeApi = {
      shell: { openInEditor: vi.fn(async () => undefined), openExternal },
      server: { getConfig: vi.fn(async () => ({ availableEditors: ["cursor"] })) },
      contextMenu: { show: showContextMenu },
    } as unknown as LocalApi;
    const mounted = await renderPanel({
      onOpenPullRequest: vi.fn(),
      status: makeStatus({
        sourceControlProvider: {
          kind: "gitlab",
          name: "GitLab",
          baseUrl: "https://gitlab.com",
        },
        remoteWebUrl: "https://gitlab.com/threadlines/threadlines",
        pr: {
          number: 7,
          title: "Fix GitLab links",
          url: "https://gitlab.com/threadlines/threadlines/-/merge_requests/7",
          baseRef: "main",
          headRef: "feature/gitlab-links",
          state: "open",
        },
      }),
      environmentApi: makeEnvironmentApi({
        vcs: {
          commitDetails: vi.fn(async () => ({
            ...COMMIT_DETAILS,
            commitUrl: gitlabCommitUrl,
          })),
        },
      }),
    });

    try {
      await expect.element(page.getByRole("button", { name: "Open on GitLab" })).toBeVisible();

      const row = document.querySelector(
        '[aria-label="Commit abc1234: Polish source control graph"]',
      );
      expect(row).toBeInstanceOf(HTMLElement);

      row?.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 160,
          clientY: 180,
        }),
      );

      await vi.waitFor(() => {
        expect(showContextMenu).toHaveBeenCalledWith(
          expect.arrayContaining([{ id: "open-commit", label: "Open on GitLab" }]),
          { x: 160, y: 180 },
        );
      });
      await vi.waitFor(() => {
        expect(openExternal).toHaveBeenCalledWith(gitlabCommitUrl);
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("creates a tag from the commit graph context menu", async () => {
    const createTag: EnvironmentApi["vcs"]["createTag"] = vi.fn(async (input) => ({
      tagName: input.tagName,
      targetSha: input.targetSha,
    }));
    const mounted = await renderPanel({
      environmentApi: makeEnvironmentApi({ vcs: { createTag } }),
    });

    try {
      await expect.element(page.getByText("Polish source control graph")).toBeVisible();
      const row = document.querySelector(
        '[aria-label="Commit abc1234: Polish source control graph"]',
      );
      expect(row).toBeInstanceOf(HTMLElement);

      row?.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 160,
          clientY: 180,
        }),
      );

      await page.getByText("Create tag...").click();

      await expect.element(page.getByRole("heading", { name: "Create tag" })).toBeVisible();
      await expect.element(page.getByText(/abc1234/)).toBeVisible();
      const popup = document.querySelector('[data-slot="dialog-popup"]');
      const input = document.querySelector<HTMLInputElement>('input[placeholder="v1.0.0"]');
      expect(popup).toBeInstanceOf(HTMLElement);
      expect(input).toBeInstanceOf(HTMLInputElement);
      const popupRect = popup!.getBoundingClientRect();
      const inputRect = input!.getBoundingClientRect();
      expect(inputRect.left - popupRect.left).toBeGreaterThanOrEqual(20);
      expect(popupRect.right - inputRect.right).toBeGreaterThanOrEqual(20);

      await page.getByPlaceholder("v1.0.0").fill("v2.0.0");
      await page.getByRole("button", { name: "Create tag" }).click();

      await vi.waitFor(() => {
        expect(createTag).toHaveBeenCalledWith({
          cwd: CWD,
          tagName: "v2.0.0",
          targetSha: "abc1234abc1234abc1234abc1234abc1234abc1234",
        });
      });
      await vi.waitFor(() => {
        expect(gitStatusMock.refreshGitStatus).toHaveBeenCalledWith({
          environmentId: ENVIRONMENT_ID,
          cwd: CWD,
        });
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps create tag out of the commit graph row actions", async () => {
    const mounted = await renderPanel();

    try {
      await expect.element(page.getByText("Polish source control graph")).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Create tag at abc1234" }))
        .not.toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("deletes a local branch from the commit graph context menu", async () => {
    const branchSha = "1234567123456712345671234567123456712345";
    const graph: VcsCommitGraphResult = {
      truncated: false,
      commits: [
        {
          sha: branchSha,
          shortSha: "1234567",
          parents: ["abc1234abc1234abc1234abc1234abc1234abc1234"],
          refs: ["feature/remove-me", "origin/feature/remove-me", "refs/tags/v1.0.0"],
          subject: "Remove temporary branch",
          authorName: "Ada Lovelace",
          committedAt: "2026-05-26T12:00:00.000Z",
        },
        ...GRAPH.commits,
      ],
    };
    const deleteBranch: EnvironmentApi["vcs"]["deleteBranch"] = vi.fn(async (input) => ({
      branchName: input.branchName,
    }));
    const mounted = await renderPanel({
      environmentApi: makeEnvironmentApi({
        vcs: {
          commitGraph: vi.fn(async () => graph),
          deleteBranch,
        },
      }),
    });

    try {
      await expect.element(page.getByText("Remove temporary branch")).toBeVisible();
      const row = document.querySelector('[aria-label="Commit 1234567: Remove temporary branch"]');
      expect(row).toBeInstanceOf(HTMLElement);

      row?.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 160,
          clientY: 180,
        }),
      );

      await page.getByText("Delete branch 'feature/remove-me'...").click();
      await expect.element(page.getByRole("heading", { name: "Delete branch?" })).toBeVisible();
      await expect
        .element(page.getByRole("alertdialog").getByText("feature/remove-me"))
        .toBeVisible();

      await page.getByRole("button", { name: "Delete branch" }).click();

      await vi.waitFor(() => {
        expect(deleteBranch).toHaveBeenCalledWith({
          cwd: CWD,
          branchName: "feature/remove-me",
        });
      });
      await vi.waitFor(() => {
        expect(gitStatusMock.refreshGitStatus).toHaveBeenCalledWith({
          environmentId: ENVIRONMENT_ID,
          cwd: CWD,
        });
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows staged commit labels when staged changes are present", async () => {
    const status = makeStatus({
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [
          {
            path: "src/staged.ts",
            indexStatus: "modified",
            worktreeStatus: null,
            insertions: 3,
            deletions: 1,
          },
          {
            path: "src/unstaged.ts",
            indexStatus: null,
            worktreeStatus: "modified",
            insertions: 2,
            deletions: 0,
          },
        ],
        insertions: 5,
        deletions: 1,
      },
    });
    const mounted = await renderPanel({ status });

    try {
      await expect
        .element(page.getByRole("button", { name: "Generate, commit staged & push" }))
        .toBeVisible();

      await page.getByRole("button", { name: "Source control actions" }).click();
      await expect.element(page.getByText("Commit staged changes", { exact: true })).toBeVisible();
      await expect.element(page.getByText("Commit staged & push", { exact: true })).toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  it("merges branches locally even when behind upstream", async () => {
    const mergeRef: EnvironmentApi["vcs"]["mergeRef"] = vi.fn(async () => ({
      refName: "main",
    }));
    const status = makeStatus({
      refName: "main",
      isDefaultRef: true,
      behindCount: 2,
    });
    const mounted = await renderPanel({
      status,
      environmentApi: makeEnvironmentApi({
        vcs: {
          listRefs: vi.fn(async () => ({
            refs: [
              { name: "main", current: true, isDefault: true, worktreePath: null },
              { name: "feature/local-merge", current: false, isDefault: false, worktreePath: null },
            ],
            isRepo: true,
            hasPrimaryRemote: true,
            nextCursor: null,
            totalCount: 2,
          })),
          mergeRef,
        },
      }),
    });

    try {
      await expect.element(page.getByRole("button", { name: "Branch: main" })).toBeVisible();
      await page.getByRole("button", { name: "Branch: main" }).click();
      await expect.element(page.getByText("Merge into current")).toBeVisible();
      await page.getByText("Merge into current").hover();
      const mergeBranchItem = page.getByRole("menuitem", { name: "feature/local-merge" });
      await expect.element(mergeBranchItem).toBeVisible();
      await mergeBranchItem.click();

      await expect.element(page.getByRole("heading", { name: "Merge branch?" })).toBeVisible();
      await expect
        .element(page.getByText(/Merge feature\/local-merge into main locally\./u))
        .toBeVisible();

      await page.getByRole("button", { name: "Merge", exact: true }).click();

      await vi.waitFor(() => {
        expect(mergeRef).toHaveBeenCalledWith({
          cwd: CWD,
          refName: "feature/local-merge",
        });
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("offers creating a feature branch from the default-branch dialog and syncs the active branch", async () => {
    const onActiveBranchChange = vi.fn();
    gitActionMock.runStackedAction.mockResolvedValue({
      action: "commit_push",
      branch: {
        status: "created",
        name: "feature/move-off-main",
      },
      commit: {
        status: "created",
        commitSha: "abc1234def5678",
        subject: "feat: move off main",
      },
      push: {
        status: "pushed",
        branch: "feature/move-off-main",
        upstreamBranch: "origin/feature/move-off-main",
      },
      pr: { status: "skipped_not_requested" },
      toast: {
        title: "Pushed abc1234 to origin/feature/move-off-main",
        description: "feat: move off main",
        cta: { kind: "none" },
      },
    } satisfies GitRunStackedActionResult);

    const status = makeStatus({
      refName: "main",
      isDefaultRef: true,
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [
          {
            path: "src/app.ts",
            indexStatus: null,
            worktreeStatus: "modified",
            insertions: 2,
            deletions: 1,
          },
        ],
        insertions: 2,
        deletions: 1,
      },
    });
    const mounted = await renderPanel({ status, onActiveBranchChange });

    try {
      await page.getByRole("button", { name: "Generate, commit all & push" }).click();

      await expect
        .element(page.getByRole("heading", { name: "Commit & push to default branch?" }))
        .toBeVisible();
      await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();

      await page.getByRole("button", { name: "Create feature branch & continue" }).click();

      await vi.waitFor(() => {
        expect(gitActionMock.runStackedAction).toHaveBeenCalledWith(
          expect.objectContaining({
            action: "commit_push",
            featureBranch: true,
          }),
          expect.anything(),
        );
      });
      await vi.waitFor(() => {
        expect(onActiveBranchChange).toHaveBeenCalledWith("feature/move-off-main", null);
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("syncs the newly checked-out feature branch even when the subsequent push fails", async () => {
    const onActiveBranchChange = vi.fn();
    gitActionMock.runStackedAction.mockRejectedValue(new Error("remote rejected push"));
    gitStatusMock.refreshGitStatus.mockResolvedValueOnce(
      makeStatus({
        refName: "feature/created-before-failure",
        isDefaultRef: false,
      }),
    );

    const status = makeStatus({
      refName: "main",
      isDefaultRef: true,
      aheadCount: 1,
      aheadOfDefaultCount: 0,
    });
    const mounted = await renderPanel({ status, onActiveBranchChange });

    try {
      await page.getByRole("button", { name: "New PR" }).click();
      await expect
        .element(page.getByRole("heading", { name: "Push & create PR from default branch?" }))
        .toBeVisible();
      await page.getByRole("button", { name: "Create feature branch & continue" }).click();

      await vi.waitFor(() => {
        expect(onActiveBranchChange).toHaveBeenCalledWith("feature/created-before-failure", null);
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens the PR preview dialog on capable servers, preserves user edits on late generation and submit error, and remembers Draft", async () => {
    writePrimaryEnvironmentDescriptor({
      environmentId: ENVIRONMENT_ID,
      label: "Local",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.9.0",
      capabilities: { repositoryIdentity: true, pullRequestDraftPreview: true },
    });

    const generateGate: { resolve: ((value: { title: string; body: string }) => void) | null } = {
      resolve: null,
    };
    const preparedResult: GitPreparePullRequestDraftResult = {
      provider: {
        kind: "github",
        name: "GitHub",
        baseUrl: "https://github.com",
      },
      repository: "acme/widgets",
      baseBranch: "main",
      headBranch: "feature/pr-preview",
      headSelector: "feature/pr-preview",
      expectedBranch: "feature/pr-preview",
      expectedHeadSha: "1111111111111111111111111111111111111111",
      needsPush: true,
      existingPr: null,
      defaultTitle: "Default commit title",
      templates: [
        {
          path: ".github/PULL_REQUEST_TEMPLATE/bug.md",
          name: "Bug",
          content: "## Bug report\n- Steps",
          isDefault: false,
        },
        {
          path: ".github/PULL_REQUEST_TEMPLATE/feature.md",
          name: "Feature",
          content: "## Feature summary\n- Scope",
          isDefault: false,
        },
      ],
      defaultTemplatePath: null,
      followPrTemplates: true,
    };
    const preparePullRequestDraft = vi.fn(async () => preparedResult);
    const generatePullRequestDraft = vi.fn(
      () =>
        new Promise<{ title: string; body: string }>((resolve) => {
          generateGate.resolve = resolve;
        }),
    );

    gitActionMock.runStackedAction
      .mockRejectedValueOnce(new Error("HEAD changed while preview was open"))
      .mockResolvedValueOnce({
        action: "create_pr",
        branch: { status: "skipped_not_requested" },
        commit: { status: "skipped_not_requested" },
        push: { status: "pushed", branch: "feature/pr-preview" },
        pr: {
          status: "created",
          number: 99,
          title: "User typed title",
          url: "https://github.com/acme/widgets/pull/99",
          baseBranch: "main",
          headBranch: "feature/pr-preview",
        },
        toast: {
          title: "Created pull request #99",
          description: "User typed title",
          cta: { kind: "none" },
        },
      } satisfies GitRunStackedActionResult);

    const status = makeStatus({
      refName: "feature/pr-preview",
      isDefaultRef: false,
      aheadCount: 1,
      aheadOfDefaultCount: 1,
    });
    const mounted = await renderPanel({
      status,
      environmentApi: makeEnvironmentApi({
        git: { preparePullRequestDraft, generatePullRequestDraft },
      }),
    });

    try {
      await page.getByRole("button", { name: "New PR" }).click();
      await expect.element(page.getByTestId("create-pr-dialog")).toBeVisible();
      await expect.element(page.getByText("acme/widgets")).toBeVisible();
      await expect
        .element(page.getByTestId("create-pr-title-input"))
        .toHaveValue("Default commit title");

      // User edits title before late background generation arrives; late draft
      // must fill the untouched body while keeping the user's edited title.
      await page.getByTestId("create-pr-title-input").fill("User typed title");
      generateGate.resolve?.({
        title: "Late AI title that must not clobber",
        body: "## AI Summary\n- Added preview",
      });
      await expect
        .element(page.getByTestId("create-pr-title-input"))
        .toHaveValue("User typed title");
      await expect
        .element(page.getByTestId("create-pr-body-input"))
        .toHaveValue("## AI Summary\n- Added preview");

      // Preview toggle renders markdown without losing body text.
      await page.getByRole("button", { name: "Preview" }).click();
      await expect.element(page.getByTestId("create-pr-body-preview")).toBeVisible();
      await page.getByRole("button", { name: "Write" }).click();

      // Toggle Create as draft.
      await page.getByTestId("create-pr-draft-checkbox").click();
      await expect
        .element(page.getByTestId("create-pr-submit"))
        .toHaveTextContent("Create draft PR");

      // First submit fails: dialog stays open with error and user edits intact.
      await page.getByTestId("create-pr-submit").click();
      await expect
        .element(page.getByTestId("create-pr-submit-error"))
        .toHaveTextContent("HEAD changed while preview was open");
      await expect
        .element(page.getByTestId("create-pr-title-input"))
        .toHaveValue("User typed title");

      // Retry succeeds and forwards custom title, body, draft, and expected refs.
      await page.getByTestId("create-pr-submit").click();
      await vi.waitFor(() => {
        expect(gitActionMock.runStackedAction).toHaveBeenLastCalledWith(
          expect.objectContaining({
            action: "create_pr",
            prTitle: "User typed title",
            prBody: "## AI Summary\n- Added preview",
            prDraft: true,
            expectedBranch: "feature/pr-preview",
            expectedHeadSha: "1111111111111111111111111111111111111111",
          }),
          expect.anything(),
        );
      });
      await vi.waitFor(() => {
        expect(page.getByTestId("create-pr-dialog").query()).toBeNull();
      });

      // Reopening remembers Create as draft for the same repository, and typing
      // while Regenerate is in flight is not overwritten when Regenerate lands.
      const regenGate: { resolve: ((value: { title: string; body: string }) => void) | null } = {
        resolve: null,
      };
      generatePullRequestDraft
        .mockResolvedValueOnce({
          title: "Second draft",
          body: "Second body",
        })
        .mockImplementationOnce(
          () =>
            new Promise<{ title: string; body: string }>((resolve) => {
              regenGate.resolve = resolve;
            }),
        );
      await page.getByRole("button", { name: "New PR" }).click();
      await expect.element(page.getByTestId("create-pr-draft-checkbox")).toBeChecked();
      await expect
        .element(page.getByTestId("create-pr-submit"))
        .toHaveTextContent("Create draft PR");
      await expect.element(page.getByTestId("create-pr-title-input")).toHaveValue("Second draft");

      await page.getByTestId("create-pr-regenerate").click();
      await page.getByTestId("create-pr-title-input").fill("Edited mid-regenerate");
      regenGate.resolve?.({
        title: "Stale regenerated title",
        body: "Fresh regenerated body",
      });
      await expect
        .element(page.getByTestId("create-pr-body-input"))
        .toHaveValue("Fresh regenerated body");
      await expect
        .element(page.getByTestId("create-pr-title-input"))
        .toHaveValue("Edited mid-regenerate");
    } finally {
      writePrimaryEnvironmentDescriptor(null);
      await mounted.cleanup();
    }
  });

  it("opens the PR preview dialog with featureBranch: true after confirming on the default branch", async () => {
    writePrimaryEnvironmentDescriptor({
      environmentId: ENVIRONMENT_ID,
      label: "Local",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.9.0",
      capabilities: { repositoryIdentity: true, pullRequestDraftPreview: true },
    });

    const preparePullRequestDraft = vi.fn(async () => ({
      provider: {
        kind: "github" as const,
        name: "GitHub",
        baseUrl: "https://github.com",
      },
      repository: "acme/widgets",
      baseBranch: "main",
      headBranch: "feature/from-main",
      headSelector: "feature/from-main",
      expectedBranch: "main",
      expectedHeadSha: "2222222222222222222222222222222222222222",
      needsPush: true,
      existingPr: null,
      defaultTitle: "Move changes off main",
      templates: [],
      defaultTemplatePath: null,
      followPrTemplates: true,
    }));
    const generatePullRequestDraft = vi.fn(async () => ({
      title: "Move changes off main",
      body: "Body",
    }));

    const status = makeStatus({
      refName: "main",
      isDefaultRef: true,
      aheadCount: 1,
      aheadOfDefaultCount: 0,
    });
    const mounted = await renderPanel({
      status,
      environmentApi: makeEnvironmentApi({
        git: { preparePullRequestDraft, generatePullRequestDraft },
      }),
    });

    try {
      await page.getByRole("button", { name: "New PR" }).click();
      await expect
        .element(page.getByRole("heading", { name: "Push & create PR from default branch?" }))
        .toBeVisible();
      await page.getByRole("button", { name: "Create feature branch & continue" }).click();

      await expect.element(page.getByTestId("create-pr-dialog")).toBeVisible();
      expect(preparePullRequestDraft).toHaveBeenCalledWith({
        cwd: CWD,
        featureBranch: true,
      });
      await expect.element(page.getByText("(new branch)")).toBeVisible();
    } finally {
      writePrimaryEnvironmentDescriptor(null);
      await mounted.cleanup();
    }
  });

  it("falls back to direct create_pr on older servers without pullRequestDraftPreview capability", async () => {
    writePrimaryEnvironmentDescriptor({
      environmentId: ENVIRONMENT_ID,
      label: "Local",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.8.0",
      capabilities: { repositoryIdentity: true },
    });
    gitActionMock.runStackedAction.mockResolvedValue({
      action: "create_pr",
      branch: { status: "skipped_not_requested" },
      commit: { status: "skipped_not_requested" },
      push: { status: "skipped_up_to_date" },
      pr: {
        status: "created",
        number: 5,
        title: "Direct",
        url: "https://github.com/acme/widgets/pull/5",
        baseBranch: "main",
        headBranch: "feature/direct",
      },
      toast: { title: "Created pull request #5", description: "Direct", cta: { kind: "none" } },
    } satisfies GitRunStackedActionResult);

    const status = makeStatus({
      refName: "feature/direct",
      isDefaultRef: false,
      aheadCount: 1,
      aheadOfDefaultCount: 1,
    });
    const mounted = await renderPanel({ status });

    try {
      await page.getByRole("button", { name: "New PR" }).click();
      await vi.waitFor(() => {
        expect(gitActionMock.runStackedAction).toHaveBeenCalledWith(
          expect.objectContaining({ action: "create_pr" }),
          expect.anything(),
        );
      });
      expect(page.getByTestId("create-pr-dialog").query()).toBeNull();
    } finally {
      writePrimaryEnvironmentDescriptor(null);
      await mounted.cleanup();
    }
  });

  it("offers one-off commit without hooks and contextual hook-failure recovery when gitCommitNoVerify is advertised", async () => {
    const headSha = "a".repeat(40);
    const expectedTreeSha = "c".repeat(40);
    writePrimaryEnvironmentDescriptor({
      environmentId: ENVIRONMENT_ID,
      label: "Local",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.9.0",
      capabilities: {
        repositoryIdentity: true,
        multiProviderReview: true,
        gitCommitNoVerify: true,
        gitPushForceWithLease: true,
      },
    });
    gitActionMock.runStackedAction
      .mockRejectedValueOnce(
        Object.assign(new Error("pre-commit hook exited 1"), {
          _tag: "GitCommandError",
          commitHookFailed: {
            hookName: "pre-commit",
            branch: "feature/hooks",
            headSha,
            expectedTreeSha,
            commitMessage: "feat: generated message",
          },
        }),
      )
      .mockResolvedValueOnce({
        action: "commit",
        branch: { status: "skipped_not_requested" },
        commit: {
          status: "created",
          commitSha: "b".repeat(40),
          subject: "feat: generated message",
        },
        push: { status: "skipped_not_requested" },
        pr: { status: "skipped_not_requested" },
        toast: {
          title: "Committed",
          description: "feat: generated message",
          cta: { kind: "none" },
        },
      } satisfies GitRunStackedActionResult);

    const status = makeStatus({
      refName: "feature/hooks",
      isDefaultRef: false,
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [{ path: "src/app.ts", insertions: 2, deletions: 0, worktreeStatus: "modified" }],
        insertions: 2,
        deletions: 0,
      },
    });
    const mounted = await renderPanel({ status });

    try {
      await page.getByRole("button", { name: "Source control actions" }).click();
      await expect.element(page.getByRole("menuitem", { name: "Review changes..." })).toBeVisible();
      await expect
        .element(page.getByRole("menuitem", { name: "Commit without hooks" }))
        .toBeVisible();
      await page.getByRole("menuitem", { name: "Commit all changes" }).click();

      await expect
        .element(page.getByRole("heading", { name: "Commit blocked by pre-commit hook" }))
        .toBeVisible();
      await page.getByRole("button", { name: "Commit without hooks" }).click();

      await vi.waitFor(() => {
        expect(gitActionMock.runStackedAction).toHaveBeenLastCalledWith(
          expect.objectContaining({
            action: "commit",
            noVerify: true,
            commitMessage: "feat: generated message",
            expectedBranch: "feature/hooks",
            expectedHeadSha: headSha,
            expectedTreeSha,
          }),
          expect.anything(),
        );
      });
    } finally {
      writePrimaryEnvironmentDescriptor(null);
      await mounted.cleanup();
    }
  });

  it("opens force-with-lease confirmation from diverged menu inspect and from PR push rejection, closing PR dialog on recovery", async () => {
    const localSha = "1".repeat(40);
    const remoteSha = "2".repeat(40);
    const pushEndpointHash = "e".repeat(64);
    const rejectedTarget = {
      branch: "feature/rebased",
      remoteName: "origin",
      remoteBranch: "feature/rebased",
      remoteRef: "refs/heads/feature/rebased",
      remoteDisplayRef: "origin/feature/rebased",
      pushEndpointHash,
      remoteHeadSha: remoteSha,
      localHeadSha: localSha,
    };
    writePrimaryEnvironmentDescriptor({
      environmentId: ENVIRONMENT_ID,
      label: "Local",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.9.0",
      capabilities: {
        repositoryIdentity: true,
        pullRequestDraftPreview: true,
        gitPushForceWithLease: true,
      },
    });
    const inspectForcePush = vi.fn(async () => ({
      status: "eligible" as const,
      target: rejectedTarget,
    }));
    gitActionMock.runStackedAction.mockResolvedValueOnce({
      action: "push",
      branch: { status: "skipped_not_requested" },
      commit: { status: "skipped_not_requested" },
      push: {
        status: "pushed",
        branch: "feature/rebased",
        upstreamBranch: "origin/feature/rebased",
      },
      pr: { status: "skipped_not_requested" },
      toast: { title: "Pushed", description: "origin/feature/rebased", cta: { kind: "none" } },
    } satisfies GitRunStackedActionResult);

    const status = makeStatus({
      refName: "feature/rebased",
      isDefaultRef: false,
      hasUpstream: true,
      pushRef: "origin/feature/rebased",
      aheadCount: 1,
      behindCount: 1,
      pushAheadCount: 1,
      pushBehindCount: 1,
    });
    const mounted = await renderPanel({
      status,
      environmentApi: makeEnvironmentApi({
        git: { inspectForcePush },
      }),
    });

    try {
      await page.getByRole("button", { name: "Source control actions" }).click();
      await page.getByRole("menuitem", { name: "Force push with lease..." }).click();

      await expect
        .element(page.getByRole("heading", { name: "Remote branch has diverged" }))
        .toBeVisible();
      await expect.element(page.getByText("1111111")).toBeVisible();
      await expect.element(page.getByText("2222222").first()).toBeVisible();

      await page.getByRole("button", { name: "Force push with lease" }).click();
      await vi.waitFor(() => {
        expect(gitActionMock.runStackedAction).toHaveBeenLastCalledWith(
          expect.objectContaining({
            action: "push",
            expectedBranch: "feature/rebased",
            expectedHeadSha: localSha,
            forceWithLease: {
              remoteName: "origin",
              remoteRef: "refs/heads/feature/rebased",
              expectedPushEndpointHash: pushEndpointHash,
              expectedRemoteSha: remoteSha,
              expectedLocalSha: localSha,
            },
          }),
          expect.anything(),
        );
      });
    } finally {
      writePrimaryEnvironmentDescriptor(null);
      await mounted.cleanup();
    }
  });

  it("recovers a non-fast-forward rejection from CreatePullRequestDialog and closes the PR form on success", async () => {
    const localSha = "3".repeat(40);
    const remoteSha = "4".repeat(40);
    const pushEndpointHash = "d".repeat(64);
    writePrimaryEnvironmentDescriptor({
      environmentId: ENVIRONMENT_ID,
      label: "Local",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.9.0",
      capabilities: {
        repositoryIdentity: true,
        pullRequestDraftPreview: true,
        gitPushForceWithLease: true,
      },
    });
    const preparePullRequestDraft = vi.fn(async () => ({
      provider: { kind: "github" as const, name: "GitHub", baseUrl: "https://github.com" },
      repository: "acme/widgets",
      baseBranch: "main",
      headBranch: "feature/pr-rebased",
      headSelector: "feature/pr-rebased",
      expectedBranch: "feature/pr-rebased",
      expectedHeadSha: localSha,
      needsPush: true,
      existingPr: null,
      defaultTitle: "Rebased PR title",
      templates: [],
      defaultTemplatePath: null,
      followPrTemplates: true,
    }));
    gitActionMock.runStackedAction
      .mockRejectedValueOnce(
        Object.assign(new Error("non-fast-forward"), {
          _tag: "GitCommandError",
          pushRejected: {
            branch: "feature/pr-rebased",
            remoteName: "origin",
            remoteBranch: "feature/pr-rebased",
            remoteRef: "refs/heads/feature/pr-rebased",
            remoteDisplayRef: "origin/feature/pr-rebased",
            pushEndpointHash,
            remoteHeadSha: remoteSha,
            localHeadSha: localSha,
          },
        }),
      )
      .mockResolvedValueOnce({
        action: "create_pr",
        branch: { status: "skipped_not_requested" },
        commit: { status: "skipped_not_requested" },
        push: {
          status: "pushed",
          branch: "feature/pr-rebased",
          upstreamBranch: "origin/feature/pr-rebased",
        },
        pr: {
          status: "created",
          number: 9,
          title: "Rebased PR title",
          url: "https://github.com/acme/widgets/pull/9",
          baseBranch: "main",
          headBranch: "feature/pr-rebased",
        },
        toast: {
          title: "Created pull request #9",
          description: "Rebased PR title",
          cta: { kind: "none" },
        },
      } satisfies GitRunStackedActionResult);

    const status = makeStatus({
      refName: "feature/pr-rebased",
      isDefaultRef: false,
      aheadCount: 1,
      aheadOfDefaultCount: 1,
    });
    const mounted = await renderPanel({
      status,
      environmentApi: makeEnvironmentApi({
        git: { preparePullRequestDraft },
      }),
    });

    try {
      await page.getByRole("button", { name: "New PR" }).click();
      await expect.element(page.getByTestId("create-pr-dialog")).toBeVisible();
      await page.getByTestId("create-pr-submit").click();

      await expect
        .element(page.getByRole("heading", { name: "Remote branch has diverged" }))
        .toBeVisible();
      await page.getByRole("button", { name: "Force push & open PR" }).click();

      await vi.waitFor(() => {
        expect(gitActionMock.runStackedAction).toHaveBeenLastCalledWith(
          expect.objectContaining({
            action: "create_pr",
            prTitle: "Generated PR title",
            expectedBranch: "feature/pr-rebased",
            expectedHeadSha: localSha,
            forceWithLease: {
              remoteName: "origin",
              remoteRef: "refs/heads/feature/pr-rebased",
              expectedPushEndpointHash: pushEndpointHash,
              expectedRemoteSha: remoteSha,
              expectedLocalSha: localSha,
            },
          }),
          expect.anything(),
        );
      });
      await vi.waitFor(() => {
        expect(page.getByTestId("create-pr-dialog").query()).toBeNull();
      });
    } finally {
      writePrimaryEnvironmentDescriptor(null);
      await mounted.cleanup();
    }
  });

  it("hides no-verify, force-with-lease, and multi-provider review labels on older servers", async () => {
    writePrimaryEnvironmentDescriptor({
      environmentId: ENVIRONMENT_ID,
      label: "Local",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.8.0",
      capabilities: { repositoryIdentity: true },
    });
    const status = makeStatus({
      refName: "feature/legacy",
      isDefaultRef: false,
      hasUpstream: true,
      pushRef: "origin/feature/legacy",
      aheadCount: 1,
      behindCount: 1,
      pushAheadCount: 1,
      pushBehindCount: 1,
    });
    const mounted = await renderPanel({ status });

    try {
      await page.getByRole("button", { name: "Source control actions" }).click();
      await expect
        .element(page.getByRole("menuitem", { name: "Review changes with Codex..." }))
        .toBeVisible();
      expect(page.getByRole("menuitem", { name: "Commit without hooks" }).query()).toBeNull();
      expect(page.getByRole("menuitem", { name: "Force push with lease..." }).query()).toBeNull();
    } finally {
      writePrimaryEnvironmentDescriptor(null);
      await mounted.cleanup();
    }
  });

  it("hides force push with lease on a behind-only non-default branch that has no local commits ahead", async () => {
    writePrimaryEnvironmentDescriptor({
      environmentId: ENVIRONMENT_ID,
      label: "Local",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.9.0",
      capabilities: { repositoryIdentity: true, gitPushForceWithLease: true },
    });
    const status = makeStatus({
      refName: "feature/behind-only",
      isDefaultRef: false,
      hasUpstream: true,
      pushRef: "origin/feature/behind-only",
      aheadCount: 0,
      behindCount: 2,
      pushAheadCount: 0,
      pushBehindCount: 2,
    });
    const mounted = await renderPanel({ status });

    try {
      await page.getByRole("button", { name: "Source control actions" }).click();
      expect(page.getByRole("menuitem", { name: "Force push with lease..." }).query()).toBeNull();
    } finally {
      writePrimaryEnvironmentDescriptor(null);
      await mounted.cleanup();
    }
  });

  it("honors commit-only default action and feature_branch default-branch policy", async () => {
    writePrimaryEnvironmentDescriptor({
      environmentId: ENVIRONMENT_ID,
      label: "Local",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.9.0",
      capabilities: { repositoryIdentity: true },
    });
    setServerConfigSnapshot({
      availableEditors: ["cursor"],
      providers: [],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        sourceControlDefaultCommitAction: "commit",
        sourceControlDefaultBranchPushPolicy: "feature_branch",
      },
    } as unknown as ServerConfig);
    gitActionMock.runStackedAction.mockResolvedValue({
      action: "commit",
      branch: { status: "skipped_not_requested" },
      commit: { status: "created", commitSha: "1234567", subject: "Commit only" },
      push: { status: "skipped_not_requested" },
      pr: { status: "skipped_not_requested" },
      toast: { title: "Committed", description: "Commit only" },
    });

    const status = makeStatus({
      refName: "main",
      isDefaultRef: true,
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [{ path: "src/app.ts", insertions: 2, deletions: 0, worktreeStatus: "modified" }],
        insertions: 2,
        deletions: 0,
      },
    });
    const mounted = await renderPanel({ status });

    try {
      // Primary button switches to commit-only and runs `commit` directly.
      const primaryButton = page.getByRole("button", { name: "Generate & commit all" });
      await expect.element(primaryButton).toBeVisible();
      await primaryButton.click();
      await vi.waitFor(() => {
        expect(gitActionMock.runStackedAction).toHaveBeenCalledWith(
          expect.objectContaining({ action: "commit" }),
          expect.anything(),
        );
      });

      // Committing & pushing on the default branch auto-creates a feature branch without prompting.
      await page.getByRole("button", { name: "Source control actions" }).click();
      await page.getByRole("menuitem", { name: "Commit all & push" }).click();
      await vi.waitFor(() => {
        expect(gitActionMock.runStackedAction).toHaveBeenLastCalledWith(
          expect.objectContaining({
            action: "commit_push",
            featureBranch: true,
          }),
          expect.anything(),
        );
      });
    } finally {
      writePrimaryEnvironmentDescriptor(null);
      resetServerStateForTests();
      await mounted.cleanup();
    }
  });

  it("starts a review immediately when sourceControlReviewModelSelection matches a ready model", async () => {
    const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
    writePrimaryEnvironmentDescriptor({
      environmentId: ENVIRONMENT_ID,
      label: "Local",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.9.0",
      capabilities: {
        repositoryIdentity: true,
        multiProviderReview: true,
      },
    });
    setServerConfigSnapshot({
      availableEditors: ["cursor"],
      providers: [
        {
          instanceId: claudeInstanceId,
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-07-09T00:00:00.000Z",
          models: [
            {
              slug: "claude-sonnet-4-6",
              name: "Claude Sonnet 4.6",
              isCustom: false,
              capabilities: {},
            },
          ],
          slashCommands: [],
          skills: [],
        },
      ],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        sourceControlReviewModelSelection: {
          instanceId: claudeInstanceId,
          model: "claude-sonnet-4-6",
        },
      },
    } as unknown as ServerConfig);

    seedWorktreeThread(CWD);
    gitActionMock.startProviderReview.mockClear();
    const status = makeStatus({
      refName: "feature/review-default",
      isDefaultRef: false,
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [{ path: "src/app.ts", insertions: 2, deletions: 0, worktreeStatus: "modified" }],
        insertions: 2,
        deletions: 0,
      },
    });
    const mounted = await renderPanel({
      status,
      activeThreadRef: scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("source-control-live-thread")),
    });

    try {
      await page.getByRole("button", { name: "Source control actions" }).click();
      await expect
        .element(page.getByRole("menuitem", { name: "Review changes", exact: true }))
        .toBeVisible();
      await expect
        .element(page.getByRole("menuitem", { name: "Review changes with...", exact: true }))
        .toBeVisible();

      await page.getByRole("menuitem", { name: "Review changes", exact: true }).click();

      await vi.waitFor(() => {
        expect(gitActionMock.startProviderReview).toHaveBeenCalledWith(
          expect.objectContaining({
            cwd: CWD,
            modelSelection: expect.objectContaining({
              instanceId: claudeInstanceId,
              model: "claude-sonnet-4-6",
            }),
            runtimeMode: "approval-required",
            allowPromptFallback: true,
            bootstrap: expect.objectContaining({
              runtimeMode: "approval-required",
              interactionMode: "default",
            }),
          }),
        );
      });
    } finally {
      resetSeededThreads();
      writePrimaryEnvironmentDescriptor(null);
      resetServerStateForTests();
      await mounted.cleanup();
    }
  });

  it("honors per-project Source Control overrides and forwards projectId only when supported", async () => {
    const projectStrict = ProjectId.make("project-strict");
    writePrimaryEnvironmentDescriptor({
      environmentId: ENVIRONMENT_ID,
      label: "Local",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.9.0",
      capabilities: {
        repositoryIdentity: true,
        sourceControlProjectOverrides: true,
      },
    });
    setServerConfigSnapshot({
      availableEditors: ["cursor"],
      providers: [],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        sourceControlDefaultCommitAction: "commit_push",
        sourceControlDefaultBranchPushPolicy: "allow",
        sourceControlProjectOverrides: {
          [projectStrict]: {
            defaultCommitAction: "commit",
            defaultBranchPushPolicy: "feature_branch",
          },
        },
      },
    } as unknown as ServerConfig);
    gitActionMock.runStackedAction.mockResolvedValue({
      action: "commit",
      branch: { status: "skipped_not_requested" },
      commit: { status: "created", commitSha: "abc1234", subject: "Project override commit" },
      push: { status: "skipped_not_requested" },
      pr: { status: "skipped_not_requested" },
      toast: { title: "Committed", description: "Project override commit" },
    });

    const status = makeStatus({
      refName: "main",
      isDefaultRef: true,
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [{ path: "src/app.ts", insertions: 2, deletions: 0, worktreeStatus: "modified" }],
        insertions: 2,
        deletions: 0,
      },
    });
    const mounted = await renderPanel({
      status,
      target: {
        environmentId: ENVIRONMENT_ID,
        projectId: projectStrict,
        projectCwd: CWD,
        cwd: CWD,
        name: "strict-repo",
        environmentLabel: null,
        worktreePath: null,
        effectiveCwd: null,
      },
    });

    try {
      // Project override changes the primary button to commit-only and forwards `projectId`.
      const primaryButton = page.getByRole("button", { name: "Generate & commit all" });
      await expect.element(primaryButton).toBeVisible();
      await primaryButton.click();
      await vi.waitFor(() => {
        expect(gitActionMock.runStackedAction).toHaveBeenCalledWith(
          expect.objectContaining({
            action: "commit",
            projectId: projectStrict,
          }),
          expect.anything(),
        );
      });

      // Project override `feature_branch` pushes on a new feature branch without prompting.
      await page.getByRole("button", { name: "Source control actions" }).click();
      await page.getByRole("menuitem", { name: "Commit all & push" }).click();
      await vi.waitFor(() => {
        expect(gitActionMock.runStackedAction).toHaveBeenLastCalledWith(
          expect.objectContaining({
            action: "commit_push",
            featureBranch: true,
            projectId: projectStrict,
          }),
          expect.anything(),
        );
      });

      // When capability is absent (older server), `projectId` is NOT sent on the RPC payload.
      writePrimaryEnvironmentDescriptor({
        environmentId: ENVIRONMENT_ID,
        label: "Local",
        platform: { os: "darwin", arch: "arm64" },
        serverVersion: "0.8.0",
        capabilities: {
          repositoryIdentity: true,
        },
      });
      gitActionMock.runStackedAction.mockClear();
      await primaryButton.click();
      await vi.waitFor(() => {
        expect(gitActionMock.runStackedAction).toHaveBeenCalledTimes(1);
      });
      const legacyPayload = gitActionMock.runStackedAction.mock.calls[0]?.[0] as Record<
        string,
        unknown
      >;
      expect(legacyPayload?.projectId).toBeUndefined();
    } finally {
      writePrimaryEnvironmentDescriptor(null);
      resetServerStateForTests();
      await mounted.cleanup();
    }
  });

  it("adapts controls, pull flow, commit graph, and branch switching for Jujutsu repositories", async () => {
    writePrimaryEnvironmentDescriptor({
      environmentId: ENVIRONMENT_ID,
      label: "Local",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.9.0",
      capabilities: {
        repositoryIdentity: true,
        vcsJujutsu: true,
        gitCommitNoVerify: true,
        worktreeHandoff: true,
      },
    });
    const listStashes = vi.fn(async () => ({ stashes: [] }));
    const switchRef = vi.fn(
      async (input: { readonly refName: string }): Promise<VcsSwitchRefResult> => ({
        refName: input.refName,
      }),
    );
    const jjStatus: VcsStatusResult = makeStatus({
      vcsKind: "jj",
      jj: {
        changeId: "qpvuntsmwlqtqxzk",
        shortChangeId: "qpvuntsm",
        description: "WIP jj change",
        isEmpty: false,
        hasConflicts: false,
        workspaceName: "default",
        colocated: true,
        bookmarksOnWorkingCopy: [],
        bookmarksOnParent: ["feat/jj"],
      },
      refName: "feat/jj",
      hasUpstream: true,
      aheadCount: 0,
      behindCount: 2,
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [
          {
            path: "src/app.ts",
            indexStatus: null,
            worktreeStatus: "modified",
            insertions: 5,
            deletions: 1,
            stagedInsertions: 0,
            stagedDeletions: 0,
          },
        ],
        insertions: 5,
        deletions: 1,
      },
    });
    const jjGraph: VcsCommitGraphResult = {
      truncated: false,
      commits: [
        {
          sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          shortSha: "bbbbbbb",
          subject: "WIP jj change",
          authorName: "Will",
          committedAt: new Date(Date.now() - 60_000).toISOString(),
          parents: ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
          refs: [],
          changeId: "qpvuntsmwlqtqxzk",
          shortChangeId: "qpvuntsm",
          isWorkingCopy: true,
          isImmutable: false,
          isEmpty: false,
          hasConflict: false,
        },
        {
          sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          shortSha: "aaaaaaa",
          subject: "Conflicted base commit",
          authorName: "Will",
          committedAt: new Date(Date.now() - 3600_000).toISOString(),
          parents: [],
          refs: ["feat/jj", "main"],
          changeId: "mzvwutvlkqwtqrkk",
          shortChangeId: "mzvwutvl",
          isWorkingCopy: false,
          isImmutable: true,
          isEmpty: false,
          hasConflict: true,
        },
      ],
    };

    const mounted = await renderPanel({
      status: jjStatus,
      environmentApi: makeEnvironmentApi({
        vcs: {
          commitGraph: vi.fn(async () => jjGraph),
          listStashes,
          switchRef,
          listRefs: vi.fn(async () => ({
            refs: [
              { name: "feat/jj", current: true, isDefault: false, worktreePath: null },
              { name: "main", current: false, isDefault: true, worktreePath: null },
            ],
            isRepo: true,
            hasPrimaryRemote: true,
            nextCursor: null,
            totalCount: 2,
          })),
        },
      }),
    });

    try {
      // Header chip shows bookmark + short change id with jj marker.
      const headerChip = document.querySelector('[data-source-control-vcs="jj"]');
      expect(headerChip).not.toBeNull();
      expect(headerChip?.textContent).toContain("feat/jj");
      expect(headerChip?.textContent).toContain("qpvuntsm");

      // Staging controls and Staged Changes section are hidden on jj.
      await expect.element(page.getByText("Staged Changes")).not.toBeInTheDocument();
      await expect
        .element(page.getByRole("button", { name: "Stage all changes" }))
        .not.toBeInTheDocument();
      await expect
        .element(page.getByRole("button", { name: "Stage changes to src/app.ts" }))
        .not.toBeInTheDocument();
      expect(listStashes).not.toHaveBeenCalled();

      // Pull button is plain "Pull" (not "Stash & pull") even when dirty and behind.
      await expect.element(page.getByRole("button", { name: "Pull", exact: true })).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Stash & pull" }))
        .not.toBeInTheDocument();

      // Actions menu omits "Commit without hooks", "Stash changes...", and "View stashes".
      await page.getByRole("button", { name: "Source control actions" }).click();
      await expect.element(page.getByRole("menuitem", { name: "Commit changes" })).toBeVisible();
      await expect
        .element(page.getByRole("menuitem", { name: "Commit without hooks" }))
        .not.toBeInTheDocument();
      await expect
        .element(page.getByRole("menuitem", { name: "Stash changes..." }))
        .not.toBeInTheDocument();
      await expect
        .element(page.getByRole("menuitem", { name: /^View stashes/ }))
        .not.toBeInTheDocument();
      await userEvent.keyboard("{Escape}");

      // Commit graph renders change IDs, working-copy @ marker, and conflict indicator.
      await expect
        .element(page.getByRole("button", { name: /Change qpvuntsm \(@\): WIP jj change/ }))
        .toBeVisible();
      await expect
        .element(
          page.getByRole("button", {
            name: /Change mzvwutvl \(conflict\): Conflicted base commit/,
          }),
        )
        .toBeVisible();

      // Bookmark menu hides Worktree Handoff and allows dirty switch with a change-id toast.
      await page.getByRole("button", { name: "Bookmark: feat/jj" }).click();
      await expect
        .element(page.getByRole("menuitem", { name: "Create bookmark..." }))
        .toBeVisible();
      await expect
        .element(page.getByRole("menuitem", { name: "Move to new worktree..." }))
        .not.toBeInTheDocument();
      await page.getByRole("menuitem", { name: "Switch to" }).click();
      await page.getByRole("menuitem", { name: "main" }).click();
      await vi.waitFor(() => {
        expect(switchRef).toHaveBeenCalledWith(expect.objectContaining({ refName: "main" }));
      });
      await vi.waitFor(() => {
        expect(gitActionMock.toastAdd).toHaveBeenCalledWith(
          expect.objectContaining({
            title: "Switched to main",
            description: "Your previous edits remain on change qpvuntsm.",
          }),
        );
      });
    } finally {
      writePrimaryEnvironmentDescriptor(null);
      resetServerStateForTests();
      await mounted.cleanup();
    }
  });

  it("shows Jujutsu conflict banner, disables mutations, and warns before discarding added or renamed files", async () => {
    const jjConflictedStatus: VcsStatusResult = makeStatus({
      vcsKind: "jj",
      jj: {
        changeId: "qpvuntsmwlqtqxzk",
        shortChangeId: "qpvuntsm",
        description: "Merge main into feat/jj",
        isEmpty: false,
        hasConflicts: true,
        workspaceName: "default",
        colocated: true,
        bookmarksOnWorkingCopy: [],
        bookmarksOnParent: ["feat/jj"],
      },
      refName: "feat/jj",
      hasUpstream: true,
      aheadCount: 1,
      behindCount: 0,
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [
          {
            path: "src/auth.ts",
            indexStatus: null,
            worktreeStatus: "unmerged",
            insertions: 6,
            deletions: 2,
            stagedInsertions: 0,
            stagedDeletions: 0,
          },
          {
            path: "src/new-helper.ts",
            indexStatus: null,
            worktreeStatus: "added",
            insertions: 18,
            deletions: 0,
            stagedInsertions: 0,
            stagedDeletions: 0,
          },
          {
            path: "src/renamed.ts",
            originalPath: "src/old.ts",
            indexStatus: null,
            worktreeStatus: "renamed",
            insertions: 1,
            deletions: 1,
            stagedInsertions: 0,
            stagedDeletions: 0,
          },
        ],
        insertions: 25,
        deletions: 3,
      },
    });
    const mounted = await renderPanel({
      status: jjConflictedStatus,
      environmentApi: makeEnvironmentApi({
        vcs: {
          commitGraph: vi.fn(async () => ({
            truncated: false,
            commits: [
              {
                sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                shortSha: "bbbbbbb",
                subject: "Merge main into feat/jj",
                authorName: "Will",
                committedAt: new Date(Date.now() - 60_000).toISOString(),
                parents: ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
                refs: ["refs/remotes/gitlab/feat/jj", "refs/tags/v1.2.0"],
                changeId: "qpvuntsmwlqtqxzk",
                shortChangeId: "qpvuntsm",
                isWorkingCopy: true,
                isImmutable: false,
                isEmpty: false,
                hasConflict: true,
              },
            ],
          })),
        },
      }),
    });
    try {
      await expect
        .element(page.getByRole("button", { name: "Open diff for src/auth.ts" }))
        .toBeVisible();
      const warningBanner = document.querySelector<HTMLElement>(
        '[data-jj-conflict-warning="true"]',
      );
      expect(warningBanner?.textContent).toContain("1 file has unresolved conflicts");
      await expect
        .element(page.getByRole("button", { name: "Generate, commit & push" }))
        .toBeDisabled();

      // Discarding an added or renamed file on jj shows the "New files will be deleted." warning.
      await page.getByRole("button", { name: "Open diff for src/new-helper.ts" }).hover();
      await page.getByRole("button", { name: "Discard changes to src/new-helper.ts" }).click();
      await expect.element(page.getByText(/New files will be deleted\./)).toBeVisible();
      await userEvent.keyboard("{Escape}");

      await page.getByRole("button", { name: "Open diff for src/renamed.ts" }).hover();
      await page.getByRole("button", { name: "Discard changes to src/renamed.ts" }).click();
      await expect.element(page.getByText(/New files will be deleted\./)).toBeVisible();
      await userEvent.keyboard("{Escape}");
    } finally {
      await mounted.cleanup();
    }
  });
});
