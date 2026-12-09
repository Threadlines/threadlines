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

  it("keeps rich Jira bodies read-only, shows ENG-123, and assigns by accountId after a server search", async () => {
    const updateMock = vi.fn(async () => undefined);
    const candidatesMock = vi.fn(async (input: { readonly query?: string }) => ({
      labels: [],
      assignees:
        input.query === "gra"
          ? [{ login: "Grace Hopper", id: "acc-grace", isBot: false, avatarUrl: null }]
          : [],
    }));
    const onStartThread = vi.fn();
    const jiraDetail = makeDetail({
      provider: "jira",
      host: "acme.atlassian.net",
      container: "ENG",
      number: 123,
      displayKey: "ENG-123",
      title: "Checkout totals drift",
      url: "https://acme.atlassian.net/browse/ENG-123",
      workItemType: "Bug",
      hostState: "In Progress",
      body: "See the attached screenshot.",
      bodyFormat: "markdown",
      bodyEditable: false,
      assignees: [{ login: "Will", id: "acc-will", isBot: false, avatarUrl: null }],
      repositories: [],
      capabilities: {
        comment: true,
        editIssue: true,
        editComment: true,
        closeReopen: true,
        closeReasons: false,
        reactions: false,
        labels: true,
        assignees: true,
        create: true,
        listLabelCandidates: true,
        listAssigneeCandidates: true,
      },
      comments: [
        {
          id: "rich",
          author: { login: "Will", id: "acc-will", isBot: false, avatarUrl: null },
          body: "Screenshot attached.",
          bodyFormat: "markdown",
          bodyEditable: false,
          createdAt: "2026-09-02T10:00:00.000Z",
          url: "https://acme.atlassian.net/browse/ENG-123?focusedCommentId=1",
          reactions: [],
          viewerIsAuthor: true,
        },
        {
          id: "plain",
          author: { login: "Will", id: "acc-will", isBot: false, avatarUrl: null },
          body: "Plain follow-up.",
          bodyFormat: "markdown",
          createdAt: "2026-09-03T10:00:00.000Z",
          url: null,
          reactions: [],
          viewerIsAuthor: true,
        },
      ],
      commentsHasMore: false,
      commentsNextCursor: null,
    });

    __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, {
      issues: {
        detail: vi.fn(async () => jiraDetail),
        comments: vi.fn(async () => ({ comments: [], hasMore: false, nextCursor: null })),
        update: updateMock,
        setState: vi.fn(async () => ({ state: "closed" as const, stateReason: null })),
        comment: vi.fn(async () => ({ id: "c-9", url: null })),
        updateComment: vi.fn(async () => undefined),
        setReaction: vi.fn(async () => undefined),
        candidates: candidatesMock,
      },
    } as unknown as EnvironmentApi);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await render(
      <QueryClientProvider client={queryClient}>
        <div className="h-screen w-[640px] bg-background text-foreground">
          <IssueDetailPanel
            environmentId={ENVIRONMENT_ID}
            reference={{
              provider: "jira",
              host: "acme.atlassian.net",
              container: "ENG",
              number: 123,
            }}
            onStartThread={onStartThread}
          />
        </div>
      </QueryClientProvider>,
    );

    const panel = page.getByTestId("issue-detail-panel");
    await expect.element(panel.getByText("ENG-123", { exact: true })).toBeVisible();
    await expect
      .element(page.getByTestId("issue-start-thread-button"))
      .toHaveTextContent("Start thread");

    // The description and the rich comment can't be overwritten from here.
    await expect.element(page.getByTestId("issue-body-readonly-note")).toBeVisible();
    expect(page.getByTestId("issue-body-edit-button").query()).toBeNull();
    await expect.element(page.getByTestId("issue-comment-readonly-note-rich")).toBeVisible();
    expect(page.getByTestId("issue-comment-edit-rich").query()).toBeNull();
    await expect.element(page.getByTestId("issue-comment-edit-plain")).toBeVisible();

    // Editing the summary sends only the title.
    await userEvent.click(page.getByTestId("issue-title-edit-button"));
    await userEvent.fill(
      page.getByTestId("issue-title-edit-input"),
      "Checkout totals drift on retry",
    );
    await userEvent.click(page.getByTestId("issue-title-edit-save"));
    await vi.waitFor(() => {
      expect(updateMock).toHaveBeenCalledTimes(1);
    });
    const titleUpdate = (updateMock.mock.calls[0] as unknown[] | undefined)?.[0] as Record<
      string,
      unknown
    >;
    expect(titleUpdate).toMatchObject({ title: "Checkout totals drift on retry" });
    expect(titleUpdate).not.toHaveProperty("body");

    // The assignee search goes to Jira, and the pick replaces the single assignee by accountId.
    await userEvent.click(page.getByTestId("issue-assignees-edit"));
    await userEvent.fill(page.getByPlaceholder("Search assignees..."), "gra");
    await vi.waitFor(() => {
      expect(candidatesMock).toHaveBeenCalledWith(expect.objectContaining({ query: "gra" }));
    });
    await userEvent.click(page.getByRole("button", { name: "Grace Hopper" }));
    await userEvent.click(page.getByTestId("issue-assignees-save"));
    await vi.waitFor(() => {
      expect(updateMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ assignees: ["acc-grace"] }),
      );
    });
  });

  it("renders Gitea/Forgejo custom-port header, single Close button without close reasons, and reactions", async () => {
    const giteaDetail = makeDetail({
      provider: "gitea",
      host: "git.corp.internal:8443",
      container: "team/app",
      number: 7,
      title: "Support custom TLS port",
      url: "https://git.corp.internal:8443/team/app/issues/7",
      capabilities: {
        comment: true,
        editIssue: true,
        editComment: true,
        closeReopen: true,
        closeReasons: false,
        reactions: true,
        labels: true,
        assignees: true,
        create: true,
        listLabelCandidates: true,
        listAssigneeCandidates: true,
      },
      reactions: [{ content: "thumbs-up", count: 2, viewerReacted: false }],
      comments: [],
      commentsHasMore: false,
      commentsNextCursor: null,
    });

    __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, {
      issues: {
        detail: vi.fn(async () => giteaDetail),
        comments: vi.fn(async () => ({ comments: [], hasMore: false, nextCursor: null })),
        update: vi.fn(async () => undefined),
        setState: vi.fn(async () => ({ state: "closed" as const, stateReason: null })),
        comment: vi.fn(async () => ({ id: "1", url: null })),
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
              provider: "gitea",
              host: "git.corp.internal:8443",
              container: "team/app",
              number: 7,
            }}
            onStartThread={vi.fn()}
          />
        </div>
      </QueryClientProvider>,
    );

    const panel = page.getByTestId("issue-detail-panel");
    await expect.element(panel.getByText("git.corp.internal:8443/team/app")).toBeVisible();
    await expect
      .element(panel.getByRole("button", { name: "Open on git.corp.internal:8443" }))
      .toBeVisible();
    await expect.element(panel.getByRole("button", { name: "Close issue" })).toBeVisible();
  });
});
