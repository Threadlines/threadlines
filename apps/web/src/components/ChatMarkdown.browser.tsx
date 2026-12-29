import "../index.css";

import { scopeThreadRef } from "@threadlines/client-runtime";
import {
  CommandRunId,
  EnvironmentId,
  type EnvironmentApi,
  MessageId,
  type OrchestrationCommandRun,
  type ServerConfig,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type ReactElement, type ReactNode } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";
import { resetTestPage } from "../lib/testPage.browser-harness";

const {
  contextMenuShowMock,
  filesystemBrowseMock,
  openInEditorMock,
  openInPreferredEditorMock,
  readLocalApiMock,
} = vi.hoisted(() => {
  const contextMenuShowMock = vi.fn(
    async (_items: unknown, _position?: unknown) => null as string | null,
  );
  const filesystemBrowseMock = vi.fn(
    async (): Promise<{
      parentPath: string;
      entries: Array<{ name: string; fullPath: string }>;
    }> => ({ parentPath: "/", entries: [] }),
  );
  const openInEditorMock = vi.fn(async () => undefined);
  const openInPreferredEditorMock = vi.fn(async (_api: unknown, _targetPath: string) => "vscode");
  return {
    contextMenuShowMock,
    filesystemBrowseMock,
    openInEditorMock,
    openInPreferredEditorMock,
    readLocalApiMock: vi.fn(() => ({
      contextMenu: { show: contextMenuShowMock },
      server: { getConfig: vi.fn(async () => ({ availableEditors: ["vscode"] })) },
      shell: { openInEditor: openInEditorMock },
      persistence: {
        getClientSettings: vi.fn(async () => null),
        updateClientSettings: vi.fn(async (patch: object) => patch),
        subscribeClientSettings: () => () => undefined,
      },
    })),
  };
});

vi.mock("../editorPreferences", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../editorPreferences")>()),
  openInPreferredEditor: openInPreferredEditorMock,
}));

vi.mock("../localApi", () => ({
  ensureLocalApi: readLocalApiMock,
  readLocalApi: readLocalApiMock,
}));

import ChatMarkdown from "./ChatMarkdown";
import { ThreadPullRequestLinkContext } from "./chat/ThreadPullRequestLinkContext";
import {
  CodeBlockRunScopeContext,
  CommandRunActionsContext,
  type CommandRunActions,
} from "./chat/CommandRuns";
import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../environmentApi";
import { setActiveFileViewerContext, useFileViewerStore } from "../fileViewerStore";
import { writePrimaryEnvironmentDescriptor } from "../environments/primary/context";
import { useSavedEnvironmentRegistryStore } from "../environments/runtime";
import { resetServerStateForTests, setServerConfigSnapshot } from "../rpc/serverState";
import { resetMediaPlaybackForTests } from "../lib/mediaPlayback";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { editorLabel } from "./EditorOpenOptions";
import { toastManager } from "./ui/toast";
import { toMarkdownFileUrlHref } from "../markdown-links";
import { readDrawnBlocks } from "./chat/chatFind/chatFindDom";
import { findableMarkdownBlocks } from "./chat/chatFind/chatFindText";

const CHAT_MARKDOWN_ENVIRONMENT_ID = EnvironmentId.make("environment-chat-markdown-browser");
const CHAT_MARKDOWN_THREAD_ID = ThreadId.make("thread-chat-markdown-browser");
const CHAT_MARKDOWN_THREAD_REF = scopeThreadRef(
  CHAT_MARKDOWN_ENVIRONMENT_ID,
  CHAT_MARKDOWN_THREAD_ID,
);
// The pull request the thread route would hand a transcript, with its opener
// mocked so a click can be observed.
const THREAD_PULL_REQUEST_URL = "https://github.com/Threadlines/threadlines/pull/223";
const THREAD_PULL_REQUEST_LINK = {
  pullRequests: [{ number: 223, url: THREAD_PULL_REQUEST_URL }],
  open: vi.fn(),
};

// File lookups and the inline image loader go through react-query, and hover
// labels read the server config, so those renders need the providers the app
// root supplies.
function renderWithAppProviders(ui: ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return render(ui, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <AppAtomRegistryProvider>
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      </AppAtomRegistryProvider>
    ),
  });
}

function installReadFileEnvironment(
  readFile: EnvironmentApi["projects"]["readFile"],
  searchEntries?: EnvironmentApi["projects"]["searchEntries"],
) {
  __setEnvironmentApiOverrideForTests(CHAT_MARKDOWN_ENVIRONMENT_ID, {
    filesystem: { browse: filesystemBrowseMock },
    projects: { readFile, searchEntries },
  } as unknown as EnvironmentApi);
}

/** The editors the server found, which the file menus name. */
function installAvailableEditors(availableEditors: ServerConfig["availableEditors"]) {
  setServerConfigSnapshot({ availableEditors } as unknown as ServerConfig);
}

/** Right-clicks a chip, answers its menu with `choice`, and returns the menu. */
async function chooseFromFileMenu(chip: Element | null, choice: string | null) {
  const callsBefore = contextMenuShowMock.mock.calls.length;
  contextMenuShowMock.mockResolvedValueOnce(choice);
  chip?.dispatchEvent(
    new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 44, clientY: 88 }),
  );
  await vi.waitFor(() => {
    expect(contextMenuShowMock.mock.calls.length).toBeGreaterThan(callsBefore);
  });
  return contextMenuShowMock.mock.calls.at(-1)?.[0];
}

/**
 * Moves the pointer to a far corner. A chip that renders under a pointer an
 * earlier test left behind counts as pointed at.
 */
async function parkPointer() {
  const spot = document.createElement("div");
  spot.style.cssText = "position:fixed;right:0;bottom:0;width:4px;height:4px";
  document.body.append(spot);
  await userEvent.hover(spot);
}

/** Points at a chip and resolves with what its hover label says. */
async function hoverLabelOf(chip: Element | null): Promise<string> {
  await userEvent.hover(chip as HTMLElement);
  let text = "";
  await vi.waitFor(
    () => {
      text = document.querySelector('[data-slot="tooltip-popup"]')?.textContent ?? "";
      expect(text).not.toBe("");
    },
    { timeout: 4_000 },
  );
  return text;
}

function installClipboard() {
  const writeText = vi.fn(async (_text: string) => undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  return writeText;
}

/** A 1x1 PNG, for reads that should come back as a picture. */
const PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";

function installFilesystemBrowseEnvironment() {
  __setEnvironmentApiOverrideForTests(CHAT_MARKDOWN_ENVIRONMENT_ID, {
    filesystem: { browse: filesystemBrowseMock },
  } as unknown as EnvironmentApi);
}

describe("ChatMarkdown", () => {
  afterEach(async () => {
    setActiveFileViewerContext(null);
    useFileViewerStore.setState({
      isOpen: false,
      context: null,
      tabs: [],
      activePath: null,
      treeRevealPath: null,
      treeRevealRequestId: 0,
      revealLine: null,
      revealEndLine: null,
      revealRequestId: 0,
      coarsePointerWordWrap: null,
    });
    contextMenuShowMock.mockClear();
    openInEditorMock.mockClear();
    openInPreferredEditorMock.mockClear();
    filesystemBrowseMock.mockClear();
    __resetEnvironmentApiOverridesForTests();
    readLocalApiMock.mockClear();
    resetServerStateForTests();
    resetMediaPlaybackForTests();
    writePrimaryEnvironmentDescriptor(null);
    localStorage.clear();
    await resetTestPage();
  });

  it("renders local file links with copyable file url hrefs", async () => {
    const filePath =
      "/Users/yashsingh/p/sco/claude-code-extract/src/utils/permissions/PermissionRule.ts";
    installFilesystemBrowseEnvironment();
    const screen = await render(
      <ChatMarkdown
        text={`[PermissionRule.ts](file://${filePath})`}
        cwd="/repo/project"
        environmentId={CHAT_MARKDOWN_ENVIRONMENT_ID}
      />,
    );

    try {
      const link = page.getByRole("link", { name: "PermissionRule.ts" });
      await expect.element(link).toBeInTheDocument();
      await expect.element(link).toHaveAttribute("href", toMarkdownFileUrlHref(filePath));
      await expect.element(link).toHaveAttribute("data-entry-kind", "file");
      await vi.waitFor(() => {
        expect(filesystemBrowseMock).toHaveBeenCalledWith({
          partialPath: "/Users/yashsingh/p/sco/claude-code-extract/src/utils/permissions/",
          cwd: "/repo/project",
        });
      });
    } finally {
      await screen.unmount();
    }
  });

  it("offers external actions for Windows file links outside the active project", async () => {
    installAvailableEditors(["vscode", "file-manager"]);
    const writeText = installClipboard();
    const cwd = "C:/Users/wilfr/OneDrive/Desktop/GitHubCode/claude-dotfiles";
    const filePath = "C:/Users/wilfr/.claude/CLAUDE.md";
    const screen = await renderWithAppProviders(
      <ChatMarkdown text={`[CLAUDE.md:12](${filePath}:12)`} cwd={cwd} />,
    );

    try {
      const link = document.querySelector('a[data-workspace-scope="external"]');
      expect(link).toBeInstanceOf(HTMLAnchorElement);
      // A click leaves the app here, so the hover label says where to.
      expect(await hoverLabelOf(link)).toBe(
        `${filePath}:12Outside this project · opens in VS Code`,
      );

      // The viewer cannot show text from outside the project, so the editor
      // leads; the path copies without the line it was cited at.
      const menu = await chooseFromFileMenu(link, "copy-path");
      expect(menu).toEqual([
        { id: "open-in-editor", label: "Open in VS Code", separatorBefore: true },
        { id: "reveal", label: `Reveal in ${editorLabel("file-manager")}` },
        { id: "copy-path", label: "Copy path", separatorBefore: true },
      ]);
      await vi.waitFor(() => {
        expect(writeText).toHaveBeenCalledWith(filePath);
      });

      await chooseFromFileMenu(link, "reveal");
      await vi.waitFor(() => {
        expect(openInEditorMock).toHaveBeenCalledWith(filePath, "file-manager", cwd);
      });
    } finally {
      await screen.unmount();
    }
  });

  it("places an inline file name before its menu offers the path", async () => {
    const cwd = "/repo/project";
    installAvailableEditors(["cursor"]);
    const writeText = installClipboard();
    setActiveFileViewerContext({
      environmentId: CHAT_MARKDOWN_ENVIRONMENT_ID,
      cwd,
      threadRef: CHAT_MARKDOWN_THREAD_REF,
    });
    const searchEntries = vi.fn(async (input: { query: string }) => ({
      entries:
        input.query === "math.ts"
          ? [
              { path: "docs/math.ts.md", kind: "file" as const },
              { path: "src/lib/math.ts", kind: "file" as const },
            ]
          : [],
      truncated: false,
    }));
    installReadFileEnvironment(
      vi.fn() as unknown as EnvironmentApi["projects"]["readFile"],
      searchEntries as unknown as EnvironmentApi["projects"]["searchEntries"],
    );
    const screen = await renderWithAppProviders(
      <ChatMarkdown text="Opening `math.ts:9:4`, not `ghost.ts`." cwd={cwd} />,
    );

    try {
      const found = document.querySelector('a[data-chat-file-reference="math.ts:9:4"]');
      const menu = await chooseFromFileMenu(found, "copy-path");
      expect(menu).toEqual([
        { id: "open-viewer", label: "Open in file viewer", separatorBefore: true },
        { id: "open-in-editor", label: "Open in Cursor" },
        { id: "copy-path", label: "Copy path", separatorBefore: true },
        { id: "copy-relative-path", label: "Copy relative path" },
      ]);
      await vi.waitFor(() => {
        expect(writeText).toHaveBeenCalledWith("/repo/project/src/lib/math.ts");
      });

      // The editor gets the file the search found, at the cited line and column.
      await chooseFromFileMenu(found, "open-in-editor");
      await vi.waitFor(() => {
        expect(openInEditorMock).toHaveBeenCalledWith(
          "/repo/project/src/lib/math.ts:9:4",
          "cursor",
          cwd,
        );
      });

      // A name the project lacks offers nothing that would act on a guess.
      const missing = document.querySelector('a[data-chat-file-reference="ghost.ts"]');
      expect(await chooseFromFileMenu(missing, "copy-name")).toEqual([
        { id: "not-found", label: "Not found in this project", disabled: true },
        { id: "copy-name", label: "Copy name", separatorBefore: true },
      ]);
      await vi.waitFor(() => {
        expect(writeText).toHaveBeenLastCalledWith("ghost.ts");
      });
    } finally {
      await screen.unmount();
    }
  });

  it("looks a bare file name up when pointed at, and leaves a name the project lacks as text", async () => {
    const cwd = "/repo/project";
    setActiveFileViewerContext({
      environmentId: CHAT_MARKDOWN_ENVIRONMENT_ID,
      cwd,
      threadRef: CHAT_MARKDOWN_THREAD_REF,
    });
    // A folder literally named `lib%20old`: a found path is a name, not URL text.
    const searchEntries = vi.fn(async (input: { query: string }) => ({
      entries:
        input.query === "math.ts" ? [{ path: "src/lib%20old/math.ts", kind: "file" as const }] : [],
      truncated: false,
    }));
    installReadFileEnvironment(
      vi.fn() as unknown as EnvironmentApi["projects"]["readFile"],
      searchEntries as unknown as EnvironmentApi["projects"]["searchEntries"],
    );
    await parkPointer();
    const screen = await renderWithAppProviders(
      <ChatMarkdown
        text="Opening `math.ts:9`, not `ghost.ts`."
        cwd={cwd}
        environmentId={CHAT_MARKDOWN_ENVIRONMENT_ID}
      />,
    );

    try {
      // A transcript full of names searches for none of them until one is
      // pointed at.
      expect(searchEntries).not.toHaveBeenCalled();
      // A name reads as the code the agent wrote, not as a chip.
      const found = page.getByRole("link", { name: "math.ts:9" });
      expect(found.element().closest("code")).not.toBeNull();
      expect(found.element().classList.contains("chat-markdown-file-link")).toBe(false);
      expect(await hoverLabelOf(found.element())).toBe("project/src/lib%20old/math.ts:9");

      // Placed, it opens the file the search found without searching again.
      await found.click();
      await vi.waitFor(() => {
        expect(useFileViewerStore.getState().activePath).toBe("src/lib%20old/math.ts");
      });
      expect(searchEntries).toHaveBeenCalledTimes(1);

      // A name the project lacks is only words: no link, nothing on hover.
      const missing = page.getByRole("link", { name: "ghost.ts" });
      await userEvent.unhover(found.element());
      await userEvent.hover(missing.element());
      await expect.element(missing).not.toBeInTheDocument();
      expect(page.getByText("ghost.ts").element().closest("code")).not.toBeNull();
      expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();
    } finally {
      await screen.unmount();
    }
  });

  it("opens a bare name as the file the same message gave the full path of", async () => {
    const cwd = "/repo/project";
    setActiveFileViewerContext({
      environmentId: CHAT_MARKDOWN_ENVIRONMENT_ID,
      cwd,
      threadRef: CHAT_MARKDOWN_THREAD_REF,
    });
    const searchEntries = vi.fn(async () => ({ entries: [], truncated: false }));
    installReadFileEnvironment(
      vi.fn() as unknown as EnvironmentApi["projects"]["readFile"],
      searchEntries as unknown as EnvironmentApi["projects"]["searchEntries"],
    );
    await parkPointer();
    const screen = await renderWithAppProviders(
      <ChatMarkdown
        text={"Saved the plan to `/Users/me/notes/plan.md`.\n\nThe steps start at `plan.md:8`."}
        cwd={cwd}
        environmentId={CHAT_MARKDOWN_ENVIRONMENT_ID}
      />,
    );

    try {
      const named = page.getByRole("link", { name: "plan.md · L8" });
      expect(await hoverLabelOf(named.element())).toBe(
        "/Users/me/notes/plan.md:8Outside this project · opens in the file viewer",
      );
      await named.click();
      await vi.waitFor(() => {
        const state = useFileViewerStore.getState();
        expect(state.activePath).toBe("/Users/me/notes/plan.md");
        expect(state.revealLine).toBe(8);
      });
      // The message said where the file is, so nothing searched the project.
      expect(searchEntries).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("places a path cited from inside a subfolder, in the project folder when the worktree lacks it", async () => {
    const cwd = "/repo/worktree";
    const moduleFile = "shop/app/code/Buyfire/ReturnForm/Model/ReturnForm.php";
    setActiveFileViewerContext({
      environmentId: CHAT_MARKDOWN_ENVIRONMENT_ID,
      cwd,
      projectRoot: "/repo/project",
      threadRef: CHAT_MARKDOWN_THREAD_REF,
    });
    // The worktree predates the module; the project folder has it. Both have
    // two modules with a Helper/Data.php.
    const helpers = [
      { path: "shop/app/code/Buyfire/Analytics/Helper/Data.php", kind: "file" as const },
      { path: "shop/app/code/Buyfire/Banner/Helper/Data.php", kind: "file" as const },
    ];
    // The server finds the files each path can name.
    const searchEntries = vi.fn(async (input: { cwd: string; query: string }) => ({
      entries:
        input.query === "Helper/Data.php"
          ? helpers
          : input.query === "Model/ReturnForm.php" && input.cwd === "/repo/project"
            ? [{ path: moduleFile, kind: "file" as const }]
            : [],
      truncated: false,
      match: "path-ending" as const,
    }));
    const readFile = vi.fn();
    installReadFileEnvironment(
      readFile as unknown as EnvironmentApi["projects"]["readFile"],
      searchEntries as unknown as EnvironmentApi["projects"]["searchEntries"],
    );
    await parkPointer();
    const screen = await renderWithAppProviders(
      <ChatMarkdown
        text="Compare `Model/ReturnForm.php:12` with `Helper/Data.php`."
        cwd={cwd}
        environmentId={CHAT_MARKDOWN_ENVIRONMENT_ID}
      />,
    );

    try {
      const found = page.getByRole("link", { name: "ReturnForm.php · L12" });
      await userEvent.hover(found.element());
      await vi.waitFor(() => {
        expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toBe(
          `/repo/project/${moduleFile}:12Not in this worktree · opens the project folder's copy`,
        );
      });
      await found.click();
      await vi.waitFor(() => {
        const state = useFileViewerStore.getState();
        expect(state.activePath).toBe(`/repo/project/${moduleFile}`);
        expect(state.revealLine).toBe(12);
      });
      // The worktree first, then the project folder.
      expect(searchEntries.mock.calls.map(([input]) => input.cwd)).toEqual([cwd, "/repo/project"]);

      // Two files end in this path, and nothing says which one the agent meant.
      const ambiguous = document.querySelector(
        'a[data-chat-file-reference="Helper/Data.php"]',
      ) as HTMLElement;
      await userEvent.unhover(found.element());
      await userEvent.hover(ambiguous);
      await vi.waitFor(() => {
        expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(
          "More than one file matches · ask the agent for the full path",
        );
      });
      expect(await chooseFromFileMenu(ambiguous, null)).toEqual([
        { id: "not-found", label: "More than one file matches", disabled: true },
        { id: "copy-name", label: "Copy name", separatorBefore: true },
      ]);
    } finally {
      await screen.unmount();
    }
  });

  it("opens a file outside the project in the file viewer, and says so", async () => {
    setActiveFileViewerContext({
      environmentId: CHAT_MARKDOWN_ENVIRONMENT_ID,
      cwd: "/repo/project",
      threadRef: CHAT_MARKDOWN_THREAD_REF,
    });
    await parkPointer();
    const screen = await renderWithAppProviders(
      <ChatMarkdown
        text="Updated `/Users/me/.claude/CLAUDE.md:4`."
        cwd="/repo/project"
        environmentId={CHAT_MARKDOWN_ENVIRONMENT_ID}
      />,
    );

    try {
      const chip = document.querySelector('a[data-workspace-scope="external"]');
      expect(await hoverLabelOf(chip)).toBe(
        "/Users/me/.claude/CLAUDE.md:4Outside this project · opens in the file viewer",
      );
      await page.getByRole("link", { name: "CLAUDE.md · L4" }).click();
      await vi.waitFor(() => {
        const state = useFileViewerStore.getState();
        expect(state.activePath).toBe("/Users/me/.claude/CLAUDE.md");
        expect(state.revealLine).toBe(4);
      });
      expect(openInPreferredEditorMock).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("keeps another computer's files out of this computer's apps", async () => {
    installAvailableEditors(["vscode", "file-manager"]);
    writePrimaryEnvironmentDescriptor({
      environmentId: EnvironmentId.make("environment-this-mac"),
      label: "This Mac",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.8.0",
      capabilities: { repositoryIdentity: true },
    });
    const screen = await renderWithAppProviders(
      <ChatMarkdown
        text="[notes.txt](C:/Users/wilfr/Desktop/notes.txt)"
        cwd="C:/Users/wilfr/badcode"
        environmentId={CHAT_MARKDOWN_ENVIRONMENT_ID}
        threadId={CHAT_MARKDOWN_THREAD_ID}
      />,
    );

    try {
      const link = document.querySelector('a[data-workspace-scope="external"]');
      expect(await hoverLabelOf(link)).toBe(
        "C:/Users/wilfr/Desktop/notes.txtOn another computer · right-click to copy the path",
      );
      expect(await chooseFromFileMenu(link, null)).toEqual([
        { id: "copy-path", label: "Copy path", separatorBefore: true },
      ]);

      const addToast = vi.spyOn(toastManager, "add");
      await page.getByRole("link", { name: "notes.txt" }).click();
      expect(addToast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Couldn't open this file here" }),
      );
      addToast.mockRestore();
      expect(openInPreferredEditorMock).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("links web addresses, including dev servers written without a scheme", async () => {
    const screen = await render(
      <ChatMarkdown
        text="See [the docs](https://example.com/docs), [the app](localhost:4173), or open localhost:5173 now."
        cwd="/repo/project"
        environmentId={CHAT_MARKDOWN_ENVIRONMENT_ID}
        threadId={CHAT_MARKDOWN_THREAD_ID}
      />,
    );

    try {
      const docsLink = page.getByRole("link", { name: "the docs" });
      await expect.element(docsLink).toHaveAttribute("href", "https://example.com/docs");
      await expect.element(docsLink).toHaveAttribute("target", "_blank");

      const devServerLink = page.getByRole("link", { name: "localhost:5173" });
      await expect.element(devServerLink).toHaveAttribute("href", "http://localhost:5173");

      const markdownDevServerLink = page.getByRole("link", { name: "the app" });
      await expect.element(markdownDevServerLink).toHaveAttribute("href", "http://localhost:4173");

      document
        .querySelector<HTMLAnchorElement>('a[href="https://example.com/docs"]')
        ?.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 24,
            clientY: 48,
          }),
        );
      await vi.waitFor(() => {
        expect(contextMenuShowMock).toHaveBeenCalledWith(
          [
            { id: "open-external", label: "Open in external browser" },
            { id: "copy-link", label: "Copy link address" },
          ],
          { x: 24, y: 48 },
        );
      });
    } finally {
      await screen.unmount();
    }
  });

  it("opens file links in the active project file viewer before using external editors", async () => {
    const cwd = "/repo/project";
    const filePath = "/repo/project/src/utils/permissions/PermissionRule.ts";
    setActiveFileViewerContext({
      environmentId: CHAT_MARKDOWN_ENVIRONMENT_ID,
      cwd,
      threadRef: CHAT_MARKDOWN_THREAD_REF,
    });
    const screen = await render(
      <ChatMarkdown text={`[PermissionRule.ts:7](file://${filePath}#L7)`} cwd={cwd} />,
    );

    try {
      const link = page.getByRole("link", { name: /PermissionRule\.ts.*L7/ });
      await expect.element(link).toBeInTheDocument();

      await link.click();

      await vi.waitFor(() => {
        const state = useFileViewerStore.getState();
        expect(state.isOpen).toBe(true);
        expect(state.activePath).toBe("src/utils/permissions/PermissionRule.ts");
        expect(state.revealLine).toBe(7);
      });
      expect(openInPreferredEditorMock).not.toHaveBeenCalled();
      expect(openInEditorMock).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("opens Git Bash Windows absolute file links in the active project file viewer", async () => {
    const cwd = "C:/Users/wilfr/OneDrive/Desktop/GitHubCode/badcode";
    const filePath = "/c/Users/wilfr/OneDrive/Desktop/GitHubCode/badcode/AGENTS.md";
    setActiveFileViewerContext({
      environmentId: CHAT_MARKDOWN_ENVIRONMENT_ID,
      cwd,
      threadRef: CHAT_MARKDOWN_THREAD_REF,
    });
    const screen = await render(
      <ChatMarkdown text={`[AGENTS.md:87](file://${filePath}#L87)`} cwd={cwd} />,
    );

    try {
      const link = page.getByRole("link", { name: /AGENTS\.md.*L87/ });
      await expect.element(link).toBeInTheDocument();

      await link.click();

      await vi.waitFor(() => {
        const state = useFileViewerStore.getState();
        expect(state.isOpen).toBe(true);
        expect(state.activePath).toBe("AGENTS.md");
        expect(state.revealLine).toBe(87);
      });
      expect(openInPreferredEditorMock).not.toHaveBeenCalled();
      expect(openInEditorMock).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  it("recognizes angle-bracketed absolute directory paths with spaces", async () => {
    const cwd = "/Users/will/Threadlines Marketing Studio";
    const directoryPath = "/Users/will/Threadlines Marketing Studio/Captures/Exports/";
    const resolvedDirectoryPath = directoryPath.slice(0, -1);
    filesystemBrowseMock.mockResolvedValueOnce({
      parentPath: "/Users/will/Threadlines Marketing Studio/Captures",
      entries: [{ name: "Exports", fullPath: resolvedDirectoryPath }],
    });
    installFilesystemBrowseEnvironment();
    setActiveFileViewerContext({
      environmentId: CHAT_MARKDOWN_ENVIRONMENT_ID,
      cwd,
      threadRef: CHAT_MARKDOWN_THREAD_REF,
    });
    const screen = await render(
      <ChatMarkdown
        text={`[Exports](<${directoryPath}>)`}
        cwd={cwd}
        environmentId={CHAT_MARKDOWN_ENVIRONMENT_ID}
      />,
    );

    try {
      const link = page.getByRole("link", { name: "Exports" });
      await expect.element(link).toBeInTheDocument();
      await expect.element(link).toHaveAttribute("href", toMarkdownFileUrlHref(directoryPath));
      await expect.element(link).toHaveAttribute("data-entry-kind", "directory");
      expect(filesystemBrowseMock).toHaveBeenCalledWith({
        partialPath: "/Users/will/Threadlines Marketing Studio/Captures/",
        cwd,
      });

      await link.click();
      await vi.waitFor(() => {
        expect(useFileViewerStore.getState()).toMatchObject({
          isOpen: true,
          activePath: null,
          tabs: [],
          treeRevealPath: "Captures/Exports",
        });
      });
      expect(openInEditorMock).not.toHaveBeenCalled();
      expect(openInPreferredEditorMock).not.toHaveBeenCalled();
    } finally {
      await screen.unmount();
    }
  });

  /** Prose that cites one file as a backticked path, another as a markdown link,
   *  and a tool name that is not a file at all. */
  const MIXED_REFERENCE_PROSE =
    "The gutter is set in `apps/web/src/components/chat/AgentsPanel.tsx:300`, and " +
    "[AgentsPanel.tsx](file:///repo/project/docs/AgentsPanel.tsx) documents it. " +
    "Call `spawn_agent` to start one.";

  it("renders inline-code file references as the chip a file link gets", async () => {
    const cwd = "/repo/project";
    setActiveFileViewerContext({
      environmentId: CHAT_MARKDOWN_ENVIRONMENT_ID,
      cwd,
      threadRef: CHAT_MARKDOWN_THREAD_REF,
    });
    const screen = await renderWithAppProviders(
      <ChatMarkdown text={MIXED_REFERENCE_PROSE} cwd={cwd} />,
    );

    try {
      // Both citations went through one pre-pass, so the two namesakes carry the
      // parent suffix that tells them apart -- the inline one included.
      const chip = page.getByRole("link", { name: "AgentsPanel.tsx · components/chat · L300" });
      await expect.element(chip).toBeInTheDocument();
      await expect
        .element(page.getByRole("link", { name: "AgentsPanel.tsx · project/docs" }))
        .toBeInTheDocument();

      // The tool name is the only thing left as inline code.
      expect(
        [...document.querySelectorAll(".chat-markdown code")].map((el) => el.textContent),
      ).toEqual(["spawn_agent"]);

      await chip.click();
      await vi.waitFor(() => {
        const state = useFileViewerStore.getState();
        expect(state.isOpen).toBe(true);
        expect(state.activePath).toBe("apps/web/src/components/chat/AgentsPanel.tsx");
        expect(state.revealLine).toBe(300);
      });
    } finally {
      await screen.unmount();
    }
  });

  it("leaves dotted event and telemetry identifiers as ordinary inline code", async () => {
    const screen = await render(
      <ChatMarkdown
        text="The stream reports `tool.started`, `tool.output.updated`, and `telemetry.step`."
        cwd="/repo/project"
      />,
    );

    try {
      expect(
        [...document.querySelectorAll(".chat-markdown code")].map((element) =>
          element.textContent?.trim(),
        ),
      ).toEqual(["tool.started", "tool.output.updated", "telemetry.step"]);
      expect(document.querySelector(".chat-markdown-file-link")).toBeNull();
    } finally {
      await screen.unmount();
    }
  });

  it("keeps references as written while a search hit is highlighted", async () => {
    // A chip drops the highlight and shortens the path, so the characters the
    // reader searched for could leave the page entirely.
    const screen = await render(
      <ChatMarkdown
        text={MIXED_REFERENCE_PROSE}
        cwd="/repo/project"
        searchHighlightQuery="components/chat"
      />,
    );

    try {
      await expect
        .element(
          page.getByRole("button", { name: "apps/web/src/components/chat/AgentsPanel.tsx:300" }),
        )
        .toBeInTheDocument();
      // The searched characters are still on the page, which a shortened label
      // could not promise.
      expect(document.body.textContent).toContain("components/chat");
    } finally {
      await screen.unmount();
    }
  });

  it("opens the thread's own pull request in its tab and leaves deeper links alone", async () => {
    const { open } = THREAD_PULL_REQUEST_LINK;
    const pullRequestUrl = THREAD_PULL_REQUEST_URL;
    open.mockClear();
    const screen = await render(
      <ThreadPullRequestLinkContext.Provider value={THREAD_PULL_REQUEST_LINK}>
        <ChatMarkdown
          text={`Opened [the PR](${pullRequestUrl}); see [its files](${pullRequestUrl}/files).`}
          cwd="/repo/project"
          environmentId={CHAT_MARKDOWN_ENVIRONMENT_ID}
          threadId={CHAT_MARKDOWN_THREAD_ID}
        />
      </ThreadPullRequestLinkContext.Provider>,
    );

    // A click the link leaves alone bubbles past React's root to the window,
    // still unclaimed; catching it there keeps the test page from actually
    // leaving. A click the link claims is stopped before it gets here.
    let leftAlone = false;
    const observeClick = (event: Event) => {
      leftAlone = !event.defaultPrevented;
      event.preventDefault();
    };
    window.addEventListener("click", observeClick);

    try {
      // Both links are chips now, so their text is the number the chip prints
      // followed by the words the author wrote.
      const click = (name: string) => {
        const anchor = Array.from(document.querySelectorAll("a")).find((candidate) =>
          candidate.textContent?.includes(name),
        );
        if (!anchor) {
          throw new Error(`No link named ${name}`);
        }
        leftAlone = false;
        return anchor.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      };

      expect(click("the PR")).toBe(false);
      expect(open).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenLastCalledWith(223);

      click("its files");
      expect(leftAlone).toBe(true);
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("click", observeClick);
      await screen.unmount();
    }
  });

  it("names another computer's setting without linking to this computer's", async () => {
    const otherComputer = EnvironmentId.make("environment-other-computer");
    writePrimaryEnvironmentDescriptor({
      environmentId: otherComputer,
      label: "This PC",
      platform: { os: "windows", arch: "x64" },
      serverVersion: "0.8.0",
      capabilities: { repositoryIdentity: true },
    });
    const savedBefore = useSavedEnvironmentRegistryStore.getState().byId;
    useSavedEnvironmentRegistryStore.setState({
      byId: {
        [CHAT_MARKDOWN_ENVIRONMENT_ID]: {
          environmentId: CHAT_MARKDOWN_ENVIRONMENT_ID,
          label: "Mac mini",
          wsBaseUrl: "ws://mac-mini.local",
          httpBaseUrl: "http://mac-mini.local",
          createdAt: new Date().toISOString(),
          lastConnectedAt: null,
        },
      },
    });
    const screen = await renderWithAppProviders(
      <ChatMarkdown
        text="Turn on [Agents can start threads](threadlines-place:threads.agentThreads) and check [Alerts](threadlines-place:general.alerts)."
        cwd="/repo/project"
        environmentId={CHAT_MARKDOWN_ENVIRONMENT_ID}
        threadId={CHAT_MARKDOWN_THREAD_ID}
      />,
    );

    try {
      // This device's alerts open here; the thread's computer's switch is over there.
      await expect.element(page.getByRole("link", { name: "Alerts" })).toBeVisible();
      const elsewhere = document.querySelector<HTMLElement>(
        '[data-place-link="threads.agentThreads"]',
      );
      expect(elsewhere?.tagName).toBe("SPAN");
      expect(elsewhere?.getAttribute("aria-disabled")).toBe("true");
      await parkPointer();
      expect(await hoverLabelOf(elsewhere)).toBe("In Threadlines on Mac mini");
    } finally {
      useSavedEnvironmentRegistryStore.setState({ byId: savedBefore });
      await screen.unmount();
    }
  });

  it("renders Codex inline visualization directives in a script-only sandbox", async () => {
    const readVisualization = vi.fn(async () => ({
      file: "connection-map.html",
      contents: '<div id="connection-map"><button type="button">Explore</button></div>',
      sizeBytes: 72,
    }));
    __setEnvironmentApiOverrideForTests(CHAT_MARKDOWN_ENVIRONMENT_ID, {
      visualizations: { read: readVisualization },
    } as unknown as EnvironmentApi);
    const screen = await render(
      <ChatMarkdown
        text={'Overview\n\n::codex-inline-vis{file="connection-map.html"}'}
        cwd="/repo/project"
        environmentId={CHAT_MARKDOWN_ENVIRONMENT_ID}
        threadId={CHAT_MARKDOWN_THREAD_ID}
      />,
    );

    try {
      await vi.waitFor(() => {
        expect(readVisualization).toHaveBeenCalledWith({
          threadId: CHAT_MARKDOWN_THREAD_ID,
          file: "connection-map.html",
        });
      });
      const iframe = await vi.waitFor(() => {
        const element = document.querySelector<HTMLIFrameElement>(
          'iframe[title="Interactive visualization: connection map"]',
        );
        expect(element).not.toBeNull();
        return element;
      });
      expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
      expect(iframe?.getAttribute("sandbox")).not.toContain("allow-same-origin");
      expect(iframe?.srcdoc).toContain("Content-Security-Policy");
      expect(iframe?.srcdoc).toContain('id="connection-map"');
      expect(document.body.textContent).not.toContain("::codex-inline-vis");
    } finally {
      await screen.unmount();
    }
  });

  it("grows a streaming message without remounting the DOM it already rendered", async () => {
    const opening = "Reading [the plan](https://example.com/plan) now";
    const screen = await render(<ChatMarkdown text={opening} cwd="/repo/project" isStreaming />);

    try {
      const paragraph = document.querySelector<HTMLParagraphElement>(".chat-markdown p");
      expect(paragraph?.textContent).toContain("Reading");
      const link = paragraph!.querySelector("a");
      expect(link).not.toBeNull();

      await screen.rerender(
        <ChatMarkdown
          text={`${opening} and checking the rest of it.`}
          cwd="/repo/project"
          isStreaming
        />,
      );
      await vi.waitFor(() => {
        expect(document.querySelector(".chat-markdown p")?.textContent).toContain(
          "checking the rest of it",
        );
      });

      // The delta appended text; it did not rebuild the paragraph around it.
      expect(paragraph!.isConnected).toBe(true);
      expect(document.querySelector(".chat-markdown p")).toBe(paragraph);
      expect(paragraph!.querySelector("a")).toBe(link);
    } finally {
      await screen.unmount();
    }
  });

  it("shows a finished code block whole while its coloring is still behind", async () => {
    // A cold worker can spend seconds on its first grammar. Holding its mail
    // after the first piece of code stands in for that.
    const held: Array<() => void> = [];
    let sawCode = false;
    const postMessage = Worker.prototype.postMessage;
    const workerMail = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
      this: Worker,
      ...message: unknown[]
    ) {
      const send = () => postMessage.apply(this, message as [unknown, StructuredSerializeOptions]);
      const { kind } = message[0] as { kind?: string };
      if (sawCode) {
        held.push(send);
        return;
      }
      sawCode = kind === "stream-append";
      send();
    });
    const code = `const first = 1;\nconst second = 2;\nconst third = "three";`;
    const blockText = () => document.querySelector(".chat-markdown pre")?.textContent?.trimEnd();
    const coloredText = () =>
      [...document.querySelectorAll(".chat-markdown-shiki .line")]
        .map((line) => line.textContent)
        .join("\n")
        .trimEnd();
    const screen = await render(
      <ChatMarkdown text={"```ts\nconst first"} cwd="/repo/project" isStreaming />,
    );

    try {
      await vi.waitFor(() => expect(coloredText()).toBe("const first"), { timeout: 10_000 });

      await screen.rerender(
        <ChatMarkdown text={`\`\`\`ts\n${code}\n\`\`\``} cwd="/repo/project" />,
      );
      await vi.waitFor(() => expect(blockText()).toBe(code));
      expect(coloredText()).toBe("const first");

      workerMail.mockRestore();
      for (const send of held.splice(0)) send();
      await vi.waitFor(() => expect(coloredText()).toBe(code), { timeout: 10_000 });
      expect(blockText()).toBe(code);
    } finally {
      workerMail.mockRestore();
      await screen.unmount();
    }
  });

  it("draws math the ways models write it and leaves prices and shell variables alone", async () => {
    const text = [
      "Sorting is $O(n \\log n)$ and \\(a+b\\) is short.",
      "",
      "\\[",
      "\\int_0^1 x\\,dx",
      "\\]",
      "",
      "It costs $5 and $10, and $HOME/$USER is a path.",
    ].join("\n");
    const screen = await render(<ChatMarkdown text={text} cwd="/repo" />);
    try {
      // KaTeX is a chunk of its own: its first load on a busy CI runner can
      // outlast waitFor's one second.
      await vi.waitFor(
        () => {
          expect(document.querySelectorAll(".chat-markdown-math .katex")).toHaveLength(2);
          expect(
            document.querySelector(".chat-markdown-math-display .katex-display"),
          ).not.toBeNull();
        },
        { timeout: 10_000 },
      );
      // The drawn formula keeps its TeX for screen readers and copying.
      expect(document.querySelector(".chat-markdown-math annotation")?.textContent).toBe(
        "O(n \\log n)",
      );
      expect(document.body.textContent).toContain(
        "It costs $5 and $10, and $HOME/$USER is a path.",
      );
    } finally {
      await screen.unmount();
    }
  });

  it("shows a picture for an image path an agent wrote in prose", async () => {
    const readFile = vi.fn(async (_input: { cwd: string; relativePath: string }) => ({
      kind: "image" as const,
      relativePath: "../Temp/shot.png",
      mimeType: "image/png",
      base64: PIXEL_PNG_BASE64,
      size: 70,
    }));
    installReadFileEnvironment(readFile as unknown as EnvironmentApi["projects"]["readFile"]);

    const screen = await renderWithAppProviders(
      <ChatMarkdown
        text="Saved the screenshot to /tmp/Temp/shot.png for review."
        cwd="/tmp/project"
        environmentId={CHAT_MARKDOWN_ENVIRONMENT_ID}
      />,
    );

    try {
      const thumbnail = page.getByRole("img", { name: "shot.png" });
      await expect.element(thumbnail).toBeInTheDocument();
      await expect
        .element(thumbnail)
        .toHaveAttribute("src", `data:image/png;base64,${PIXEL_PNG_BASE64}`);
      // The chip stays under the picture and still opens the file.
      await expect.element(page.getByRole("link", { name: "shot.png" })).toBeInTheDocument();
      // Asked for by its absolute path, as the file viewer opens it, so the
      // two share one read (and a picture on another drive still loads).
      expect(readFile.mock.calls[0]?.[0]).toEqual({
        cwd: "/tmp/project",
        relativePath: "/tmp/Temp/shot.png",
        documents: true,
      });
    } finally {
      await screen.unmount();
    }
  });

  it("shows only the chip when a referenced image is gone", async () => {
    const readFile = vi.fn(async () => ({
      kind: "missing" as const,
      relativePath: "shots/gone.png",
    }));
    installReadFileEnvironment(readFile as unknown as EnvironmentApi["projects"]["readFile"]);

    const screen = await renderWithAppProviders(
      <ChatMarkdown
        text="![before](shots/gone.png)"
        cwd="/repo/project"
        environmentId={CHAT_MARKDOWN_ENVIRONMENT_ID}
      />,
    );

    try {
      const chip = page.getByRole("link", { name: "before" });
      await expect.element(chip).toBeInTheDocument();
      // The chip says the file is gone; no thumbnail and no error box.
      await expect.element(chip, { timeout: 5_000 }).toHaveAttribute("data-missing");
      expect(readFile).toHaveBeenCalled();
      expect(document.querySelector('img[alt="before"]')).toBeNull();
      expect(document.querySelector('button[aria-label="Preview before"]')).toBeNull();
    } finally {
      await screen.unmount();
    }
  });

  it("finds an image cited by bare name wherever the project keeps it", async () => {
    const cwd = "/repo/project";
    setActiveFileViewerContext({
      environmentId: CHAT_MARKDOWN_ENVIRONMENT_ID,
      cwd,
      threadRef: CHAT_MARKDOWN_THREAD_REF,
    });
    // Search order puts a fuzzy lookalike first; only the exact name counts.
    const searchEntries = vi.fn(async () => ({
      entries: [
        { path: "docs/home-old.png", kind: "file" as const },
        { path: "docs/shots/home.png", kind: "file" as const },
      ],
      truncated: false,
    }));
    const readFile = vi.fn(async (input: { cwd: string; relativePath: string }) => ({
      kind: "image" as const,
      relativePath: input.relativePath,
      mimeType: "image/png",
      base64: PIXEL_PNG_BASE64,
      size: 70,
    }));
    installReadFileEnvironment(
      readFile as unknown as EnvironmentApi["projects"]["readFile"],
      searchEntries as unknown as EnvironmentApi["projects"]["searchEntries"],
    );

    const screen = await renderWithAppProviders(
      <ChatMarkdown
        text="The new layout is in `home.png`."
        cwd={cwd}
        environmentId={CHAT_MARKDOWN_ENVIRONMENT_ID}
      />,
    );

    try {
      await expect
        .element(page.getByRole("img", { name: "home.png" }), { timeout: 5_000 })
        .toBeInTheDocument();
      expect(readFile.mock.calls.map(([input]) => input.relativePath)).toEqual([
        "docs/shots/home.png",
      ]);

      // Placed, the chip opens that file itself instead of searching again.
      await page.getByRole("link", { name: "home.png" }).click();
      await vi.waitFor(() => {
        expect(useFileViewerStore.getState().activePath).toBe("docs/shots/home.png");
      });
      expect(searchEntries).toHaveBeenCalledTimes(1);
    } finally {
      await screen.unmount();
    }
  });
});

/**
 * Find in chat counts matches from a model of what ChatMarkdown draws
 * (chatFindText) and paints them on what it actually drew (chatFindDom). The
 * two must agree block for block, or the count and the highlights drift
 * apart. This renders documents covering what the renderer turns into
 * something else and compares the model with the drawn text.
 */
describe("find in chat reads what ChatMarkdown draws", () => {
  const normalize = (blocks: ReadonlyArray<string>) =>
    blocks.map((block) => block.replace(/\s+/g, " ").trim());

  const corpus: ReadonlyArray<{ readonly name: string; readonly text: string }> = [
    {
      name: "prose, emphasis, entities and escapes",
      text: "Plain *em* and **strong** and ~~struck~~ text.\n\nAT&amp;T and \\*stars\\* and a\nsoft break.\n\nLine one  \nline two after a hard break.",
    },
    {
      name: "links and chips",
      text: [
        "See [the docs](https://example.com/guide) and <https://example.com/bare>.",
        "",
        "Open [the reader](/repo/src/reader.ts), `src/writer.ts:12` and `src/a/index.ts` beside `src/b/index.ts`.",
        "",
        "Merged [Fix the flake](https://github.com/acme/app/pull/12) and https://github.com/acme/app/pull/13 too.",
        "",
        "Turn on [Agents can start threads](threadlines-place:threads.agentThreads), [](threadlines-place:fleet.worksWith) and [the old switch](threadlines-place:threads.renamedSince).",
        "",
        "Decided in [Sign the build](threadlines-chat:mac/thread-1), [](threadlines-chat:mac/thread-2) and [a cut link](threadlines-chat:mac).",
        "",
        "Plain `inline code` and `http://localhost:5173/app` and http://localhost:3000 bare.",
      ].join("\n"),
    },
    {
      name: "lists, quotes, headings and tables",
      text: [
        "# Heading one",
        "",
        "- tight item",
        "- tight item with **bold**",
        "  - nested item",
        "",
        "1. loose item",
        "",
        "   second paragraph of the loose item",
        "",
        "2. another loose item",
        "",
        "> quoted line",
        "> still quoted",
        "",
        "| Step | Result |",
        "| --- | --- |",
        "| build | ok |",
        "| test | `3 failed` |",
        "",
        "---",
        "",
        "## Heading two",
      ].join("\n"),
    },
    {
      name: "code and raw HTML",
      text: [
        "```ts",
        "export function answer(): number {",
        "  return 42;",
        "}",
        "```",
        "",
        "Inline <b>tags</b> stay as text, and so does a block:",
        "",
        "<div>",
        "block html",
        "</div>",
      ].join("\n"),
    },
    {
      name: "math and diagrams",
      text: [
        "Sorting costs $O(n \\log n)$, not $5 or $10.",
        "",
        "$$",
        "\\sum_{i=1}^n i",
        "$$",
        "",
        "```mermaid",
        "flowchart LR",
        "  Start --> Done",
        "```",
        "",
        "And the end.",
      ].join("\n"),
    },
    {
      name: "images and skills",
      text: [
        "A remote image ![a flow diagram](https://example.invalid/flow.png) in a sentence.",
        "",
        "Run $review-pr next, then $unknown-skill.",
        "",
        "Example <!-- $review-pr --> end.",
      ].join("\n"),
    },
  ];

  for (const document of corpus) {
    it(`agrees on ${document.name}`, async () => {
      const skills = [{ name: "review-pr", displayName: "Review PR" }];
      const screen = await renderWithAppProviders(
        <div data-timeline-row-id="row">
          <div data-chat-find-body="">
            <ChatMarkdown
              text={document.text}
              cwd="/repo"
              environmentId={CHAT_MARKDOWN_ENVIRONMENT_ID}
              threadId={CHAT_MARKDOWN_THREAD_ID}
              skills={skills}
            />
          </div>
        </div>,
      );
      try {
        const expected = normalize(
          findableMarkdownBlocks({
            text: document.text,
            cwd: "/repo",
            skills,
            isStreaming: false,
            visualizations: true,
          }),
        );
        expect(expected.length).toBeGreaterThan(1);
        const row = window.document.querySelector('[data-timeline-row-id="row"]')!;
        // Code highlights and failed images land a few frames late.
        await vi.waitFor(() => {
          expect(normalize(readDrawnBlocks(row).map((block) => block.text))).toEqual(expected);
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(normalize(readDrawnBlocks(row).map((block) => block.text))).toEqual(expected);
      } finally {
        await screen.unmount();
      }
    });
  }
});

describe("ChatMarkdown code block commands", () => {
  const REPLY = MessageId.make("reply-1");
  const actionsWith = (runs: ReadonlyArray<OrchestrationCommandRun> = []): CommandRunActions => ({
    supported: true,
    followsInserts: true,
    dialect: "posix",
    cwdLabel: "~/repo",
    runs,
    startRun: vi.fn(async () => undefined),
    sendOutput: vi.fn(),
    setRequestDismissed: vi.fn(),
    showTerminal: vi.fn(),
    terminalLabel: () => "Terminal 2",
    agentLabel: () => "Codex",
  });
  const renderReply = (text: string, actions: CommandRunActions) =>
    renderWithAppProviders(
      <CommandRunActionsContext value={actions}>
        <CodeBlockRunScopeContext value={{ messageId: REPLY, participantId: null, text }}>
          <ChatMarkdown text={text} cwd="/repo" />
        </CodeBlockRunScopeContext>
      </CommandRunActionsContext>,
    );

  afterEach(async () => {
    await resetTestPage();
  });

  it("runs an everyday command, and only puts a risky one in the terminal", async () => {
    const actions = actionsWith();
    const screen = await renderReply(
      "Run this:\n\n```bash\n# deps\npnpm install\n```\n\nThen:\n\n```bash\ngit reset --hard origin/main\n```\n",
      actions,
    );
    try {
      await page.getByRole("button", { name: "Run in terminal" }).click();
      expect(actions.startRun).toHaveBeenCalledWith({
        command: "pnpm install",
        mode: "run",
        source: { kind: "message", messageId: REPLY },
      });
      await expect.element(page.getByText("Throws away uncommitted changes.")).toBeInTheDocument();
      await page.getByRole("button", { name: "Put in terminal" }).click();
      expect(actions.startRun).toHaveBeenLastCalledWith({
        command: "git reset --hard origin/main",
        mode: "insert",
        source: { kind: "message", messageId: REPLY },
      });
    } finally {
      await screen.unmount();
    }
  });

  it("finds a command in a block that names no shell, and skips a title", async () => {
    const actions: CommandRunActions = { ...actionsWith(), dialect: "powershell" };
    // The indented block is a code block too, but the server only reads
    // fenced ones, so it gets no button the server would refuse.
    const screen = await renderReply(
      "Push it:\n\n```\ngit push -u origin feat/board\n```\n\nTitle:\n\n```\nOne Board field per card\n```\n\nOr:\n\n    git status\n",
      actions,
    );
    try {
      await page.getByRole("button", { name: "Put in terminal" }).click();
      expect(actions.startRun).toHaveBeenCalledWith({
        command: "git push -u origin feat/board",
        mode: "insert",
        source: { kind: "message", messageId: REPLY },
      });
      expect(document.querySelectorAll(".chat-markdown-run-button")).toHaveLength(1);
    } finally {
      await screen.unmount();
    }
  });

  it("shows how the block's last run went and sends its output", async () => {
    const runId = CommandRunId.make("run-1");
    const actions = actionsWith([
      {
        runId,
        terminalId: "terminal-run",
        mode: "run",
        dialect: "posix",
        command: "pnpm install",
        source: { kind: "message", messageId: REPLY },
        turnId: TurnId.make("turn-1"),
        participantId: null,
        cwd: "/repo",
        autoSend: false,
        status: "finished",
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:14.000Z",
        exitCode: 0,
        error: null,
        hasOutput: true,
        heldReason: null,
        outputSentAt: null,
        outputMessageId: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:14.000Z",
      },
    ]);
    const screen = await renderReply("```bash\npnpm install\n```\n", actions);
    try {
      await expect.element(page.getByText("Finished in Terminal 2 · 14s")).toBeInTheDocument();
      await page.getByRole("button", { name: "Send output to Codex" }).click();
      expect(actions.sendOutput).toHaveBeenCalledWith(runId);
      await page.getByRole("button", { name: "Show terminal" }).click();
      expect(actions.showTerminal).toHaveBeenCalledWith("terminal-run");
      await expect.element(page.getByRole("button", { name: "Run again" })).toBeInTheDocument();
    } finally {
      await screen.unmount();
    }
  });

  it("leaves code blocks alone outside a settled agent reply", async () => {
    const screen = await renderWithAppProviders(
      <CommandRunActionsContext value={actionsWith()}>
        <ChatMarkdown text={"```bash\npnpm install\n```\n"} cwd="/repo" />
      </CommandRunActionsContext>,
    );
    try {
      await expect
        .element(page.getByRole("button", { name: "Copy code block" }))
        .toBeInTheDocument();
      expect(document.querySelector(".chat-markdown-run-button")).toBeNull();
    } finally {
      await screen.unmount();
    }
  });
});
