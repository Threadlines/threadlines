import * as Option from "effect/Option";
import { useState } from "react";
import { page } from "vite-plus/test/browser";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";
import { resetTestPage } from "../lib/testPage.browser-harness";

const ENVIRONMENT_A = "environment-local" as never;
const GIT_CWD = "/repo/project";

const {
  publishGitStatusRef,
  publishRepositoryMutateAsyncSpy,
  refreshGitStatusSpy,
  sourceControlDiscoveryRef,
} = vi.hoisted(() => ({
  publishGitStatusRef: { current: null as unknown },
  publishRepositoryMutateAsyncSpy: vi.fn(),
  refreshGitStatusSpy: vi.fn(() => Promise.resolve(null)),
  sourceControlDiscoveryRef: { current: { data: null } as unknown },
}));

vi.mock("@tanstack/react-query", async () => {
  const actual =
    await vi.importActual<typeof import("@tanstack/react-query")>("@tanstack/react-query");

  return {
    ...actual,
    useMutation: vi.fn((options: { __kind?: string }) => {
      if (options.__kind === "publish-repository") {
        return {
          mutateAsync: publishRepositoryMutateAsyncSpy,
          isPending: false,
        };
      }

      return {
        mutate: vi.fn(),
        mutateAsync: vi.fn(),
        isPending: false,
      };
    }),
    useQueryClient: vi.fn(() => ({})),
  };
});

vi.mock("~/lib/gitReactQuery", () => ({
  sourceControlPublishRepositoryMutationOptions: vi.fn(() => ({ __kind: "publish-repository" })),
}));

vi.mock("~/lib/gitStatusState", () => ({
  refreshGitStatus: refreshGitStatusSpy,
  resetGitStatusStateForTests: () => undefined,
  useGitStatus: vi.fn(
    () =>
      publishGitStatusRef.current ?? {
        data: null,
        error: null,
        isPending: false,
      },
  ),
}));

vi.mock("~/lib/sourceControlDiscoveryState", () => ({
  useSourceControlDiscovery: vi.fn(() => sourceControlDiscoveryRef.current),
}));

vi.mock("~/localApi", () => ({
  ensureLocalApi: vi.fn(() => {
    throw new Error("ensureLocalApi not implemented in browser test");
  }),
  readLocalApi: vi.fn(() => null),
}));

import { PublishRepositoryDialog } from "./GitActionsControl";

function findButtonByText(text: string): HTMLButtonElement | null {
  return (Array.from(document.querySelectorAll("button")).find((button) =>
    button.textContent?.includes(text),
  ) ?? null) as HTMLButtonElement | null;
}

function PublishDialogHarness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open publish
      </button>
      <PublishRepositoryDialog
        open={open}
        onOpenChange={setOpen}
        environmentId={ENVIRONMENT_A}
        gitCwd={GIT_CWD}
      />
    </>
  );
}

describe("PublishRepositoryDialog", () => {
  afterEach(async () => {
    vi.clearAllMocks();
    publishGitStatusRef.current = null;
    sourceControlDiscoveryRef.current = { data: null };
    await resetTestPage();
  });

  function prepareGitHubPublish() {
    sourceControlDiscoveryRef.current = {
      data: {
        versionControlSystems: [],
        sourceControlProviders: [
          {
            kind: "github",
            label: "GitHub",
            status: "available",
            version: Option.some("2.78.0"),
            installHint: "Install GitHub CLI.",
            detail: Option.none(),
            auth: {
              status: "authenticated",
              account: Option.some("badcuban"),
              host: Option.some("github.com"),
              detail: Option.none(),
              preferredProtocol: "https",
            },
          },
        ],
      },
    };
    publishGitStatusRef.current = {
      data: {
        isRepo: true,
        hasPrimaryRemote: false,
        isDefaultRef: true,
        refName: "master",
        headSha: null,
        hasWorkingTreeChanges: true,
        workingTree: {
          files: [{ path: "one.png" }, { path: "two.png" }, { path: "contract.pdf" }],
          insertions: 0,
          deletions: 0,
        },
        hasUpstream: false,
        aheadCount: 0,
        behindCount: 0,
        pr: null,
      },
      error: null,
      isPending: false,
    };
  }

  it("reviews empty-repository effects and submits provider-aware options", async () => {
    prepareGitHubPublish();
    publishRepositoryMutateAsyncSpy.mockResolvedValue({
      repository: {
        provider: "github",
        nameWithOwner: "acme/dojostorm",
        url: "https://github.com/acme/dojostorm",
        sshUrl: "git@github.com:acme/dojostorm.git",
      },
      remoteName: "origin",
      remoteUrl: "https://github.com/acme/dojostorm",
      branch: "main",
      status: "remote_added",
    });

    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(<PublishDialogHarness />, { container: host });

    try {
      findButtonByText("Open publish")?.click();
      await vi.waitFor(() => expect(findButtonByText("Next")).toBeTruthy());
      findButtonByText("Next")?.click();

      await page.getByPlaceholder("owner/repo").fill("acme/dojostorm");
      await page
        .getByPlaceholder("A short description of this repository")
        .fill("Dojo Storm assets");

      await page.getByRole("radio", { name: /Internal/u }).click();
      await page.getByPlaceholder("team-slug").fill("design");

      findButtonByText("Next")?.click();
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain("No commits will be uploaded yet.");
        expect(document.body.textContent).toContain("master · aligned to provider default");
        expect(document.body.textContent).toContain("3 changed files remain local");
      });

      findButtonByText("Publish")?.click();
      await vi.waitFor(() =>
        expect(publishRepositoryMutateAsyncSpy).toHaveBeenCalledWith({
          provider: "github",
          repository: "acme/dojostorm",
          visibility: "internal",
          description: "Dojo Storm assets",
          team: "design",
          remoteName: "origin",
          protocol: "https",
        }),
      );
      await vi.waitFor(() => expect(document.body.textContent).toContain("Repository created"));
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("restores private visibility whenever the dialog is reopened", async () => {
    prepareGitHubPublish();
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await render(<PublishDialogHarness />, { container: host });

    try {
      findButtonByText("Open publish")?.click();
      await vi.waitFor(() => expect(findButtonByText("Next")).toBeTruthy());
      findButtonByText("Next")?.click();
      await page.getByRole("radio", { name: /Public/u }).click();
      findButtonByText("Back")?.click();
      await vi.waitFor(() => expect(findButtonByText("Cancel")).toBeTruthy());
      findButtonByText("Cancel")?.click();
      await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());

      findButtonByText("Open publish")?.click();
      await vi.waitFor(() => expect(findButtonByText("Next")).toBeTruthy());
      findButtonByText("Next")?.click();
      await expect
        .element(page.getByRole("radio", { name: /Private/u }))
        .toHaveAttribute("aria-checked", "true");
    } finally {
      await screen.unmount();
      host.remove();
    }
  });
});
