import "../../index.css";

import { scopeThreadRef } from "@threadlines/client-runtime";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type CiJobLog,
  type CiRunDetail,
  type EnvironmentApi,
  type PullRequestActivity,
  type PullRequestComment,
  type PullRequestDetail,
  type PullRequestDiffResult,
  type PullRequestRef,
  type PullRequestReviewThread,
  type PullRequestSetFileViewedInput,
  type PullRequestSetFileViewedResult,
  type ScopedThreadRef,
} from "@threadlines/contracts";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import type { ReactNode } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { useComposerDraftStore } from "../../composerDraftStore";
import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import {
  receivePullRequestRecord,
  usePullRequestRecordsStore,
} from "../../environments/pullRequests/pullRequestRecordsStore";
import { useSavedEnvironmentRuntimeStore } from "../../environments/runtime/catalog";
import { PullRequestDetailPanel } from "./PullRequestDetailPanel";
import { ComposerPullRequestRow, type ComposerPullRequest } from "../chat/ComposerPullRequestRow";
import { pullRequestQueryKeys } from "../../lib/pullRequestsReactQuery";
import { pullRequestReviewKey, usePullRequestReviewStore } from "./pullRequestReviewStore";

const ENVIRONMENT_ID = EnvironmentId.make("pull-request-detail-test");
const PROJECT_ID = ProjectId.make("project-threadlines");
const REFERENCE: PullRequestRef = {
  projectId: PROJECT_ID,
  repository: "threadlines/threadlines",
  number: 42,
};

const PATCH = `diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,2 +1,3 @@
 const a = 1;
+const b = 2;
 export { a };
`;

/** What the GitHub provider reports it can do, as the detail carries it. */
const CAPABILITIES: PullRequestDetail["capabilities"] = {
  diff: true,
  comment: true,
  actions: [
    "merge",
    "close",
    "reopen",
    "ready",
    "draft",
    "update-branch",
    "rerun-failed-checks",
    "enable-auto-merge",
    "disable-auto-merge",
  ],
  mergeMethods: ["squash", "merge"],
  updateMethods: ["merge", "rebase"],
  reactions: true,
  review: {
    inlineComment: true,
    reply: true,
    resolve: true,
    verdicts: ["comment", "approve", "request-changes"],
  },
  reviewers: { request: true, listCandidates: true },
  edit: { pullRequest: true, comment: true },
};

const DETAIL: PullRequestDetail = {
  provider: "github",
  projectId: PROJECT_ID,
  projectTitle: "Threadlines",
  workspaceRoot: "/repo/threadlines",
  repository: "threadlines/threadlines",
  number: 42,
  title: "Read a pull request in the app",
  body: "Adds the detail surface.",
  url: "https://github.com/threadlines/threadlines/pull/42",
  author: { login: "ada", isBot: false, avatarUrl: null },
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 120,
  deletions: 8,
  changedFiles: 1,
  headBranch: "feature/pull-requests",
  baseBranch: "main",
  createdAt: "2026-09-01T10:00:00.000Z",
  updatedAt: "2026-09-01T12:00:00.000Z",
  mergedAt: null,
  closedAt: null,
  viewerIsAuthor: true,
  reviewers: [{ id: "grace", kind: "user", login: "grace", state: "pending", avatarUrl: null }],
  labels: [],
  checks: [
    { name: "build", status: "success", description: "Passed in 2m", url: null },
    { name: "lint", status: "failure", description: "2 errors", url: "https://ci.example/lint" },
  ],
  checksState: "failure",
  // The viewer's own pull request on a repository they cannot push to: theirs
  // to close and rewrite, nobody's to merge, and not theirs to review.
  viewer: { canWrite: false, canReview: false, canManage: true },
  mergeMethods: ["squash", "merge"],
  capabilities: CAPABILITIES,
  baseComparison: "up-to-date",
  behindBy: 0,
  autoMergeEnabled: false,
  isStacked: false,
  defaultBranch: "main",
};

const THREAD: PullRequestReviewThread = {
  id: "thread-1",
  path: "src/app.ts",
  line: 2,
  side: "right",
  isResolved: false,
  isOutdated: false,
  comments: [
    {
      id: "thread-comment-1",
      author: { login: "grace", isBot: false, avatarUrl: null },
      body: "Name this something else.",
      createdAt: "2026-09-01T11:30:00.000Z",
      url: null,
      reactions: [],
      viewerIsAuthor: false,
    },
  ],
};

async function renderComposerPullRequest(
  overrides: Partial<PullRequestDetail> = {},
  beforeWrite: () => Promise<void> = async () => {},
  /** What the route would say differently about this row, such as for a linked pull request. */
  row: Partial<ComposerPullRequest> = {},
) {
  let detail: PullRequestDetail = {
    ...DETAIL,
    viewer: { canWrite: true, canManage: true, canReview: false },
    mergeGate: "blocked",
    ...overrides,
  };
  const onOpen = vi.fn();
  const onAutoMergeChange = vi.fn();
  const runAction = vi.fn(async (input: { action: string }) => {
    await beforeWrite();
    detail = {
      ...detail,
      autoMergeEnabled: input.action === "enable-auto-merge",
      ...(detail.mergeQueue ? { mergeQueue: { position: null } } : {}),
    };
    return { state: detail.state, isDraft: detail.isDraft };
  });
  const readDetail = vi.fn(async () => detail);
  // The row reads the pull request itself, through the same API the app uses,
  // so a write's re-read sees what the write changed.
  __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, {
    pullRequests: { runAction, detail: readDetail },
  } as unknown as EnvironmentApi);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const queryKey = pullRequestQueryKeys.detail(ENVIRONMENT_ID, REFERENCE);
  queryClient.setQueryData(queryKey, detail);
  function Composer() {
    return (
      <ComposerPullRequestRow
        divided={false}
        pullRequest={{
          environmentId: ENVIRONMENT_ID,
          reference: REFERENCE,
          pullRequest: {
            ...DETAIL,
            autoMergeEnabled: false,
            settledAt: null,
            diffStat: null,
            observedAt: null,
          },
          pushedHead: null,
          projectTitle: DETAIL.projectTitle,
          onOpen,
          onDismiss: vi.fn(),
          autoFix: { checked: false, onChange: vi.fn() },
          autoMerge: null,
          onAutoMergeChange,
          threadHold: null,
          unpushedCommits: 0,
          wrapUpOnSettled: false,
          onWrapUpOnSettledChange: vi.fn(),
          ...row,
        }}
      />
    );
  }
  const router = createTestRouter(
    <QueryClientProvider client={queryClient}>
      <Composer />
    </QueryClientProvider>,
  );
  const screen = await render(<RouterProvider router={router} />);
  await page.getByRole("button", { name: "Checks", exact: true }).click();
  return {
    runAction,
    readDetail,
    onOpen,
    onAutoMergeChange,
    async cleanup() {
      await screen.unmount();
      queryClient.clear();
    },
  };
}

describe("Composer pull request merge controls", () => {
  afterEach(() => {
    __resetEnvironmentApiOverridesForTests();
    usePullRequestRecordsStore.setState({ byEnvironmentId: {} });
  });

  it.each([false, true])(
    "arms and cancels auto-merge with merge queue enabled: %s",
    async (queued) => {
      let finishWrite = () => {};
      const pending = new Promise<void>((resolve) => {
        finishWrite = resolve;
      });
      const rendered = await renderComposerPullRequest(
        queued ? { mergeQueue: { position: null }, mergeGate: "clear" } : {},
        () => pending,
      );
      try {
        const checkbox = page.getByRole("checkbox", { name: "Merge when checks pass" });
        await checkbox.click();
        await expect.element(checkbox).toBeChecked();
        await expect.element(checkbox).toBeDisabled();
        await expect.element(page.getByText(queued ? "Queuing…" : "Enabling…")).toBeVisible();
        finishWrite();
        await expect.element(checkbox).toBeEnabled();
        await expect.element(checkbox).toBeChecked();
        expect(page.getByText(queued ? "Queuing…" : "Enabling…").query()).toBeNull();
        expect(rendered.runAction).toHaveBeenLastCalledWith({
          ...REFERENCE,
          action: "enable-auto-merge",
          mergeMethod: "squash",
        });
        await checkbox.click();
        await expect.element(checkbox).not.toBeChecked();
        await expect.element(checkbox).toBeEnabled();
        expect(rendered.runAction).toHaveBeenLastCalledWith({
          ...REFERENCE,
          action: "disable-auto-merge",
        });
      } finally {
        finishWrite();
        await rendered.cleanup();
      }
    },
  );

  it("flips the checkbox at once even when a newer shared observation says auto-merge is off, and keeps pending state across closing the popover", async () => {
    let finishWrite = () => {};
    const pending = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    // A newer observation record from a background listing or lookup has
    // autoMergeEnabled: false. Clicking must still check immediately without
    // being reverted by the observation or firing a competing detail read.
    receivePullRequestRecord(ENVIRONMENT_ID, {
      provider: "github",
      repository: DETAIL.repository,
      number: DETAIL.number,
      sequence: 1,
      observedAt: "2026-09-01T12:05:00.000Z",
      title: DETAIL.title,
      url: DETAIL.url,
      headBranch: DETAIL.headBranch,
      state: "open",
      isDraft: false,
      autoMergeEnabled: false,
    });
    const rendered = await renderComposerPullRequest(
      {
        observedAt: "2026-09-01T12:00:00.000Z",
        mergeQueue: { position: null },
        mergeGate: "clear",
      },
      () => pending,
    );
    try {
      const readsBeforeClick = rendered.readDetail.mock.calls.length;
      const checkbox = page.getByRole("checkbox", { name: "Merge when checks pass" });
      await checkbox.click();
      await expect.element(checkbox).toBeChecked();
      await expect.element(checkbox).toBeDisabled();
      await expect.element(page.getByText("Queuing…")).toBeVisible();
      expect(rendered.readDetail).toHaveBeenCalledTimes(readsBeforeClick);

      // Closing and reopening the popover while the host is still working
      // keeps the pending state visible instead of losing track of the click.
      const trigger = page.getByRole("button", { name: "Checks", exact: true });
      await trigger.click();
      await trigger.click();
      await expect
        .element(page.getByRole("checkbox", { name: "Merge when checks pass" }))
        .toBeChecked();
      await expect.element(page.getByText("Queuing…")).toBeVisible();

      // Update the observation record as the server's post-write read would.
      receivePullRequestRecord(ENVIRONMENT_ID, {
        provider: "github",
        repository: DETAIL.repository,
        number: DETAIL.number,
        sequence: 2,
        observedAt: "2026-09-01T12:06:00.000Z",
        title: DETAIL.title,
        url: DETAIL.url,
        headBranch: DETAIL.headBranch,
        state: "open",
        isDraft: false,
        autoMergeEnabled: true,
      });
      finishWrite();
      await expect
        .element(page.getByRole("checkbox", { name: "Merge when checks pass" }))
        .toBeEnabled();
      await expect
        .element(page.getByRole("checkbox", { name: "Merge when checks pass" }))
        .toBeChecked();
      expect(page.getByText("Queuing…").query()).toBeNull();
    } finally {
      finishWrite();
      await rendered.cleanup();
    }
  });

  it("rolls back the checkmark and shows a refused request", async () => {
    const rendered = await renderComposerPullRequest({}, async () => {
      throw new Error("Auto-merge is not enabled for this repository");
    });
    try {
      const checkbox = page.getByRole("checkbox", { name: "Merge when checks pass" });
      await checkbox.click();
      await expect
        .element(page.getByRole("alert"))
        .toMatchTextContent("Auto-merge is not enabled for this repository");
      await expect.element(checkbox).not.toBeChecked();
      await expect.element(checkbox).toBeEnabled();
    } finally {
      await rendered.cleanup();
    }
  });

  it("hands a ready PR to the thread's own merge switch, not GitHub's", async () => {
    const rendered = await renderComposerPullRequest({
      mergeGate: "clear",
      checks: [{ name: "build", status: "success", description: "Passed in 2m", url: null }],
      checksState: "success",
    });
    try {
      await expect
        .element(page.getByText("Nothing left to wait for, so it merges right away"), {
          timeout: 5_000,
        })
        .toBeVisible();
      await page.getByRole("checkbox", { name: "Merge when checks pass" }).click();
      expect(rendered.onAutoMergeChange).toHaveBeenCalledWith("squash");
      // GitHub's own switch would merge on the spot rather than arm.
      expect(rendered.runAction).not.toHaveBeenCalled();
    } finally {
      await rendered.cleanup();
    }
  });

  it("points a failed check's wait at the fixing switch under it", async () => {
    // GitHub could not hold the merge, and a check failed: the merge waits
    // only for a fix, and the switch that asks for one is right below.
    const onFixChange = vi.fn();
    const rendered = await renderComposerPullRequest(
      {
        mergeGate: "clear",
        checks: [{ name: "build", status: "failure", description: "Failed in 2m", url: null }],
        checksState: "failure",
      },
      undefined,
      { autoFix: { checked: false, onChange: onFixChange } },
    );
    try {
      await expect
        .element(page.getByText("A check failed. Turn on fixing below to wait for a fix."))
        .toBeVisible();
      await page.getByRole("checkbox", { name: "Fix failing checks and review comments" }).click();
      expect(onFixChange).toHaveBeenCalledWith(true);
    } finally {
      await rendered.cleanup();
    }
  });

  it("leaves a queue after GitHub has dropped the auto-merge instruction", async () => {
    const rendered = await renderComposerPullRequest({
      mergeQueue: { position: 2 },
      autoMergeEnabled: false,
    });
    try {
      await page.getByRole("button", { name: "Leave queue" }).click();
      await expect
        .element(page.getByRole("checkbox", { name: "Merge when checks pass" }))
        .not.toBeChecked();
      expect(rendered.runAction).toHaveBeenCalledWith({
        ...REFERENCE,
        action: "disable-auto-merge",
      });
    } finally {
      await rendered.cleanup();
    }
  });

  it("says what failed in the merge queue, and queues it again from the same popover", async () => {
    const rendered = await renderComposerPullRequest({
      mergeGate: "clear",
      checks: [{ name: "build", status: "success", description: null, url: null }],
      checksState: "success",
      mergeQueue: {
        position: null,
        removal: {
          id: "RFMQE_1",
          removedAt: "2026-09-22T23:16:04Z",
          failedChecks: [
            {
              name: "Browser Test",
              status: "failure",
              description: null,
              url: "https://github.com/acme/widgets/actions/runs/1/job/2",
            },
          ],
        },
      },
    });
    try {
      const chip = page.getByRole("button", { name: "Checks", exact: true });
      // The pull request's own checks are green; the chip says what they cannot.
      await expect.element(chip, { timeout: 5_000 }).toMatchTextContent("Queue failed");
      await expect
        .element(page.getByText("Failed in the merge queue"), { timeout: 5_000 })
        .toBeVisible();
      await expect
        .element(page.getByRole("link", { name: "Open Browser Test in browser" }), {
          timeout: 5_000,
        })
        .toHaveAttribute("href", "https://github.com/acme/widgets/actions/runs/1/job/2");

      await page.getByRole("checkbox", { name: "Merge when checks pass" }).click();
      expect(rendered.runAction).toHaveBeenLastCalledWith({
        ...REFERENCE,
        action: "enable-auto-merge",
        mergeMethod: "squash",
      });
      // Armed again, it is on its way back, and the chip goes back to the checks.
      await expect.element(chip, { timeout: 5_000 }).toMatchTextContent("CI");
    } finally {
      await rendered.cleanup();
    }
  });

  /** What was read before the push: the previous commit, all green. */
  const BEFORE_PUSH: PullRequestDetail = {
    ...DETAIL,
    headSha: "4f1c2d9",
    checks: [{ name: "build", status: "success", description: null, url: null }],
    checksState: "success",
  };
  /** The host once it has the pushed commit, whose checks have just started. */
  const AFTER_PUSH: PullRequestDetail = {
    ...BEFORE_PUSH,
    headSha: "c3d4e5f",
    checks: [{ name: "build", status: "pending", description: null, url: null }],
    checksState: "pending",
  };

  /** The thread's own row, its checkout having pushed `pushedHead` (by default, since the last read). */
  async function renderPushedRow(queryClient: QueryClient, pushedHead = "c3d4e5f") {
    const router = createTestRouter(
      <QueryClientProvider client={queryClient}>
        <ComposerPullRequestRow
          divided={false}
          pullRequest={{
            environmentId: ENVIRONMENT_ID,
            reference: REFERENCE,
            pullRequest: {
              ...DETAIL,
              autoMergeEnabled: false,
              settledAt: null,
              diffStat: null,
              observedAt: null,
            },
            pushedHead,
            projectTitle: DETAIL.projectTitle,
            onOpen: vi.fn(),
            onDismiss: vi.fn(),
            autoFix: { checked: false, onChange: vi.fn() },
            autoMerge: null,
            onAutoMergeChange: vi.fn(),
            threadHold: null,
            unpushedCommits: 0,
            wrapUpOnSettled: false,
            onWrapUpOnSettledChange: vi.fn(),
          }}
        />
      </QueryClientProvider>,
    );
    const screen = await render(<RouterProvider router={router} />);
    await page.getByRole("button", { name: "Checks", exact: true }).click();
    return screen;
  }

  it("waits for the host to see a push instead of showing the last commit's checks", async () => {
    let hostCaughtUp = () => {};
    const caughtUp = new Promise<void>((resolve) => {
      hostCaughtUp = resolve;
    });
    const readDetail = vi.fn(async () => {
      await caughtUp;
      return AFTER_PUSH;
    });
    __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, {
      pullRequests: { detail: readDetail },
    } as unknown as EnvironmentApi);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(pullRequestQueryKeys.detail(ENVIRONMENT_ID, REFERENCE), BEFORE_PUSH);
    const screen = await renderPushedRow(queryClient);
    try {
      await expect
        .element(page.getByText("Waiting for GitHub to see the latest push"), { timeout: 5_000 })
        .toBeVisible();
      expect(page.getByText("Passed").query()).toBeNull();
      // The read past the server's cache names the commit it is waiting for.
      await vi.waitFor(() =>
        expect(readDetail).toHaveBeenCalledWith(
          expect.objectContaining({ number: REFERENCE.number, expectedHeadSha: "c3d4e5f" }),
        ),
      );

      hostCaughtUp();
      await expect.element(page.getByText("In progress"), { timeout: 5_000 }).toBeVisible();
      expect(page.getByText("Waiting for GitHub to see the latest push").query()).toBeNull();
    } finally {
      await screen.unmount();
      queryClient.clear();
    }
  });

  it("says a remembered result is being read again, and when that read fails", async () => {
    let failRead = () => {};
    const readFails = new Promise<never>((_resolve, reject) => {
      failRead = () => reject(new Error("gh: network unreachable"));
    });
    __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, {
      pullRequests: { detail: () => readFails },
    } as unknown as EnvironmentApi);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // Read a minute before the thread was opened again.
    queryClient.setQueryData(pullRequestQueryKeys.detail(ENVIRONMENT_ID, REFERENCE), BEFORE_PUSH, {
      updatedAt: Date.now() - 60_000,
    });
    const screen = await renderPushedRow(queryClient, "4f1c2d9");
    try {
      await expect.element(page.getByText("Refreshing…"), { timeout: 5_000 }).toBeVisible();
      await expect.element(page.getByText("Passed")).toBeVisible();

      failRead();
      await expect
        .element(page.getByText("Couldn't refresh. Showing the last result."), { timeout: 5_000 })
        .toBeVisible();
      await expect.element(page.getByText("Passed")).toBeVisible();
      expect(page.getByText("Refreshing…").query()).toBeNull();
    } finally {
      await screen.unmount();
      queryClient.clear();
    }
  });

  it("does not pass a remembered result off as current while offline", async () => {
    const readDetail = vi.fn(async () => BEFORE_PUSH);
    __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, {
      pullRequests: { detail: readDetail },
    } as unknown as EnvironmentApi);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(pullRequestQueryKeys.detail(ENVIRONMENT_ID, REFERENCE), BEFORE_PUSH, {
      updatedAt: Date.now() - 60_000,
    });
    // The re-read is held back until the network returns, not attempted.
    onlineManager.setOnline(false);
    const screen = await renderPushedRow(queryClient, "4f1c2d9");
    try {
      await expect
        .element(page.getByText("Couldn't refresh. Showing the last result."), { timeout: 5_000 })
        .toBeVisible();
      expect(readDetail).not.toHaveBeenCalled();
    } finally {
      onlineManager.setOnline(true);
      await screen.unmount();
      queryClient.clear();
    }
  });

  it("does not spend its follow-up on a read sent before the push", async () => {
    const readDetail = vi.fn(async () => AFTER_PUSH);
    __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, {
      pullRequests: { detail: readDetail },
    } as unknown as EnvironmentApi);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const queryKey = pullRequestQueryKeys.detail(ENVIRONMENT_ID, REFERENCE);
    // A minute-old read, and a poll still out from before the push that will
    // answer with the old commit.
    queryClient.setQueryData(queryKey, BEFORE_PUSH, { updatedAt: Date.now() - 60_000 });
    let answerStaleRead = () => {};
    const staleRead = new Promise<PullRequestDetail>((resolve) => {
      answerStaleRead = () => resolve(BEFORE_PUSH);
    });
    void queryClient.fetchQuery({ queryKey, queryFn: () => staleRead, staleTime: 0 });
    const screen = await renderPushedRow(queryClient);
    try {
      await expect
        .element(page.getByText("Waiting for GitHub to see the latest push"), { timeout: 5_000 })
        .toBeVisible();
      expect(readDetail).not.toHaveBeenCalled();

      answerStaleRead();
      await expect.element(page.getByText("In progress"), { timeout: 5_000 }).toBeVisible();
      expect(readDetail).toHaveBeenCalledWith(
        expect.objectContaining({ expectedHeadSha: "c3d4e5f" }),
      );
    } finally {
      await screen.unmount();
      queryClient.clear();
    }
  });
});

describe("Composer pull request row", () => {
  afterEach(() => __resetEnvironmentApiOverridesForTests());

  it("keeps the chip and the close button inside a narrow composer", async () => {
    const merged: PullRequestDetail = {
      ...DETAIL,
      state: "merged",
      mergedAt: "2026-09-02T10:00:00.000Z",
      additions: 10337,
      deletions: 158,
    };
    __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, {
      pullRequests: { detail: async () => merged },
    } as unknown as EnvironmentApi);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(pullRequestQueryKeys.detail(ENVIRONMENT_ID, REFERENCE), merged);
    // Sized the way the composer's dock is: its width never comes from the row.
    const host = document.createElement("div");
    host.style.width = "640px";
    host.style.contain = "inline-size";
    document.body.append(host);
    const router = createTestRouter(
      <QueryClientProvider client={queryClient}>
        <ComposerPullRequestRow
          divided={false}
          pullRequest={{
            environmentId: ENVIRONMENT_ID,
            reference: REFERENCE,
            pullRequest: {
              ...merged,
              autoMergeEnabled: false,
              settledAt: merged.mergedAt,
              diffStat: { additions: merged.additions, deletions: merged.deletions },
              observedAt: null,
            },
            pushedHead: null,
            projectTitle: merged.projectTitle,
            onOpen: vi.fn(),
            onDismiss: vi.fn(),
            autoFix: { checked: true, onChange: vi.fn() },
            autoMerge: null,
            onAutoMergeChange: vi.fn(),
            threadHold: null,
            unpushedCommits: 0,
            wrapUpOnSettled: false,
            onWrapUpOnSettledChange: vi.fn(),
          }}
        />
      </QueryClientProvider>,
    );
    const screen = await render(<RouterProvider router={router} />, { container: host });
    try {
      const close = page.getByRole("button", { name: "Hide pull request #42 from the composer" });
      await expect.element(close).toBeVisible();
      const rowElement = host.querySelector<HTMLElement>("[data-composer-pull-request-row]")!;
      const title = page.getByText("Threadlines", { exact: true });
      const diffStat = page.getByText("+10337");
      /** Whether the whole element is on screen, end to end, inside the row. */
      const shown = (element: Element) => {
        const box = element.getBoundingClientRect();
        const row = rowElement.getBoundingClientRect();
        const middle = box.top + box.height / 2;
        return (
          box.width > 0 &&
          box.left >= row.left &&
          box.right <= row.right &&
          // Hit-testing respects clipping, so a clipped end is not drawn.
          [box.left + 1, box.right - 1].every((x) => {
            const hit = document.elementFromPoint(x, middle);
            return hit !== null && element.contains(hit);
          })
        );
      };

      // With room, the row says everything.
      expect(shown(title.element())).toBe(true);
      expect(shown(diffStat.element())).toBe(true);
      expect(shown(page.getByText("feature/pull-requests").element())).toBe(true);

      // Narrow, the project and the count step out, and nothing is drawn past the edge.
      host.style.width = "260px";
      expect(shown(title.element())).toBe(false);
      expect(shown(diffStat.element())).toBe(false);
      expect(rowElement.scrollWidth).toBeLessThanOrEqual(rowElement.clientWidth);
      expect(shown(close.element())).toBe(true);
      expect(shown(page.getByText("Merged", { exact: true }).element())).toBe(true);
      expect(shown(page.getByRole("button", { name: "Open pull request #42" }).element())).toBe(
        true,
      );
    } finally {
      await screen.unmount();
      queryClient.clear();
      host.remove();
    }
  });
});

function makeComment(id: string, createdAt: string, body = `body ${id}`): PullRequestComment {
  return {
    id,
    kind: "issue-comment",
    author: { login: "grace", isBot: false, avatarUrl: null },
    body,
    createdAt,
    url: null,
    reviewState: null,
    reactions: [],
    viewerIsAuthor: false,
  };
}

const ACTIVITY: PullRequestActivity = {
  comments: [makeComment("comment-1", "2026-09-01T11:00:00.000Z", "Looks good to me.")],
  commits: [],
  reviewThreads: [THREAD],
  reactions: [],
};

function createTestRouter(children: ReactNode) {
  const rootRoute = createRootRoute({ component: () => children });
  const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/" });
  return createRouter({
    routeTree: rootRoute.addChildren([indexRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
}

async function renderPanel(
  options: {
    readonly detail?: Partial<PullRequestDetail>;
    readonly activity?: Partial<PullRequestActivity>;
    /** Makes the conversation read fail, which the meta rows answer for. */
    readonly activityFails?: boolean;
    readonly diff?: Partial<PullRequestDiffResult>;
    readonly setFileViewed?: (
      input: PullRequestSetFileViewedInput,
    ) => Promise<PullRequestSetFileViewedResult>;
    readonly composerTarget?: ScopedThreadRef;
    readonly ci?: Partial<EnvironmentApi["ci"]>;
  } = {},
) {
  const comment = vi.fn(async () => ({ url: null }));
  const runAction = vi.fn(async () => ({ state: "merged" as const, isDraft: false }));
  const submitReview = vi.fn(async () => ({ url: null }));
  const setThreadResolution = vi.fn(async () => undefined);
  const requestReviewers = vi.fn(async () => undefined);
  const readDiff = vi.fn(async (): Promise<PullRequestDiffResult> => ({
    patch: PATCH,
    truncated: false,
    ...options.diff,
  }));
  const setFileViewed = vi.fn(
    options.setFileViewed ??
      (async (input: PullRequestSetFileViewedInput): Promise<PullRequestSetFileViewedResult> => ({
        path: input.path,
        state: input.viewed ? "viewed" : "unviewed",
        source: options.diff?.viewedStateSource ?? "host",
      })),
  );
  __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, {
    ci: options.ci ?? {},
    pullRequests: {
      detail: vi.fn(async () => ({ ...DETAIL, ...options.detail })),
      activity: vi.fn(async () => {
        if (options.activityFails) {
          throw new Error("the host said no");
        }
        return { ...ACTIVITY, ...options.activity };
      }),
      diff: readDiff,
      setFileViewed,
      comment,
      runAction,
      submitReview,
      setThreadResolution,
      replyToThread: vi.fn(async () => undefined),
      setReaction: vi.fn(async () => undefined),
      update: vi.fn(async () => undefined),
      updateComment: vi.fn(async () => undefined),
      reviewerCandidates: vi.fn(async () => ({
        candidates: [
          {
            id: "grace",
            kind: "user" as const,
            login: "grace",
            name: "Grace H",
            avatarUrl: null,
            requested: false,
          },
        ],
      })),
      requestReviewers,
    },
  } as unknown as EnvironmentApi);

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const host = document.createElement("div");
  host.style.width = "720px";
  host.style.height = "800px";
  document.body.append(host);

  const router = createTestRouter(
    <QueryClientProvider client={queryClient}>
      <PullRequestDetailPanel
        environmentId={ENVIRONMENT_ID}
        reference={REFERENCE}
        context={options.composerTarget ? "thread" : "page"}
        {...(options.composerTarget ? { composerTarget: options.composerTarget } : {})}
      />
    </QueryClientProvider>,
  );
  const screen = await render(<RouterProvider router={router} />, { container: host });

  return {
    comment,
    runAction,
    submitReview,
    setThreadResolution,
    requestReviewers,
    readDiff,
    setFileViewed,
    queryClient,
    async cleanup() {
      await screen.unmount();
      queryClient.clear();
      host.remove();
    },
  };
}

describe("PullRequestDetailPanel", () => {
  afterEach(() => {
    __resetEnvironmentApiOverridesForTests();
    usePullRequestReviewStore.setState({
      comments: {},
      summaries: {},
      submittingCounts: {},
      commentDrafts: {},
      commentVerdicts: {},
      commentSubmittingCounts: {},
      commentErrors: {},
    });
    // The merge dialog remembers this per computer, so one test's tick would
    // otherwise be the next one's default.
    window.localStorage.removeItem(`threadlines:pull-requests:delete-branch:v1:${ENVIRONMENT_ID}`);
    window.localStorage.removeItem(
      "threadlines:pull-requests:merge-method:v1:github:threadlines/threadlines",
    );
  });

  it("renders the header, the checks that need attention, and the conversation", async () => {
    const rendered = await renderPanel();

    await expect.element(page.getByText("Read a pull request in the app")).toBeVisible();
    await expect.element(page.getByText("feature/pull-requests")).toBeVisible();
    // A failing check earns a row; a green one is only counted until asked for.
    await expect.element(page.getByText("1 failing, 1 passed")).toBeVisible();
    await expect.element(page.getByText("lint")).toBeVisible();
    expect(page.getByText("build").elements()).toHaveLength(0);
    await userEvent.click(page.getByRole("button", { name: "Show all 2" }));
    await expect.element(page.getByText("build")).toBeVisible();
    await expect.element(page.getByText("Looks good to me.")).toBeVisible();

    await rendered.cleanup();
  });

  function connectWithCi() {
    useSavedEnvironmentRuntimeStore.getState().patch(ENVIRONMENT_ID, {
      connectionState: "connected",
      descriptor: {
        environmentId: ENVIRONMENT_ID,
        label: "This Mac",
        platform: { os: "darwin", arch: "arm64" },
        serverVersion: "0.0.0-test",
        capabilities: { repositoryIdentity: true, pullRequests: true, ci: true },
      },
    });
  }

  it("opens a failed Actions check on its step and log, in place", async () => {
    connectWithCi();
    const finished = {
      status: "failure" as const,
      startedAt: "2026-09-01T11:00:00Z",
      completedAt: "2026-09-01T11:02:00Z",
    };
    const readRun = vi.fn(async (): Promise<CiRunDetail> => ({
      access: { canWrite: true, canAdminister: true, defaultBranch: "main" },
      run: {
        id: "123",
        attempt: 1,
        number: 9,
        title: "Read a pull request in the app",
        workflowId: "7",
        workflowName: "CI",
        workflowPath: ".github/workflows/ci.yml",
        event: "pull_request",
        kind: "pull-request",
        branch: "feature/pull-requests",
        commitSha: "abc",
        actor: null,
        pullRequestNumber: 42,
        createdAt: finished.startedAt,
        updatedAt: finished.completedAt,
        url: "https://github.com/threadlines/threadlines/actions/runs/123",
        status: finished.status,
        startedAt: finished.startedAt,
      },
      jobs: [
        {
          id: "456",
          name: "lint",
          url: null,
          ...finished,
          steps: [{ number: 4, name: "Run the linter", ...finished }],
        },
      ],
      readAt: "2026-09-01T12:00:00Z",
    }));
    const readLog = vi.fn(async (): Promise<CiJobLog> => ({
      lines: [{ text: "app.ts:3 <b>unused</b> variable", level: "error" }],
      omitted: 0,
    }));
    const rendered = await renderPanel({
      ci: { run: readRun, jobLog: readLog },
      detail: {
        host: "github.com",
        checks: [
          {
            name: "lint",
            status: "failure",
            description: null,
            url: "https://github.com/threadlines/threadlines/actions/runs/123/job/456?pr=42",
          },
          { name: "preview", status: "failure", description: null, url: "https://ci.example/9" },
        ],
      },
    });
    try {
      const check = page.getByTestId("pull-request-check-steps");
      await expect.element(check).toMatchTextContent(/lint/u);
      // The other host's check has no steps to open, only its link.
      expect(check.elements()).toHaveLength(1);
      expect(readRun).not.toHaveBeenCalled();

      await userEvent.click(check);
      await expect.element(page.getByText("Run the linter")).toBeVisible();
      await expect.element(page.getByText("app.ts:3 <b>unused</b> variable")).toBeVisible();
      expect(readLog).toHaveBeenCalledWith(
        expect.objectContaining({
          repository: "threadlines/threadlines",
          runId: "123",
          jobId: "456",
          stepNumber: 4,
        }),
      );

      await userEvent.click(check);
      expect(page.getByText("Run the linter").elements()).toHaveLength(0);
    } finally {
      await rendered.cleanup();
      useSavedEnvironmentRuntimeStore.getState().clear(ENVIRONMENT_ID);
    }
  });

  it("opens a check on its run's jobs or its own, and one the server can't place on its host", async () => {
    connectWithCi();
    const readRun = vi.fn(async (): Promise<CiRunDetail> => ({
      access: { canWrite: true, canAdminister: false, defaultBranch: "main" },
      run: {
        id: "42",
        attempt: 1,
        number: 7,
        title: "Read a pull request in the app",
        workflowId: "7",
        workflowName: "CI",
        workflowPath: null,
        event: "pull_request",
        kind: "pull-request",
        status: "success",
        branch: "feature/pull-requests",
        commitSha: "abc",
        actor: null,
        pullRequestNumber: 42,
        createdAt: "2026-09-01T11:00:00Z",
        startedAt: "2026-09-01T11:00:00Z",
        updatedAt: "2026-09-01T11:02:00Z",
        url: "https://git.example/acme/app/actions/runs/7",
      },
      jobs: ["Unit tests", "Typecheck"].map((name, index) => ({
        id: String(index + 1),
        name,
        status: "success",
        startedAt: null,
        completedAt: null,
        url: null,
        steps: [
          {
            number: 1,
            name: `Run ${name.toLowerCase()}`,
            status: "success",
            startedAt: null,
            completedAt: null,
          },
        ],
      })),
      readAt: "2026-09-01T12:00:00Z",
    }));
    const rendered = await renderPanel({
      ci: { run: readRun },
      detail: {
        provider: "gitea",
        host: "git.example",
        checks: [
          {
            name: "lint",
            status: "failure",
            description: null,
            url: "https://git.example/acme/app/actions/runs/123/jobs/4",
          },
          {
            name: "CI",
            status: "failure",
            description: null,
            url: "https://git.example/acme/app/actions/runs/7",
            ci: { runId: "42", jobId: null },
          },
          {
            name: "CI / Typecheck (pull_request)",
            status: "failure",
            description: null,
            url: "https://git.example/acme/app/actions/runs/7/jobs/1",
            ci: { runId: "42", jobId: null },
          },
        ],
      },
    });
    try {
      await expect.element(page.getByRole("button", { name: "Open lint" })).toBeVisible();
      const checks = page.getByTestId("pull-request-check-steps");
      expect(checks.elements()).toHaveLength(2);
      // One named after a job opens on that job's steps.
      await userEvent.click(checks.nth(1));
      await expect.element(page.getByText("Run typecheck")).toBeVisible();
      expect(page.getByText("Unit tests").elements()).toHaveLength(0);
      await userEvent.click(checks.nth(0));
      await expect.element(page.getByText("Unit tests")).toBeVisible();
      await expect.element(page.getByText("Typecheck", { exact: true })).toBeVisible();
      expect(readRun).toHaveBeenCalledWith(
        expect.objectContaining({ host: "git.example", runId: "42" }),
      );
    } finally {
      await rendered.cleanup();
      useSavedEnvironmentRuntimeStore.getState().clear(ENVIRONMENT_ID);
    }
  });

  it("renders the patch's files under the Code tab", async () => {
    const rendered = await renderPanel();

    await expect.element(page.getByText("Read a pull request in the app")).toBeVisible();
    await userEvent.click(page.getByRole("tab", { name: /Code/ }));

    await expect.element(page.getByTitle("src/app.ts")).toBeVisible();

    await rendered.cleanup();
  });

  it("drops the Code tab and the comment box on a host that has neither", async () => {
    const rendered = await renderPanel({
      detail: {
        provider: "azure-devops",
        capabilities: {
          ...CAPABILITIES,
          diff: false,
          comment: false,
          review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
        },
      },
    });

    await expect.element(page.getByText("Read a pull request in the app")).toBeVisible();
    await expect.element(page.getByRole("tab", { name: "Summary" })).toBeVisible();
    expect(page.getByRole("tab", { name: /Code/ }).elements()).toHaveLength(0);
    expect(page.getByTestId("pull-request-comment-input").elements()).toHaveLength(0);

    await rendered.cleanup();
  });

  it("posts a comment and clears the box", async () => {
    const rendered = await renderPanel();

    const box = page.getByTestId("pull-request-comment-input");
    await expect.element(box).toBeVisible();
    await userEvent.fill(box, "Shipping this.");
    // Exactly "Comment": the Summary now also carries a "1 comment" button
    // that jumps to the conversation, and a substring match takes both.
    await userEvent.click(page.getByRole("button", { name: "Comment", exact: true }));

    await vi.waitFor(() => {
      expect(rendered.comment).toHaveBeenCalledWith({ ...REFERENCE, body: "Shipping this." });
    });
    await expect.element(box).toHaveValue("");

    await rendered.cleanup();
  });

  it("offers an author without push access only what the host lets them do", async () => {
    const rendered = await renderPanel();

    await expect.element(page.getByText("Read a pull request in the app")).toBeVisible();
    // Landing the branch needs push access; closing your own pull request and
    // rewriting its words do not.
    expect(page.getByTestId("pull-request-merge").elements()).toHaveLength(0);
    await expect.element(page.getByRole("button", { name: "Close", exact: true })).toBeVisible();
    expect(page.getByTestId("pull-request-edit-title").elements()).toHaveLength(1);
    // No review verdicts either, because a host refuses a self-approval.
    expect(page.getByTestId("pull-request-verdict-approve").elements()).toHaveLength(0);

    await rendered.cleanup();
  });

  it("confirms a merge by name and method before running it", async () => {
    const rendered = await renderPanel({
      detail: { viewer: { canWrite: true, canReview: false, canManage: true } },
    });

    await userEvent.click(page.getByTestId("pull-request-merge"));
    const dialog = page.getByRole("alertdialog");
    await expect.element(dialog.getByText("Merge #42 into main?")).toBeVisible();
    await expect.element(dialog.getByText("Squash and merge.")).toBeVisible();

    await userEvent.click(dialog.getByRole("button", { name: "Merge" }));

    await vi.waitFor(() => {
      expect(rendered.runAction).toHaveBeenCalledWith({
        ...REFERENCE,
        action: "merge",
        mergeMethod: "squash",
      });
    });

    await rendered.cleanup();
  });

  it("keeps interactive write controls usable when the host reports unknown write access", async () => {
    const rendered = await renderPanel({
      detail: {
        provider: "bitbucket",
        viewerIsAuthor: false,
        viewer: {
          canWrite: false,
          writeAccess: "unknown",
          canReview: true,
          canManage: false,
        },
      },
    });

    await expect.element(page.getByTestId("pull-request-merge")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Close" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Edit title" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Edit description" })).toBeVisible();
    await expect.element(page.getByTestId("pull-request-request-reviewers")).toBeVisible();

    await rendered.cleanup();
  });

  it("switches the submit control to the chosen verdict and submits a review", async () => {
    const rendered = await renderPanel({
      detail: {
        viewerIsAuthor: false,
        viewer: { canWrite: false, canReview: true, canManage: false },
      },
    });

    const submit = page.getByTestId("pull-request-comment-submit");
    await expect.element(submit).toMatchTextContent("Comment");

    await userEvent.click(page.getByTestId("pull-request-verdict-request-changes"));
    await expect.element(submit).toMatchTextContent("Request changes");

    await userEvent.fill(page.getByTestId("pull-request-comment-input"), "Please rename this.");
    await userEvent.click(submit);

    await vi.waitFor(() => {
      expect(rendered.submitReview).toHaveBeenCalledWith({
        ...REFERENCE,
        verdict: "request-changes",
        body: "Please rename this.",
        comments: [],
      });
    });

    await rendered.cleanup();
  });

  it("hands a comment to the thread's composer as a quoted prompt", async () => {
    const composerTarget = scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("thread-handoff-test"));
    const rendered = await renderPanel({ composerTarget });

    await userEvent.click(page.getByRole("button", { name: "Send to thread" }));

    await vi.waitFor(() => {
      expect(useComposerDraftStore.getState().getComposerDraft(composerTarget)?.prompt).toBe(
        "Address this review comment on pull request #42.\n\nReview comment by grace:\n> Looks good to me.",
      );
    });
    // The comment is grace's, not the user's.
    expect(
      useComposerDraftStore
        .getState()
        .getComposerDraft(composerTarget)
        ?.pastedTexts?.map((paste) => paste.trim()),
    ).toEqual(["Review comment by grace:\n> Looks good to me."]);

    useComposerDraftStore.getState().setPrompt(composerTarget, "");
    await rendered.cleanup();
  });

  it("hands a finding to the composer, then puts the next hand-off in its place", async () => {
    const composerTarget = scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("thread-fix-test"));
    const rendered = await renderPanel({ composerTarget });
    const prompt = () =>
      useComposerDraftStore.getState().getComposerDraft(composerTarget)?.prompt ?? "";

    await expect.element(page.getByText("Read a pull request in the app")).toBeVisible();
    await userEvent.click(page.getByRole("tab", { name: /Code/ }));
    await userEvent.click(page.getByTestId("pull-request-fix-thread"));

    await vi.waitFor(() => {
      expect(prompt()).toContain(
        "Fix the review finding below on branch feature/pull-requests of PR #42",
      );
      expect(prompt()).toContain("> Name this something else.");
    });

    await userEvent.click(page.getByRole("button", { name: "More pull request actions" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Explain this pull request" }));

    // The second hand-off takes the first one's place rather than stacking.
    await vi.waitFor(() => {
      expect(prompt()).toContain("Explain PR #42");
      expect(prompt()).not.toContain("Fix the review finding");
    });

    useComposerDraftStore.getState().setPrompt(composerTarget, "");
    await rendered.cleanup();
  });

  it("pins a conversation to its line in the diff and resolves it", async () => {
    const rendered = await renderPanel();

    await expect.element(page.getByText("Read a pull request in the app")).toBeVisible();
    await userEvent.click(page.getByRole("tab", { name: /Code/ }));

    await expect.element(page.getByText("Name this something else.")).toBeVisible();
    await userEvent.click(page.getByTestId("pull-request-thread-resolve"));

    await vi.waitFor(() => {
      expect(rendered.setThreadResolution).toHaveBeenCalledWith({
        ...REFERENCE,
        threadId: "thread-1",
        resolved: true,
      });
    });

    await rendered.cleanup();
  });

  it("sends the review the bar is holding, comments and all", async () => {
    const rendered = await renderPanel({
      detail: {
        viewerIsAuthor: false,
        viewer: { canWrite: false, canReview: true, canManage: false },
      },
    });
    usePullRequestReviewStore
      .getState()
      .addComment(pullRequestReviewKey(ENVIRONMENT_ID, REFERENCE), {
        id: "pending-1",
        path: "src/app.ts",
        position: { kind: "added", newLine: 2 },
        body: "Name this something else.",
      });

    await userEvent.click(page.getByRole("tab", { name: /Code/ }));

    await expect
      .element(page.getByTestId("pull-request-review-bar-count"))
      .toMatchTextContent("1 comment");
    await userEvent.click(page.getByTestId("pull-request-review-bar-approve"));

    await vi.waitFor(() => {
      expect(rendered.submitReview).toHaveBeenCalledWith({
        ...REFERENCE,
        verdict: "approve",
        body: "",
        comments: [
          {
            id: "pending-1",
            path: "src/app.ts",
            position: { kind: "added", newLine: 2 },
            body: "Name this something else.",
          },
        ],
      });
    });

    await rendered.cleanup();
  });

  it("folds a run of comments on the Timeline into one group", async () => {
    const rendered = await renderPanel({
      activity: {
        comments: [
          makeComment("c1", "2026-09-01T11:00:00.000Z"),
          makeComment("c2", "2026-09-01T11:05:00.000Z"),
          makeComment("c3", "2026-09-01T11:10:00.000Z"),
        ],
        // The timeline carries line comments too, and the fixture's thread has
        // one; this test is about the run of three, so it stands alone.
        reviewThreads: [],
      },
    });

    await userEvent.click(page.getByRole("tab", { name: "Timeline" }));

    const group = page.getByTestId("pull-request-timeline-group");
    await expect.element(group).toMatchTextContent("3 comments");
    await expect.element(group).not.toMatchTextContent("body c2");
    await userEvent.click(group.getByRole("button"));
    await expect.element(group).toMatchTextContent("body c2");

    await rendered.cleanup();
  });

  it("leads with Update branch only where the host will not merge a stale branch", async () => {
    const current = await renderPanel({
      detail: { viewer: { canWrite: true, canReview: false, canManage: true } },
    });
    await expect.element(page.getByTestId("pull-request-merge")).toBeVisible();
    expect(page.getByTestId("pull-request-update-branch").elements()).toHaveLength(0);
    await current.cleanup();

    // Behind its base on a host that merges it anyway, the way a repository
    // without an up-to-date rule does: the merge still leads, and the update
    // waits in the menu for anyone who wants the branch current.
    const behind = await renderPanel({
      detail: {
        viewer: { canWrite: true, canReview: false, canManage: true },
        baseComparison: "behind",
        behindBy: 3,
        mergeGate: "clear",
      },
    });
    // The branch line carries how far behind it is; the full sentence is its
    // tooltip.
    await expect.element(page.getByTestId("pull-request-behind")).toMatchTextContent("behind by 3");
    await expect.element(page.getByTestId("pull-request-merge")).toBeEnabled();
    await userEvent.click(page.getByRole("button", { name: "More pull request actions" }));
    await userEvent.click(page.getByTestId("pull-request-update-branch-rebase"));

    await vi.waitFor(() => {
      expect(behind.runAction).toHaveBeenCalledWith({
        ...REFERENCE,
        action: "update-branch",
        updateMethod: "rebase",
      });
    });
    await behind.cleanup();

    // A host that insists on a current branch: the update is the thing to do.
    const required = await renderPanel({
      detail: {
        viewer: { canWrite: true, canReview: false, canManage: true },
        baseComparison: "behind",
        behindBy: 3,
        mergeGate: "behind",
      },
    });
    await expect.element(page.getByTestId("pull-request-update-branch")).toBeVisible();
    expect(page.getByTestId("pull-request-merge").elements()).toHaveLength(0);
    await required.cleanup();
  });

  it("offers one Merge when ready button where the base runs a merge queue", async () => {
    const armable = await renderPanel({
      detail: {
        viewer: { canWrite: true, canReview: false, canManage: true },
        // Behind its base and blocked on a rule: both are the queue's own work,
        // so neither displaces the button nor turns it off.
        mergeQueue: { position: null },
        baseComparison: "behind",
        behindBy: 3,
        requiresUpToDateBranch: true,
        mergeGate: "blocked",
      },
    });

    await expect.element(page.getByTestId("pull-request-merge-when-ready")).toBeEnabled();
    expect(page.getByTestId("pull-request-merge").elements()).toHaveLength(0);
    expect(page.getByTestId("pull-request-update-branch").elements()).toHaveLength(0);
    await userEvent.click(page.getByTestId("pull-request-merge-when-ready"));

    await vi.waitFor(() => {
      expect(armable.runAction).toHaveBeenCalledWith({
        ...REFERENCE,
        action: "enable-auto-merge",
        // The queue picks how it lands; the method goes along and is ignored.
        mergeMethod: "squash",
      });
    });

    await armable.cleanup();

    const queued = await renderPanel({
      detail: {
        viewer: { canWrite: true, canReview: false, canManage: true },
        mergeQueue: { position: 2 },
      },
    });

    // The host owns it from here, so the header states where it stands and
    // there is no button offering to start it again.
    await expect.element(page.getByText("Queued, 2nd")).toBeVisible();
    expect(page.getByTestId("pull-request-merge-when-ready").elements()).toHaveLength(0);
    expect(page.getByTestId("pull-request-merge").elements()).toHaveLength(0);

    await queued.cleanup();
  });

  it("keeps Merge on screen but off while the host's rules refuse it, and says why", async () => {
    const rendered = await renderPanel({
      detail: {
        viewer: { canWrite: true, canReview: false, canManage: true },
        mergeGate: "blocked",
        checks: [
          { name: "build", status: "success", description: null, url: null },
          { name: "lint", status: "pending", description: null, url: null },
          { name: "test", status: "pending", description: null, url: null },
        ],
        checksState: "pending",
      },
    });

    await expect.element(page.getByTestId("pull-request-merge")).toBeDisabled();
    await expect
      .element(page.getByTestId("pull-request-merge-block"))
      .toMatchTextContent("Waiting on 2 checks");

    await rendered.cleanup();
  });

  it("asks someone for a review from the reviewers row", async () => {
    const rendered = await renderPanel({
      detail: { viewer: { canWrite: true, canReview: false, canManage: true } },
    });

    await userEvent.click(page.getByTestId("pull-request-request-reviewers"));
    // The row's own label is what names it, since it says which way the click
    // goes rather than repeating the person's name.
    await userEvent.click(page.getByRole("button", { name: "Request review from grace" }));

    await vi.waitFor(() => {
      expect(rendered.requestReviewers).toHaveBeenCalledWith({
        ...REFERENCE,
        reviewers: [{ id: "grace", kind: "user" }],
        requested: true,
      });
    });

    await rendered.cleanup();
  });

  it("offers only the writes a host says it takes", async () => {
    // A Bitbucket-shaped host: it merges and closes, and knows nothing of
    // drafts, auto-merge or reactions.
    const bitbucket = {
      provider: "bitbucket" as const,
      viewer: { canWrite: true, canReview: false, canManage: true },
      capabilities: {
        ...CAPABILITIES,
        actions: ["merge", "close"] as const,
        reactions: false,
      },
    };
    const open = await renderPanel({ detail: bitbucket });

    await expect.element(page.getByTestId("pull-request-merge")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Close", exact: true })).toBeVisible();
    // Nothing left for the menu to hold, so there is no menu to open.
    expect(page.getByRole("button", { name: "More pull request actions" }).elements()).toHaveLength(
      0,
    );

    await open.cleanup();

    const closed = await renderPanel({
      detail: { ...bitbucket, state: "closed", capabilities: bitbucket.capabilities },
    });

    await expect.element(page.getByText("Read a pull request in the app")).toBeVisible();
    expect(page.getByRole("button", { name: "Reopen" }).elements()).toHaveLength(0);

    await closed.cleanup();
  });

  it("copies the command that takes this branch on another machine", async () => {
    const writeText = vi.fn(async () => undefined);
    const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const rendered = await renderPanel();

    // "Copied" turns back after a moment, and on a busy CI machine the
    // click's reply can come later than that. The clock holds still until the
    // label is read, then moves on to check that it turns back.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await userEvent.click(page.getByTestId("pull-request-checkout-command"));
      await vi.waitFor(() => {
        expect(writeText).toHaveBeenCalledWith("gh pr checkout 42");
      });
      // "Copied" is the only sign it worked, so the button's name says it too
      // rather than staying "Copy" for anyone who cannot see the word.
      await expect
        .element(page.getByRole("button", { name: "Copied gh pr checkout 42" }))
        .toBeVisible();
      await vi.advanceTimersByTimeAsync(2_500);
      await expect
        .element(page.getByRole("button", { name: "Copy gh pr checkout 42" }))
        .toBeVisible();
    } finally {
      vi.useRealTimers();
      if (previous) {
        Object.defineProperty(navigator, "clipboard", previous);
      }
      await rendered.cleanup();
    }
  });

  it("copies the Azure DevOps checkout command for Azure DevOps pull requests", async () => {
    const writeText = vi.fn(async () => undefined);
    const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const rendered = await renderPanel({
      detail: { provider: "azure-devops", number: 42 },
    });

    try {
      await userEvent.click(page.getByTestId("pull-request-checkout-command"));
      await vi.waitFor(() => {
        expect(writeText).toHaveBeenCalledWith("az repos pr checkout --id 42");
      });
    } finally {
      if (previous) {
        Object.defineProperty(navigator, "clipboard", previous);
      }
      await rendered.cleanup();
    }
  });

  it("says why the comment count is missing rather than offering a button with none", async () => {
    const rendered = await renderPanel({ activityFails: true });

    await expect
      .element(page.getByTestId("pull-request-comment-count"))
      .toMatchTextContent("Comments unavailable");
    // Nothing to scroll to, so nothing to press.
    expect(page.getByRole("button", { name: "Comments unavailable" }).elements()).toHaveLength(0);

    await rendered.cleanup();
  });

  it("folds the description away and back", async () => {
    const rendered = await renderPanel();

    await expect.element(page.getByText("Adds the detail surface.")).toBeVisible();
    await userEvent.click(page.getByTestId("pull-request-description-toggle"));
    await vi.waitFor(() => {
      expect(page.getByText("Adds the detail surface.").elements()).toHaveLength(0);
    });

    await userEvent.click(page.getByTestId("pull-request-description-toggle"));
    await expect.element(page.getByText("Adds the detail surface.")).toBeVisible();

    await rendered.cleanup();
  });

  it("passes the delete-branch choice to the merge", async () => {
    const rendered = await renderPanel({
      detail: { viewer: { canWrite: true, canReview: false, canManage: true } },
    });

    await userEvent.click(page.getByTestId("pull-request-merge"));
    const dialog = page.getByRole("alertdialog");
    await userEvent.click(dialog.getByTestId("pull-request-delete-branch"));
    await userEvent.click(dialog.getByRole("button", { name: "Merge" }));

    await vi.waitFor(() => {
      expect(rendered.runAction).toHaveBeenCalledWith({
        ...REFERENCE,
        action: "merge",
        mergeMethod: "squash",
        deleteBranch: true,
      });
    });

    await rendered.cleanup();
  });

  it("wears the method last run on the repository and runs it next time", async () => {
    const viewer = { canWrite: true, canReview: false, canManage: true };
    const first = await renderPanel({ detail: { viewer } });

    // The repository lists squash first, so that is the button's own until a
    // choice is made. The menu spells the methods out in full.
    await expect.element(page.getByTestId("pull-request-merge")).toMatchTextContent("Squash");
    await userEvent.click(page.getByRole("button", { name: "Choose a merge method" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Create a merge commit" }));
    const dialog = page.getByRole("alertdialog");
    await expect.element(dialog.getByText("Create a merge commit.")).toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Merge" }));
    await vi.waitFor(() => {
      expect(first.runAction).toHaveBeenCalledWith({
        ...REFERENCE,
        action: "merge",
        mergeMethod: "merge",
      });
    });
    await first.cleanup();

    const second = await renderPanel({ detail: { viewer } });
    await expect.element(page.getByTestId("pull-request-merge")).toMatchTextContent("Merge");
    await userEvent.click(page.getByTestId("pull-request-merge"));
    await expect
      .element(page.getByRole("alertdialog").getByText("Create a merge commit."))
      .toBeVisible();
    await second.cleanup();
  });

  it("tracks viewed files in the Code tab, collapses viewed files, keeps a/config distinct from config, and reopens dismissed files without re-fetching diff", async () => {
    const multiFilePatch = [
      "diff --git a/a/config b/a/config",
      "index 1111111..2222222 100644",
      "--- a/a/config",
      "+++ b/a/config",
      "@@ -1 +1,2 @@",
      " mode=dev",
      "+debug=true",
      "diff --git a/config b/config",
      "index 3333333..4444444 100644",
      "--- a/config",
      "+++ b/config",
      "@@ -1 +1,2 @@",
      " root=1",
      "+root=2",
      "diff --git a/src/changed.ts b/src/changed.ts",
      "index 5555555..6666666 100644",
      "--- a/src/changed.ts",
      "+++ b/src/changed.ts",
      "@@ -1 +1,2 @@",
      " export const x = 1;",
      "+export const y = 2;",
      "",
    ].join("\n");

    const rendered = await renderPanel({
      detail: { changedFiles: 3 },
      diff: {
        patch: multiFilePatch,
        truncated: false,
        viewedStateSource: "host",
        viewedFiles: [
          { path: "a/config", state: "viewed", digest: "digest-a" },
          { path: "config", state: "unviewed", digest: "digest-root" },
          { path: "src/changed.ts", state: "dismissed", digest: "digest-changed" },
        ],
      },
    });

    try {
      await userEvent.click(page.getByRole("tab", { name: /^Code/ }));

      await expect
        .element(page.getByTestId("pull-request-viewed-progress"))
        .toMatchTextContent("1 of 3 files viewed");
      await expect
        .element(page.getByTestId("pull-request-viewed-progress"))
        .toMatchTextContent("1 changed since viewed");
      await expect
        .element(page.getByTestId("pull-request-viewed-progress"))
        .toMatchTextContent("Synced with GitHub");

      // a/config starts viewed and collapsed; config starts unviewed and expanded;
      // src/changed.ts starts dismissed (expanded with Changed badge).
      const aConfigToggle = page.getByRole("checkbox", { name: "Mark a/config as viewed" });
      const rootConfigToggle = page.getByRole("checkbox", { name: "Mark config as viewed" });
      const changedToggle = page.getByRole("checkbox", { name: "Mark src/changed.ts as viewed" });

      await expect.element(aConfigToggle).toBeChecked();
      await expect
        .element(page.getByRole("button", { name: "Expand a/config" }))
        .toHaveAttribute("aria-expanded", "false");
      await expect.element(rootConfigToggle).not.toBeChecked();
      await expect
        .element(page.getByRole("button", { name: "Collapse config" }))
        .toHaveAttribute("aria-expanded", "true");
      await expect.element(changedToggle).not.toBeChecked();
      await expect
        .element(page.getByTestId("pull-request-file-changed-badge"))
        .toMatchTextContent("Changed");

      // Marking config viewed sends setFileViewed with its digest, updates count,
      // auto-collapses config, and never triggers a second diff fetch.
      await userEvent.click(rootConfigToggle);
      await vi.waitFor(() => {
        expect(rendered.setFileViewed).toHaveBeenCalledWith({
          ...REFERENCE,
          path: "config",
          viewed: true,
          fileDigest: "digest-root",
        });
      });
      await expect
        .element(page.getByTestId("pull-request-viewed-progress"))
        .toMatchTextContent("2 of 3 files viewed");
      await expect
        .element(page.getByRole("button", { name: "Expand config" }))
        .toHaveAttribute("aria-expanded", "false");
      expect(rendered.readDiff).toHaveBeenCalledTimes(1);

      // Unmarking a/config expands it back open.
      await userEvent.click(aConfigToggle);
      await vi.waitFor(() => {
        expect(rendered.setFileViewed).toHaveBeenLastCalledWith({
          ...REFERENCE,
          path: "a/config",
          viewed: false,
          fileDigest: "digest-a",
        });
      });
      await expect
        .element(page.getByRole("button", { name: "Collapse a/config" }))
        .toHaveAttribute("aria-expanded", "true");
      await expect
        .element(page.getByTestId("pull-request-viewed-progress"))
        .toMatchTextContent("1 of 3 files viewed");
    } finally {
      await rendered.cleanup();
    }
  });

  it("settles rapid concurrent viewed toggles on two files independently without leaving either disabled", async () => {
    const multiPatch = [
      "diff --git a/src/one.ts b/src/one.ts",
      "index 1111111..2222222 100644",
      "--- a/src/one.ts",
      "+++ b/src/one.ts",
      "@@ -1 +1,2 @@",
      " const one = 1;",
      "+export { one };",
      "diff --git a/src/two.ts b/src/two.ts",
      "index 3333333..4444444 100644",
      "--- a/src/two.ts",
      "+++ b/src/two.ts",
      "@@ -1 +1,2 @@",
      " const two = 2;",
      "+export { two };",
      "",
    ].join("\n");

    const resolvers = new Map<string, (result: PullRequestSetFileViewedResult) => void>();
    const rendered = await renderPanel({
      detail: { changedFiles: 2 },
      diff: {
        patch: multiPatch,
        truncated: false,
        viewedStateSource: "host",
        viewedFiles: [
          { path: "src/one.ts", state: "unviewed", digest: "d1" },
          { path: "src/two.ts", state: "unviewed", digest: "d2" },
        ],
      },
      setFileViewed: (input) =>
        new Promise<PullRequestSetFileViewedResult>((resolve) => {
          resolvers.set(input.path, resolve);
        }),
    });

    try {
      await userEvent.click(page.getByRole("tab", { name: /^Code/ }));
      const firstToggle = page.getByRole("checkbox", { name: "Mark src/one.ts as viewed" });
      const secondToggle = page.getByRole("checkbox", { name: "Mark src/two.ts as viewed" });

      await userEvent.click(firstToggle);
      await userEvent.click(secondToggle);
      await expect.element(firstToggle).toBeDisabled();
      await expect.element(secondToggle).toBeDisabled();

      resolvers.get("src/one.ts")?.({ path: "src/one.ts", state: "viewed", source: "host" });
      resolvers.get("src/two.ts")?.({ path: "src/two.ts", state: "viewed", source: "host" });

      await expect.element(firstToggle).toBeEnabled();
      await expect.element(secondToggle).toBeEnabled();
      await expect.element(firstToggle).toBeChecked();
      await expect.element(secondToggle).toBeChecked();
    } finally {
      await rendered.cleanup();
    }
  });

  it("hides viewed controls in the Code tab when the server omits viewedFiles", async () => {
    const rendered = await renderPanel();
    try {
      await userEvent.click(page.getByRole("tab", { name: /^Code/ }));
      await expect.element(page.getByRole("button", { name: "Collapse src/app.ts" })).toBeVisible();
      expect(page.getByTestId("pull-request-viewed-progress").query()).toBeNull();
      expect(page.getByTestId("pull-request-file-viewed-toggle").query()).toBeNull();
    } finally {
      await rendered.cleanup();
    }
  });

  it("shows missing checks instead of asking for an update on an armed strict merge queue (#1256)", async () => {
    const rendered = await renderPanel({
      detail: {
        number: 1256,
        viewer: { canWrite: true, canUpdateBranch: true, canReview: false, canManage: true },
        autoMergeEnabled: true,
        mergeQueue: { position: null },
        mergeGate: "blocked",
        baseComparison: "behind",
        behindBy: 4,
        requiresUpToDateBranch: true,
        requiresConversationResolution: true,
        unresolvedThreadCount: 1,
        checksState: "pending",
        checks: [
          { name: "Vercel", status: "success", description: null, url: "https://vercel.com/1256" },
          {
            name: "Release Smoke",
            status: "pending",
            description: "Waiting for status to be reported",
            url: null,
            required: true,
            expected: true,
          },
          {
            name: "Browser Test",
            status: "pending",
            description: "Waiting for status to be reported",
            url: null,
            required: true,
            expected: true,
          },
        ],
      },
    });
    try {
      expect(page.getByTestId("pull-request-update-branch").elements()).toHaveLength(0);
      await expect
        .element(page.getByTestId("pull-request-merge-block"))
        .toMatchTextContent("Waiting on 2 required checks");
      await expect.element(page.getByText("behind by 4")).toBeVisible();
      await expect.element(page.getByText("2 of 3 expected")).toBeVisible();
      await expect.element(page.getByText("Release Smoke")).toBeVisible();
      await expect.element(page.getByText("Browser Test")).toBeVisible();

      const unresolvedButton = page.getByRole("button", { name: "1 unresolved" });
      await expect.element(unresolvedButton).toBeVisible();
      await userEvent.click(unresolvedButton);
      await expect
        .element(page.getByRole("tab", { name: /^Code/ }))
        .toHaveAttribute("aria-selected", "true");
    } finally {
      await rendered.cleanup();
    }
  });

  it("offers Update branch on a behind fork PR when viewer.canUpdateBranch is true without write access (#6475)", async () => {
    const rendered = await renderPanel({
      detail: {
        number: 6475,
        viewer: { canWrite: false, canUpdateBranch: true, canReview: false, canManage: true },
        mergeGate: "behind",
        baseComparison: "behind",
        behindBy: 98,
      },
    });
    try {
      await expect.element(page.getByTestId("pull-request-update-branch")).toBeVisible();
      expect(page.getByTestId("pull-request-merge").elements()).toHaveLength(0);
    } finally {
      await rendered.cleanup();
    }
  });

  it("passes expectedHeadSha on manual merge and offers Re-run failed for rerunnable GitHub Actions failures", async () => {
    const rendered = await renderPanel({
      detail: {
        headSha: "abc1234567890",
        viewer: { canWrite: true, canReview: false, canManage: true },
        mergeGate: "clear",
        checksState: "failure",
        checks: [
          {
            id: "CheckRun:CI:Browser Test",
            name: "Browser Test",
            status: "failure",
            description: "CI",
            url: "https://github.com/threadlines/threadlines/actions/runs/999/job/1",
            rerunnable: true,
          },
        ],
      },
    });
    try {
      const rerunButton = page.getByTestId("pull-request-rerun-failed-checks");
      await expect.element(rerunButton).toBeVisible();
      await userEvent.click(rerunButton);
      await vi.waitFor(() => {
        expect(rendered.runAction).toHaveBeenCalledWith({
          ...REFERENCE,
          action: "rerun-failed-checks",
        });
      });

      await userEvent.click(page.getByTestId("pull-request-merge"));
      const dialog = page.getByRole("alertdialog");
      await userEvent.click(dialog.getByRole("button", { name: "Merge" }));
      await vi.waitFor(() => {
        expect(rendered.runAction).toHaveBeenCalledWith({
          ...REFERENCE,
          action: "merge",
          mergeMethod: "squash",
          expectedHeadSha: "abc1234567890",
        });
      });
    } finally {
      await rendered.cleanup();
    }
  });

  it("renders merge queue failure breakdown in Summary tab", async () => {
    const rendered = await renderPanel({
      detail: {
        viewer: { canWrite: true, canReview: false, canManage: true },
        mergeQueue: {
          position: null,
          removal: {
            id: "RFMQE_99",
            removedAt: "2026-09-22T23:16:04Z",
            failedChecks: [
              {
                name: "Format, Lint, Typecheck, Test, Build",
                status: "failure",
                description: null,
                url: "https://github.com/threadlines/threadlines/actions/runs/888/job/2",
              },
            ],
          },
        },
      },
    });
    try {
      await expect.element(page.getByText("Removed from merge queue")).toBeVisible();
      await expect.element(page.getByText("Format, Lint, Typecheck, Test, Build")).toBeVisible();
    } finally {
      await rendered.cleanup();
    }
  });

  it("keeps Merge when ready primary on a non-strict merge queue even when mergeGate reports behind", async () => {
    const rendered = await renderPanel({
      detail: {
        viewer: { canWrite: true, canUpdateBranch: true, canReview: false, canManage: true },
        mergeQueue: { position: null },
        mergeGate: "behind",
        baseComparison: "behind",
        behindBy: 2,
        requiresUpToDateBranch: false,
      },
    });
    try {
      await expect.element(page.getByTestId("pull-request-merge-when-ready")).toBeVisible();
      expect(page.getByTestId("pull-request-update-branch").elements()).toHaveLength(0);
    } finally {
      await rendered.cleanup();
    }
  });

  it("blocks confirming a manual merge if headSha advances while the confirmation dialog is open", async () => {
    const rendered = await renderPanel({
      detail: {
        headSha: "aaaa1111",
        viewer: { canWrite: true, canReview: false, canManage: true },
        mergeGate: "clear",
      },
    });
    try {
      await userEvent.click(page.getByTestId("pull-request-merge"));
      const dialog = page.getByRole("alertdialog");
      await expect.element(dialog.getByRole("button", { name: "Merge" })).toBeEnabled();

      // Simulate detail polling returning a newer head commit while dialog is open.
      rendered.queryClient.setQueryData<PullRequestDetail>(
        pullRequestQueryKeys.detail(ENVIRONMENT_ID, REFERENCE),
        (previous) => (previous ? { ...previous, headSha: "bbbb2222" } : previous),
      );

      await expect.element(page.getByTestId("pull-request-merge-head-changed")).toBeVisible();
      await expect.element(dialog.getByRole("button", { name: "Merge" })).toBeDisabled();
    } finally {
      await rendered.cleanup();
    }
  });

  it("warns in the review bar when pending line comments span different commits", async () => {
    const reviewKey = pullRequestReviewKey(ENVIRONMENT_ID, REFERENCE);
    usePullRequestReviewStore.getState().addComment(
      reviewKey,
      {
        id: "c-1",
        path: "src/app.ts",
        position: { kind: "added", newLine: 2 },
        body: "Written on A",
      },
      "commit-aaa",
    );
    usePullRequestReviewStore.getState().addComment(
      reviewKey,
      {
        id: "c-2",
        path: "src/app.ts",
        position: { kind: "added", newLine: 2 },
        body: "Written on B",
      },
      "commit-bbb",
    );
    const rendered = await renderPanel({
      detail: { headSha: "commit-bbb" },
      diff: { patch: PATCH, truncated: false, headSha: "commit-bbb" },
    });
    try {
      await userEvent.click(page.getByRole("tab", { name: /^Code/ }));
      await expect.element(page.getByTestId("pull-request-review-bar-mixed-commits")).toBeVisible();
    } finally {
      await rendered.cleanup();
    }
  });

  it("keeps Summary comment draft and error across remount when submission fails", async () => {
    let rejectComment!: (reason: Error) => void;
    const first = await renderPanel();
    first.comment.mockImplementationOnce(
      () =>
        new Promise<{ url: null }>((_resolve, reject) => {
          rejectComment = reject;
        }),
    );
    const box = page.getByTestId("pull-request-comment-input");
    await userEvent.fill(box, "Draft that must survive remount");
    await userEvent.click(page.getByTestId("pull-request-comment-submit"));
    await expect.element(box).toBeDisabled();
    await first.cleanup();

    rejectComment(new Error("Host rejected comment"));

    const second = await renderPanel();
    try {
      await expect
        .element(page.getByTestId("pull-request-comment-input"))
        .toHaveValue("Draft that must survive remount");
      await expect.element(page.getByText("Host rejected comment")).toBeVisible();
    } finally {
      await second.cleanup();
    }
  });

  it("handles Gitea capabilities: explicit deleteBranch=false on merge, hides review-comment edit and review-summary reactions", async () => {
    const rendered = await renderPanel({
      detail: {
        provider: "gitea",
        host: "codeberg.org",
        repository: "alice/widget",
        url: "https://codeberg.org/alice/widget/pulls/42",
        viewer: { canWrite: true, writeAccess: "allowed", canReview: true, canManage: true },
        capabilities: {
          diff: true,
          comment: true,
          actions: ["merge", "close", "reopen", "update-branch"],
          mergeMethods: ["merge", "squash", "rebase"],
          updateMethods: ["merge", "rebase"],
          reactions: true,
          review: {
            inlineComment: true,
            reply: false,
            resolve: false,
            verdicts: ["comment", "approve", "request-changes"],
          },
          reviewers: { request: true, listCandidates: true },
          edit: { pullRequest: true, comment: true, reviewComment: false },
        },
      },
      activity: {
        comments: [
          {
            id: "101",
            kind: "issue-comment",
            author: { login: "alice", isBot: false, avatarUrl: null },
            body: "Conversation comment",
            createdAt: "2026-09-01T10:00:00.000Z",
            url: null,
            reviewState: null,
            reactions: [],
            viewerIsAuthor: true,
          },
          {
            id: "review:201",
            kind: "review",
            author: { login: "bob", isBot: false, avatarUrl: null },
            body: "Review summary verdict",
            createdAt: "2026-09-01T11:00:00.000Z",
            url: null,
            reviewState: "approved",
            reactions: [],
            viewerIsAuthor: false,
          },
        ],
        reviewThreads: [
          {
            id: "gitea-thread:301",
            path: "src/app.ts",
            line: 2,
            side: "right",
            isResolved: false,
            isOutdated: false,
            comments: [
              {
                id: "301",
                author: { login: "alice", isBot: false, avatarUrl: null },
                body: "Inline review note",
                createdAt: "2026-09-01T11:05:00.000Z",
                url: null,
                reactions: [],
                viewerIsAuthor: true,
              },
            ],
          },
        ],
        commits: [],
        reactions: [],
      },
    });
    try {
      // Conversation comment has Edit and Add a reaction; review summary has no reaction button.
      await expect.element(page.getByText("Conversation comment")).toBeVisible();
      await expect.element(page.getByText("Review summary verdict")).toBeVisible();
      const conversationArticle = page
        .getByText("Conversation comment")
        .element()
        .closest("article")!;
      expect(conversationArticle.querySelector('[aria-label="Edit comment"]')).not.toBeNull();
      expect(conversationArticle.querySelector('[aria-label="Add a reaction"]')).not.toBeNull();

      const reviewArticle = page.getByText("Review summary verdict").element().closest("article")!;
      expect(reviewArticle.querySelector('[aria-label="Add a reaction"]')).toBeNull();

      // Timeline tab keeps reaction button on conversation comments and hides it on Gitea review summaries.
      await userEvent.click(page.getByRole("tab", { name: /^Timeline/ }));
      await expect.element(page.getByTestId("pull-request-timeline-order")).toBeVisible();
      const visibleArticleByText = (text: string) =>
        page
          .getByText(text)
          .elements()
          .find((el) => el.checkVisibility())
          ?.closest("article") ?? null;
      const timelineReviewArticle = visibleArticleByText("Review summary verdict");
      expect(timelineReviewArticle).not.toBeNull();
      expect(timelineReviewArticle).not.toBe(reviewArticle);
      expect(timelineReviewArticle!.querySelector('[aria-label="Add a reaction"]')).toBeNull();
      const timelineCommentArticle = visibleArticleByText("Conversation comment");
      expect(timelineCommentArticle).not.toBeNull();
      expect(timelineCommentArticle).not.toBe(conversationArticle);
      expect(timelineCommentArticle!.querySelector('[aria-label="Add a reaction"]')).not.toBeNull();

      // Merge confirmation sends explicit deleteBranch: false when unchecked on Gitea.
      await userEvent.click(page.getByTestId("pull-request-merge"));
      await expect.element(page.getByTestId("pull-request-delete-branch")).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Merge", exact: true }));
      await vi.waitFor(() => {
        expect(rendered.runAction).toHaveBeenCalledWith(
          expect.objectContaining({
            action: "merge",
            deleteBranch: false,
          }),
        );
      });

      // Code tab inline review thread hides Edit button when edit.reviewComment is false,
      // while keeping reactions available on inline review comments.
      await userEvent.click(page.getByRole("tab", { name: /^Code/ }));
      await vi.waitFor(() => {
        expect(visibleArticleByText("Inline review note")).not.toBeNull();
      });
      const inlineArticle = visibleArticleByText("Inline review note")!;
      expect(inlineArticle.querySelector('[aria-label="Edit comment"]')).toBeNull();
      expect(inlineArticle.querySelector('[aria-label="Add a reaction"]')).not.toBeNull();
    } finally {
      await rendered.cleanup();
    }
  });
});
