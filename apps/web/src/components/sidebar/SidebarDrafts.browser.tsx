// The rows truncate and reveal their discard button from CSS, so the
// production stylesheet is part of the behaviour under test.
import "../../index.css";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { EnvironmentId, ProjectId, ThreadId } from "@threadlines/contracts";
import { scopedProjectKey, scopeProjectRef } from "@threadlines/client-runtime";
import { useState } from "react";
import { page } from "vite-plus/test/browser";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import {
  countVisibleDraftSessions,
  SidebarDraftBlock,
  useFrozenOpenDraftRow,
  type SidebarDraftProjectInfo,
} from "./SidebarDrafts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const PROJECT_ID = ProjectId.make("project-badcode");
const PROJECT_REF = scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID);

const PROJECT_INFO = new Map<string, SidebarDraftProjectInfo>([
  [
    scopedProjectKey(PROJECT_REF),
    {
      projectKey: scopedProjectKey(PROJECT_REF),
      displayName: "badcode",
      cwd: "/Users/test/badcode",
      isGeneralChat: false,
    },
  ],
]);

function seedDraft(input: {
  draftId: DraftId;
  projectRef: typeof PROJECT_REF;
  createdAt: string;
  prompt?: string;
}): void {
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(input.projectRef, input.draftId, {
    threadId: ThreadId.make(`thread-${input.draftId}`),
    createdAt: input.createdAt,
  });
  if (input.prompt !== undefined) {
    store.setPrompt(input.draftId, input.prompt);
  }
}

function renderDraftBlock(input: {
  routeDraftId?: string | null;
  onNavigateToDraft?: (draftId: DraftId) => void;
  disconnectedEnvironmentIds?: readonly string[];
}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  function Harness() {
    const [routeDraftId] = useState<string | null>(input.routeDraftId ?? null);
    const frozenOpenDraftRow = useFrozenOpenDraftRow(routeDraftId);
    const visibleDraftSessionCount = useComposerDraftStore((store) =>
      countVisibleDraftSessions({
        store,
        projectInfoByScopedRef: PROJECT_INFO,
        scopedProjectKeys: [],
        scopedEnvironmentId: null,
        disconnectedEnvironmentIds: input.disconnectedEnvironmentIds ?? [],
        routeDraftId,
        frozenOpenDraftRow,
      }),
    );
    return (
      <QueryClientProvider client={queryClient}>
        <span data-testid="visible-draft-count">{visibleDraftSessionCount}</span>
        <SidebarDraftBlock
          projectInfoByScopedRef={PROJECT_INFO}
          scopedProjectKeys={[]}
          scopedEnvironmentId={null}
          disconnectedEnvironmentIds={input.disconnectedEnvironmentIds ?? []}
          routeDraftId={routeDraftId}
          frozenOpenDraftRow={frozenOpenDraftRow}
          onNavigateToDraft={input.onNavigateToDraft ?? vi.fn()}
        />
      </QueryClientProvider>
    );
  }
  return render(<Harness />);
}

describe("SidebarDraftBlock", () => {
  beforeEach(() => {
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      stickyModelSelectionByProvider: {},
      stickyActiveProvider: null,
    });
  });

  it("confirms before discarding a draft", async () => {
    seedDraft({
      draftId: DraftId.make("draft-old"),
      projectRef: PROJECT_REF,
      createdAt: "2026-08-01T00:00:00.000Z",
      prompt: "typed work worth keeping",
    });

    renderDraftBlock({});

    await page.getByTestId("sidebar-draft-discard").click();
    await expect.element(page.getByText("Discard draft?")).toBeVisible();
    // The draft is still there while the dialog is open.
    expect(useComposerDraftStore.getState().getDraftSession(DraftId.make("draft-old"))).not.toBe(
      null,
    );

    await page.getByRole("button", { name: "Discard" }).click();

    await expect.element(page.getByTestId("sidebar-draft-row")).not.toBeInTheDocument();
    expect(useComposerDraftStore.getState().getDraftSession(DraftId.make("draft-old"))).toBe(null);
  });
});
