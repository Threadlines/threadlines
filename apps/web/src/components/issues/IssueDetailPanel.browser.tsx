import "../../index.css";

import { EnvironmentId, type EnvironmentApi, type IssueDetail } from "@threadlines/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { page, userEvent } from "vite-plus/test/browser";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import { IssueDetailPanel } from "./IssueDetailPanel";

const ENVIRONMENT_ID = EnvironmentId.make("issue-detail-browser-test");

function makeDetail(overrides: Partial<IssueDetail> = {}): IssueDetail {
  return {
    provider: "azure-devops",
    host: "dev.azure.com",
    container: "myorg/Platform",
    number: 88,
    title: "Sync deployment alerts",
    url: "https://dev.azure.com/myorg/Platform/_workitems/edit/88",
    state: "open",
    stateReason: null,
    hostState: "Doing",
    workItemType: "Bug",
    author: { login: "ada", isBot: false, avatarUrl: null },
    assignees: [{ login: "will", isBot: false, avatarUrl: null }],
    labels: [{ name: "alerts", color: null }],
    commentCount: 2,
    createdAt: "2026-09-01T10:00:00.000Z",
    updatedAt: "2026-09-05T10:00:00.000Z",
    closedAt: null,
    viewerIsAuthor: true,
    viewerIsAssigned: true,
    viewerWriteAccess: "allowed",
    repositories: [],
    inWorkspace: false,
    body: "<div><p>Initial HTML description</p></div>",
    bodyFormat: "html",
    viewer: {
      canWrite: true,
      writeAccess: "allowed",
      canManage: true,
      canComment: true,
    },
    capabilities: {
      comment: true,
      editIssue: true,
      editComment: true,
      closeReopen: true,
      closeReasons: true,
      reactions: true,
      labels: true,
      assignees: true,
      create: true,
      listLabelCandidates: false,
      listAssigneeCandidates: false,
    },
    linkedPullRequests: [],
    reactions: [],
    comments: [
      {
        id: "c-1",
        author: { login: "ada", isBot: false, avatarUrl: null },
        body: "First comment",
        bodyFormat: "markdown",
        createdAt: "2026-09-02T10:00:00.000Z",
        url: null,
        reactions: [],
        viewerIsAuthor: true,
      },
    ],
    commentsHasMore: true,
    commentsNextCursor: "comments-p2",
    ...overrides,
  };
}

afterEach(() => {
  __resetEnvironmentApiOverridesForTests();
});

describe("IssueDetailPanel", () => {
  it("loads more comments, preserves HTML bodyFormat on edit, closes with reason, and posts comments", async () => {
    const updateMock = vi.fn(async () => undefined);
    const setStateMock = vi.fn(async () => ({
      state: "closed" as const,
      stateReason: "not-planned" as const,
    }));
    const commentMock = vi.fn(async () => ({ id: "c-3", url: null }));
    const commentsMock = vi.fn(async () => ({
      comments: [
        {
          id: "c-2",
          author: { login: "bob", isBot: false, avatarUrl: null },
          body: "Second page comment",
          bodyFormat: "markdown" as const,
          createdAt: "2026-09-03T10:00:00.000Z",
          url: null,
          reactions: [],
          viewerIsAuthor: false,
        },
      ],
      hasMore: false,
      nextCursor: null,
    }));

    __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, {
      issues: {
        detail: vi.fn(async () => makeDetail()),
        comments: commentsMock,
        update: updateMock,
        setState: setStateMock,
        comment: commentMock,
        updateComment: vi.fn(async () => undefined),
        setReaction: vi.fn(async () => undefined),
        candidates: vi.fn(async () => ({ labels: [], assignees: [] })),
      },
    } as unknown as EnvironmentApi);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await render(
      <QueryClientProvider client={queryClient}>
        <div className="h-screen w-[640px] bg-background text-foreground">
          <IssueDetailPanel
            environmentId={ENVIRONMENT_ID}
            reference={{
              provider: "azure-devops",
              host: "dev.azure.com",
              container: "myorg/Platform",
              number: 88,
            }}
          />
        </div>
      </QueryClientProvider>,
    );

    await expect
      .element(page.getByTestId("issue-detail-title"))
      .toHaveTextContent("Sync deployment alerts");
    await expect.element(page.getByText("Initial HTML description")).toBeVisible();

    // Load more comments.
    await userEvent.click(page.getByTestId("issue-comments-load-more"));
    await expect.element(page.getByText("Second page comment")).toBeVisible();

    // Edit HTML description and verify bodyFormat: "html" is preserved.
    await userEvent.click(page.getByTestId("issue-body-edit-button"));
    const bodyEditor = page.getByTestId("pull-request-markdown-editor-input");
    await userEvent.fill(bodyEditor, "<div><p>Updated HTML description</p></div>");
    await userEvent.click(page.getByTestId("pull-request-markdown-editor-save"));
    await vi.waitFor(() => {
      expect(updateMock).toHaveBeenCalledWith(
        expect.objectContaining({
          body: "<div><p>Updated HTML description</p></div>",
          bodyFormat: "html",
        }),
      );
    });

    // Close as not planned.
    await userEvent.click(page.getByTestId("issue-close-menu"));
    await userEvent.click(page.getByTestId("issue-close-not-planned"));
    await vi.waitFor(() => {
      expect(setStateMock).toHaveBeenCalledWith(
        expect.objectContaining({
          state: "closed",
          stateReason: "not-planned",
        }),
      );
    });

    // Post a new comment.
    await userEvent.fill(page.getByTestId("issue-comment-input"), "Tracking this fix now.");
    await userEvent.click(page.getByTestId("issue-comment-submit"));
    await vi.waitFor(() => {
      expect(commentMock).toHaveBeenCalledWith(
        expect.objectContaining({
          body: "Tracking this fix now.",
        }),
      );
    });
  });
});
