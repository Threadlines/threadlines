import "../index.css";

import { createAgentClips } from "./browser/agentClips";
import type { DesktopBridge } from "@threadlines/contracts";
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
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { type ReactElement, type ReactNode, useEffect, useState } from "react";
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
import { ExpandedImageViewerHost } from "./chat/ExpandedImageViewerHost";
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
import { usePlaceArrival } from "../hooks/usePlaceArrival";
import { resetServerStateForTests, setServerConfigSnapshot } from "../rpc/serverState";
import { resetMediaPlaybackForTests } from "../lib/mediaPlayback";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { editorLabel } from "./EditorOpenOptions";
import { toastManager } from "./ui/toast";
import { chooseTheme } from "../theme/themeStore";
import { composite, contrastRatio, type Rgba } from "@threadlines/shared/themeColor";
import { parseCssColor } from "./theme/ui/themeInspect";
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

async function waitForProductionStyles() {
  await vi.waitFor(() => {
    expect(
      getComputedStyle(document.documentElement).getPropertyValue("--background").trim(),
    ).not.toBe("");
  });
}

function styleOf(selector: string) {
  return getComputedStyle(document.querySelector(selector)!);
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

  it("steps headings down to body size and keeps them close to their text", async () => {
    await render(
      <>
        <span className="text-foreground" />
        <span className="text-muted-foreground" />
        <ChatMarkdown
          cwd="/repo"
          text={
            "# Title\n\n## **Section**\n\nBody\n\n### Detail\n\n#### Four\n\n##### Five\n\n###### Six"
          }
        />
        <div data-settled-note="true">
          <ChatMarkdown cwd="/repo" text="# Progress" />
        </div>
      </>,
    );
    await waitForProductionStyles();

    expect(styleOf(".chat-markdown p").fontSize).toBe("14px");
    for (const [index, size] of [18, 16, 15, 14, 13, 13].entries()) {
      const heading = styleOf(`.chat-markdown h${index + 1}`);
      expect(parseFloat(heading.fontSize)).toBeCloseTo(size);
      expect(heading.fontWeight).toBe(index === 5 ? "500" : "600");
      expect(heading.color).toBe(
        styleOf(index === 5 ? ".text-muted-foreground" : ".text-foreground").color,
      );
    }
    expect(styleOf("h2 strong").fontWeight).toBe("600");
    expect(styleOf("h1").marginTop).toBe("0px");
    expect(styleOf("h1 + h2").marginTop).toBe("6px");
    expect(styleOf("h2 + p").marginTop).toBe("0px");
    expect(styleOf("p + h3").marginTop).toBe("18px");
    expect(styleOf("h6").marginBottom).toBe("0px");
    expect(styleOf("[data-settled-note] h1").color).toBe(styleOf(".text-muted-foreground").color);
  });

  it.each([
    { className: "text-sm", bodySize: 14 },
    { className: "text-[12.5px]", bodySize: 12.5 },
  ])(
    "scales headings, inline code and chips with a $bodySize px body",
    async ({ className, bodySize }) => {
      await renderWithAppProviders(
        <ChatMarkdown
          className={className}
          cwd="/repo"
          text={`# \`build\` [file](/repo/main.ts) [Alerts](threadlines-place:general.alerts) [PR](${THREAD_PULL_REQUEST_URL})`}
        />,
      );
      await waitForProductionStyles();

      const headingSize = (bodySize * 18) / 14;
      expect(parseFloat(styleOf("h1").fontSize)).toBeCloseTo(headingSize);
      for (const selector of [
        "code",
        ".chat-markdown-file-link",
        ".chat-markdown-place-link",
        ".chat-markdown-pull-request-chip",
      ]) {
        expect(parseFloat(styleOf(`h1 ${selector}`).fontSize)).toBeCloseTo(headingSize * 0.857);
      }
      expect(parseFloat(styleOf("h1 .chat-markdown-file-link-icon").width)).toBeCloseTo(
        headingSize,
        1,
      );
    },
  );

  it("keeps stacked headings and inline content compact in the sidebar inspector", async () => {
    await render(
      <div className="chat-markdown-dense">
        <ChatMarkdown
          cwd="/repo"
          text={"# Title\n\n## `build` [file](/repo/main.ts)\n\n### Detail\n\nBody\n\n###### Six"}
        />
      </div>,
    );
    await waitForProductionStyles();

    expect(styleOf("h1").marginTop).toBe("0px");
    expect(styleOf("h2").marginTop).toBe("8px");
    expect(styleOf("h2").marginBottom).toBe("4px");
    expect(styleOf("h3").marginTop).toBe("6px");
    expect(styleOf("h3").marginBottom).toBe("2px");
    expect(styleOf("h3 + p").marginTop).toBe("6px");
    expect(styleOf("h6").marginBottom).toBe("0px");
    for (const tag of ["h1", "h2", "h3", "h6"]) {
      const heading = styleOf(tag);
      const large = tag === "h1" || tag === "h2";
      expect(heading.fontSize).toBe(large ? "13px" : "12px");
      expect(heading.fontWeight).toBe(large ? "600" : "500");
      expect(heading.letterSpacing).toBe("normal");
      expect(heading.color).toBe(styleOf(".chat-markdown").color);
    }
    expect(styleOf("h2 code").fontSize).toBe("11px");
    expect(styleOf("h2 .chat-markdown-file-link").fontSize).toBe("11px");
    expect(styleOf("h2 .chat-markdown-file-link-icon").width).toBe("12px");
  });

  it("keeps margins inside lists and quotes from widening heading gaps", async () => {
    await render(
      <ChatMarkdown
        cwd="/repo"
        text={
          "> ## Note\n\n## Plan\n\n- ### Step\n\n> ## Steps\n>\n> 1. One\n>\n> 2. Two\n\n## Source\n\n> Quote"
        }
      />,
    );
    await waitForProductionStyles();

    expect(styleOf("blockquote > h2").marginTop).toBe("0px");
    for (const selector of ["h2 + ul li h3", "h2 + ol li p", "h2 + blockquote p"]) {
      const first = document.querySelector(selector)!;
      const container = first.closest("ul, ol, blockquote")!;
      const heading = container.previousElementSibling!;
      expect(getComputedStyle(first).marginTop).toBe("0px");
      expect(
        container.getBoundingClientRect().top - heading.getBoundingClientRect().bottom,
      ).toBeCloseTo(6, 1);
    }
  });

  it("uses the heading gap above code, diagrams and display math", async () => {
    await render(
      <ChatMarkdown
        cwd="/repo"
        text={[
          "## Command",
          "```sh\nls\n```",
          "## Diagram",
          "```mermaid\nflowchart LR\n  Start --> Done\n```",
          "## Formula",
          "$$\nx^2\n$$",
        ].join("\n\n")}
      />,
    );
    await waitForProductionStyles();

    await vi.waitFor(
      () => {
        expect(document.querySelector("h2 + .chat-markdown-math-display")).not.toBeNull();
        expect(
          document.querySelector(
            "h2 + .chat-markdown-codeblock-group [data-chat-markdown-diagram]",
          ),
        ).not.toBeNull();
      },
      { timeout: 10_000 },
    );
    const blocks = document.querySelectorAll(
      "h2 + .chat-markdown-codeblock-group, h2 + .chat-markdown-math-display",
    );
    expect(blocks).toHaveLength(3);
    for (const block of blocks) {
      expect(getComputedStyle(block).marginTop).toBe("0px");
    }
    document.querySelector(".chat-markdown")!.parentElement!.classList.add("chat-markdown-dense");
    for (const block of blocks) {
      expect(getComputedStyle(block).marginTop).toBe("10.4px");
    }
  });

  it("plays a recorded tab inline and keeps its bytes private to the recording agent", async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 180;
    const ctx = canvas.getContext("2d")!;
    let paint = 0;
    const clips = createAgentClips({
      previewClip: async ({ action }) => {
        if (action !== "frame") return "";
        await new Promise((resolve) => setTimeout(resolve, 33));
        ctx.fillRect(paint++, 0, 5, 5);
        return canvas.toDataURL("image/jpeg").split(",")[1]!;
      },
    } as DesktopBridge);
    const request = {
      requestId: "1",
      agentId: "a",
      operation: "recordingStart",
      input: {},
    } as const;
    await clips.start(request, 1, "tab", 0);
    try {
      // MediaRecorder frames, IntersectionObserver delivery, and video decode
      // can outlast expect.poll's 1s default on a busy CI runner.
      await expect.poll(() => paint, { timeout: 10_000 }).toBeGreaterThan(3);
      await expect(clips.stop({ ...request, agentId: "other" }, 1)).rejects.toThrow();
      const info = await clips.stop(request, 1);
      const read = {
        ...request,
        operation: "recordingRead" as const,
        input: { id: info.id, offset: 0 },
      };
      await expect(clips.read({ ...read, agentId: "other" })).rejects.toThrow();
      const base64 = await clips.read(read);
      expect(await clips.stop(request, 1)).toEqual(info);
      expect(await clips.read(read)).toBe(base64);
      await clips.read({ ...read, input: { id: info.id, offset: info.sizeBytes } });
      await expect(clips.read(read)).rejects.toThrow();
      const bytes = atob(base64);
      const attachmentId = "demo-12345678-1234-1234-1234-123456789abc";
      const getPart = vi.fn(async ({ offset }: { offset: number }) => ({
        base64: btoa(bytes.slice(offset, offset + 512)),
        sizeBytes: info.sizeBytes,
        mimeType: "video/" + info.extension,
      }));
      __setEnvironmentApiOverrideForTests(CHAT_MARKDOWN_ENVIRONMENT_ID, {
        filesystem: { browse: filesystemBrowseMock },
        attachments: { read: getPart },
      } as unknown as EnvironmentApi);
      const renderClip = () =>
        render(
          <ChatMarkdown
            text={`![Double jump](/attachments/${attachmentId}.${info.extension})`}
            cwd="/repo/project"
            environmentId={CHAT_MARKDOWN_ENVIRONMENT_ID}
          />,
        );
      const screen = await renderClip();
      await expect
        .poll(() => document.querySelector("video")?.videoWidth, { timeout: 10_000 })
        .toBe(320);
      expect(document.querySelector("video")?.controls).toBe(true);
      expect(getPart).toHaveBeenCalledWith({ attachmentId, offset: 0 });
      expect(getPart.mock.calls.length).toBeGreaterThan(1);
      await screen.unmount();

      getPart.mockClear();
      await renderClip();
      await expect
        .poll(() => document.querySelector("video")?.videoWidth, { timeout: 10_000 })
        .toBe(320);
      expect(getPart).not.toHaveBeenCalled();
    } finally {
      clips.discard();
    }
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

  it("keeps line anchors working after rewriting file uri hrefs", async () => {
    const filePath =
      "/Users/yashsingh/p/sco/claude-code-extract/src/utils/permissions/PermissionRule.ts";
    const screen = await render(
      <ChatMarkdown text={`[PermissionRule.ts:1](file://${filePath}#L1)`} cwd="/repo/project" />,
    );

    try {
      const link = page.getByRole("link", { name: "PermissionRule.ts · L1" });
      await expect.element(link).toBeInTheDocument();
      await expect
        .element(link)
        .toHaveAttribute("href", toMarkdownFileUrlHref(filePath, { line: 1 }));
    } finally {
      await screen.unmount();
    }
  });

  it("opens file links in the preferred editor when the active viewer cannot handle them", async () => {
    const filePath =
      "/Users/yashsingh/p/sco/claude-code-extract/src/utils/permissions/PermissionRule.ts";
    const screen = await render(
      <ChatMarkdown text={`[PermissionRule.ts](file://${filePath})`} cwd="/repo/project" />,
    );

    try {
      const link = page.getByRole("link", { name: "PermissionRule.ts" });
      await link.click();

      await new Promise((resolve) => window.setTimeout(resolve, 0));
      expect(openInPreferredEditorMock).toHaveBeenCalledTimes(1);
      expect(openInPreferredEditorMock.mock.calls[0]?.[1]).toBe(filePath);
      expect(openInEditorMock).not.toHaveBeenCalled();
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

  it("shows column information inline when present", async () => {
    const filePath =
      "/Users/yashsingh/p/sco/claude-code-extract/src/utils/permissions/PermissionRule.ts";
    const screen = await render(
      <ChatMarkdown text={`[PermissionRule.ts](file://${filePath}#L1C7)`} cwd="/repo/project" />,
    );

    try {
      const link = page.getByRole("link", { name: "PermissionRule.ts · L1:C7" });
      await expect.element(link).toBeInTheDocument();
      await expect
        .element(link)
        .toHaveAttribute("href", toMarkdownFileUrlHref(filePath, { line: 1, column: 7 }));
    } finally {
      await screen.unmount();
    }
  });

  it("recognizes absolute file paths with encoded spaces as local file links", async () => {
    const encodedHref =
      "/Users/demo/Downloads/Quarterly%20Report%20-%20Q3%20-%20July%207%202026.pdf";
    const decodedPath = "/Users/demo/Downloads/Quarterly Report - Q3 - July 7 2026.pdf";
    const screen = await render(
      <ChatMarkdown text={`[quarterly report](${encodedHref})`} cwd="/repo/project" />,
    );

    try {
      const link = page.getByRole("link", {
        name: "Quarterly Report - Q3 - July 7 2026.pdf",
      });
      await expect.element(link).toBeInTheDocument();
      await expect.element(link).toHaveAttribute("href", toMarkdownFileUrlHref(decodedPath));

      await link.click();
      await vi.waitFor(() => {
        expect(openInPreferredEditorMock.mock.calls[0]?.[1]).toBe(decodedPath);
      });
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

  it("disambiguates duplicate file basenames inline", async () => {
    const firstPath = "/Users/yashsingh/p/t3code/apps/web/src/components/chat/MessagesTimeline.tsx";
    const secondPath = "/Users/yashsingh/p/t3code/apps/web/src/components/MessagesTimeline.tsx";
    const screen = await render(
      <ChatMarkdown
        text={`See [MessagesTimeline.tsx](file://${firstPath}) and [MessagesTimeline.tsx](file://${secondPath}).`}
        cwd="/repo/project"
      />,
    );

    try {
      await expect
        .element(page.getByRole("link", { name: "MessagesTimeline.tsx · components/chat" }))
        .toBeInTheDocument();
      await expect
        .element(page.getByRole("link", { name: "MessagesTimeline.tsx · src/components" }))
        .toBeInTheDocument();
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

  it("leaves inline-code file references alone when there is no workspace to resolve against", async () => {
    const screen = await render(
      <ChatMarkdown
        text="The gutter is set in `apps/web/src/AgentsPanel.tsx:300`."
        cwd={undefined}
      />,
    );

    try {
      await expect
        .element(page.getByRole("button", { name: "apps/web/src/AgentsPanel.tsx:300" }))
        .toBeInTheDocument();
      expect(document.querySelectorAll("a.chat-markdown-file-link")).toHaveLength(0);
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

  it("renders a pull request address as a numbered chip that opens its tab", async () => {
    const { open } = THREAD_PULL_REQUEST_LINK;
    const pullRequestUrl = THREAD_PULL_REQUEST_URL;
    open.mockClear();
    const screen = await render(
      <ThreadPullRequestLinkContext.Provider value={THREAD_PULL_REQUEST_LINK}>
        <ChatMarkdown
          text={`Opened ${pullRequestUrl}, see [PR 223](${pullRequestUrl}) for [the migration fix](${pullRequestUrl}).`}
          cwd="/repo/project"
          environmentId={CHAT_MARKDOWN_ENVIRONMENT_ID}
          threadId={CHAT_MARKDOWN_THREAD_ID}
        />
      </ThreadPullRequestLinkContext.Provider>,
    );

    try {
      const chips = Array.from(document.querySelectorAll("a")).filter((anchor) =>
        anchor.getAttribute("href")?.startsWith(pullRequestUrl),
      );
      expect(chips).toHaveLength(3);
      // The bare address and text that only restates the number both give way
      // to the chip; anything the author actually wrote is kept beside it.
      expect(chips.map((chip) => chip.textContent)).toEqual([
        "#223",
        "#223",
        "#223the migration fix",
      ]);
      // A chip, not a URL: the state glyph plus the number.
      expect(chips[0]?.querySelector("svg")).toBeTruthy();

      chips[0]?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      await screen.unmount();
    }
  });

  it("opens a place link's page and highlights the place once it is drawn, on every click", async () => {
    writePrimaryEnvironmentDescriptor({
      environmentId: CHAT_MARKDOWN_ENVIRONMENT_ID,
      label: "This Mac",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.8.0",
      capabilities: { repositoryIdentity: true },
    });
    // Stands in for the Agent abilities settings page: its row mounts a beat
    // after the page does, as settings rows do while their data loads.
    function AgentAbilitiesSettingsPage() {
      usePlaceArrival();
      const [drawn, setDrawn] = useState(false);
      useEffect(() => {
        const timer = setTimeout(() => setDrawn(true), 150);
        return () => clearTimeout(timer);
      }, []);
      return drawn ? <div data-place="threads.agentThreads">Agents can start threads</div> : null;
    }
    const rootRoute = createRootRoute({
      component: () => (
        <>
          <ChatMarkdown
            text={[
              "Turn on [Settings › Agent abilities › What agents may do › Agents can start threads](threadlines-place:threads.agentThreads).",
              "The [old switch](threadlines-place:threads.renamedSince) is gone.",
            ].join(" ")}
            cwd="/repo/project"
            environmentId={CHAT_MARKDOWN_ENVIRONMENT_ID}
            threadId={CHAT_MARKDOWN_THREAD_ID}
          />
          <Outlet />
        </>
      ),
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([
        createRoute({ getParentRoute: () => rootRoute, path: "/" }),
        createRoute({
          getParentRoute: () => rootRoute,
          path: "/settings/abilities",
          component: AgentAbilitiesSettingsPage,
        }),
      ]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    const screen = await renderWithAppProviders(<RouterProvider router={router} />);

    try {
      const chip = page.getByRole("link", {
        name: "Settings › Agent abilities › What agents may do › Agents can start threads",
      });
      // Opened another way (a new tab), it still names the place to highlight.
      await expect
        .element(chip)
        .toHaveAttribute("href", "/settings/abilities#place=threads.agentThreads&n=0");
      // A place this build doesn't know keeps its words and loses its link.
      await expect.element(page.getByText("old switch")).toBeVisible();
      expect(document.querySelectorAll("a")).toHaveLength(1);

      await chip.click();
      await vi.waitFor(() => expect(router.state.location.pathname).toBe("/settings/abilities"));
      const overlayIn = () =>
        document.querySelector('[data-place="threads.agentThreads"] > .place-arrival-overlay');
      await vi.waitFor(() => expect(overlayIn()).not.toBeNull());
      const firstOverlay = overlayIn();

      await chip.click();
      await vi.waitFor(() => {
        expect(overlayIn()).not.toBeNull();
        expect(overlayIn()).not.toBe(firstOverlay);
      });
      // The tint fades once and leaves nothing behind.
      await vi.waitFor(() => expect(overlayIn()).toBeNull(), { timeout: 3_000 });
    } finally {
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
      const iframe = document.querySelector<HTMLIFrameElement>(
        'iframe[title="Interactive visualization: connection map"]',
      );
      expect(iframe).not.toBeNull();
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

  it("colors an open fence while it streams and keeps the color when it settles", async () => {
    const openFence = "```ts\nconst answer = 1;\nfunction identity(value) {}";
    const screen = await render(<ChatMarkdown text={openFence} cwd="/repo/project" isStreaming />);

    try {
      // The highlighter and its TypeScript grammar are chunks of their own:
      // their first load on a busy CI runner can outlast waitFor's one second.
      await vi.waitFor(
        () => {
          const pre = document.querySelector<HTMLElement>(".chat-markdown-shiki > pre");
          expect(pre).not.toBeNull();
          expect(pre!.querySelector('span[style*="color"]')).not.toBeNull();
          // The one-shot HTML carries the theme background inline; the streamed
          // block does not, so this is still the open fence being tokenized.
          expect(pre!.style.backgroundColor).toBe("");
        },
        { timeout: 10_000 },
      );

      await screen.rerender(
        <ChatMarkdown text={`${openFence}\n\`\`\``} cwd="/repo/project" isStreaming={false} />,
      );

      // The frame the fence closed on: still the streamed tokens, never plain.
      const settling = document.querySelector<HTMLElement>(".chat-markdown-shiki > pre");
      expect(settling).not.toBeNull();
      expect(settling?.querySelector('span[style*="color"]')).not.toBeNull();

      await vi.waitFor(() => {
        const pre = document.querySelector<HTMLElement>(".chat-markdown-shiki > pre");
        expect(pre?.style.backgroundColor).not.toBe("");
        expect(pre?.textContent).toContain("function identity(value) {}");
      });
    } finally {
      await screen.unmount();
    }
  });

  it("draws every code color readably on the built-in Light theme", async () => {
    // Its shipped strings and numbers read at about 3:1 and 2.6:1; they are fitted to 4.5.
    chooseTheme({ kind: "builtin", id: "light" });
    const code = '```ts\nconst label = "ready";\nconst total = 42 + count;\n```';
    const screen = await render(<ChatMarkdown text={code} cwd="/repo/project" />);
    try {
      const pre = await vi.waitUntil(
        () => {
          const found = document.querySelector<HTMLElement>(".chat-markdown-shiki > pre");
          return found?.style.backgroundColor && found.querySelector('span[style*="color"]')
            ? found
            : null;
        },
        { timeout: 10_000 },
      );
      // The block's own tint over the page behind it, as drawn.
      const rgba = (value: string): Rgba => {
        const parsed = parseCssColor(value)!;
        return { r: parsed.r / 255, g: parsed.g / 255, b: parsed.b / 255, a: parsed.a };
      };
      const page = rgba(getComputedStyle(document.body).backgroundColor);
      const background = composite(rgba(getComputedStyle(pre).backgroundColor), {
        ...page,
        a: 1,
      });
      const ratios = [...pre.querySelectorAll<HTMLElement>('span[style*="color"]')]
        .filter((span) => span.textContent?.trim())
        .map((span) => {
          const text = composite(rgba(getComputedStyle(span).color), background);
          return [span.textContent, Math.round(contrastRatio(text, background) * 100) / 100];
        });
      expect(ratios.length).toBeGreaterThan(3);
      // Punctuation (the quotes, ";") is quiet on purpose: 3:1. Everything else 4.5.
      const quiet = (text: string) => /^[\s"';(){}]+$/.test(text);
      expect(
        ratios.filter(([text, ratio]) => (ratio as number) < (quiet(text as string) ? 3 : 4.5)),
      ).toEqual([]);
    } finally {
      await screen.unmount();
      chooseTheme({ kind: "builtin", id: "system" });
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

  it("shows TeX it can't draw as written", async () => {
    const screen = await render(<ChatMarkdown text={"See $\\frac{1}{$ here."} cwd="/repo" />);
    try {
      await vi.waitFor(() => {
        const source = document.querySelector<HTMLElement>("code.chat-markdown-math-source");
        expect(source?.textContent).toBe("\\frac{1}{");
        expect(source?.title).toContain("couldn't be drawn");
      });
    } finally {
      await screen.unmount();
    }
  });

  it("draws a finished mermaid block as a diagram, with its code a click away", async () => {
    const diagram = "```mermaid\nflowchart LR\n  Start --> Done\n```";
    // Still being written: the code, as it arrives.
    const screen = await render(
      <ChatMarkdown text={diagram.slice(0, -4)} cwd="/repo" isStreaming />,
    );
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(document.querySelector("[data-chat-markdown-diagram] svg")).toBeNull();
      expect(document.querySelector(".chat-markdown-codeblock pre")?.textContent).toContain(
        "Start --> Done",
      );

      // Closed, with nothing after it yet: drawn. The renderer and its
      // flowchart support are chunks of their own: their first load on a busy
      // CI runner can outlast waitFor's one second.
      await screen.rerender(<ChatMarkdown text={diagram} cwd="/repo" isStreaming />);
      await vi.waitFor(
        () => {
          expect(document.querySelector("[data-chat-markdown-diagram] svg")).not.toBeNull();
        },
        { timeout: 10_000 },
      );

      // And it stays drawn while the reply goes on.
      await screen.rerender(
        <ChatMarkdown text={`${diagram}\nThat is the`} cwd="/repo" isStreaming />,
      );
      await vi.waitFor(() => {
        const svg = document.querySelector("[data-chat-markdown-diagram] svg");
        expect(svg).not.toBeNull();
        expect(svg?.textContent).toContain("Start");
      });

      await page.getByRole("button", { name: "Show code" }).click();
      await vi.waitFor(() => {
        expect(document.querySelector("[data-chat-markdown-diagram]")).toBeNull();
        expect(document.querySelector(".chat-markdown-codeblock pre")?.textContent).toContain(
          "flowchart LR",
        );
      });
      await page.getByRole("button", { name: "Show diagram" }).click();
      await vi.waitFor(() => {
        expect(document.querySelector("[data-chat-markdown-diagram] svg")).not.toBeNull();
      });

      // The full-size view draws it at its own width, not the column's.
      await page.getByRole("button", { name: "View full size" }).click();
      await vi.waitFor(() => {
        const full = document.querySelector<HTMLElement>(".chat-markdown-diagram-full");
        expect(full?.querySelector("svg")).not.toBeNull();
        expect(full?.style.width).toMatch(/^\d+(\.\d+)?px$/);
      });
    } finally {
      await screen.unmount();
    }
  });

  it("writes git branch names in a color that reads on the branch's fill, in both themes", async () => {
    // pele writes text on colored shapes in --pele-bg: a see-through value
    // there made every branch name (and pie share) invisible.
    const pixel = (color: string) => {
      const context = document.createElement("canvas").getContext("2d")!;
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      return context.getImageData(0, 0, 1, 1).data;
    };
    const luminance = (rgba: Uint8ClampedArray) => {
      const linear = (channel: number) => {
        const value = channel / 255;
        return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * linear(rgba[0]!) + 0.7152 * linear(rgba[1]!) + 0.0722 * linear(rgba[2]!);
    };
    const expectReadableBranchNames = (root: Element) => {
      const branches = root.querySelectorAll(".pele-branch");
      expect(branches.length).toBe(8);
      // Each branch takes the next color slot, so all eight are checked.
      const slots = new Set(
        [...branches].map((b) => b.querySelector("rect")!.getAttribute("fill")),
      );
      expect(slots.size).toBe(8);
      for (const branch of branches) {
        const text = pixel(getComputedStyle(branch.querySelector("text")!).fill);
        const fill = pixel(getComputedStyle(branch.querySelector("rect")!).fill);
        expect(text[3], branch.textContent ?? "").toBe(255);
        const [light, dark] = [luminance(text), luminance(fill)].sort((a, b) => b - a);
        expect((light! + 0.05) / (dark! + 0.05), branch.textContent ?? "").toBeGreaterThanOrEqual(
          4.5,
        );
      }
    };
    // main plus seven branches: one per color slot.
    const branchLines = ["b2", "b3", "b4", "b5", "b6", "b7", "b8"]
      .map((name) => `  branch ${name}\n  commit`)
      .join("\n");
    const graph = `\`\`\`mermaid\ngitGraph\n  commit\n${branchLines}\n\`\`\``;
    const screen = await render(<ChatMarkdown text={graph} cwd="/repo" />);
    try {
      // Run alone, this is the renderer's first load (see the tests above).
      await vi.waitFor(
        () => {
          expect(
            document.querySelectorAll("[data-chat-markdown-diagram] .pele-branch"),
          ).toHaveLength(8);
        },
        { timeout: 10_000 },
      );
      const message = document.querySelector("[data-chat-markdown-diagram]")!;
      expectReadableBranchNames(message);

      await page.getByRole("button", { name: "View full size" }).click();
      await vi.waitFor(() => {
        expect(document.querySelectorAll(".chat-markdown-diagram-full .pele-branch")).toHaveLength(
          8,
        );
      });
      const full = document.querySelector(".chat-markdown-diagram-full")!;
      expectReadableBranchNames(full);

      // A theme change recolors the drawing without drawing it again.
      document.documentElement.classList.add("dark");
      expectReadableBranchNames(message);
      expectReadableBranchNames(full);
    } finally {
      document.documentElement.classList.remove("dark");
      await screen.unmount();
    }
  });

  it("keeps a diagram it can't read as code, with the reason", async () => {
    const screen = await render(
      <ChatMarkdown text={"```mermaid\nflowchart LR\n  A -->\n```"} cwd="/repo" />,
    );
    try {
      // Run alone, this is the renderer's first load (see the test above).
      await vi.waitFor(
        () => {
          expect(document.querySelector("[data-chat-markdown-diagram-error]")?.textContent).toMatch(
            /^Couldn't draw this diagram/,
          );
        },
        { timeout: 10_000 },
      );
      expect(document.querySelector("[data-chat-markdown-diagram]")).toBeNull();
      expect(document.querySelector(".chat-markdown-codeblock pre")?.textContent).toContain(
        "A -->",
      );
    } finally {
      await screen.unmount();
    }
  });

  it("opens a picture from the web in the image viewer on a click or a pinch, not one in a link", async () => {
    const picture = `${location.origin}/apple-touch-icon.png`;
    const screen = await render(
      <>
        <ChatMarkdown
          text={`![Chart](${picture})\n\n[![Badge](${picture})](https://example.com/badge)`}
          cwd={undefined}
        />
        <ExpandedImageViewerHost />
      </>,
    );
    const viewer = page.getByRole("dialog", { name: "Expanded image preview" });
    const chart = page.getByRole("button", { name: "Preview Chart" });
    const closeViewer = async () => {
      await userEvent.keyboard("{Escape}");
      await expect.element(viewer).not.toBeInTheDocument();
    };

    try {
      await chart.click();
      await expect.element(viewer.getByText("Chart")).toBeVisible();
      await closeViewer();

      // From the keyboard too.
      chart.element().focus();
      await userEvent.keyboard("{Enter}");
      await expect.element(viewer).toBeVisible();
      await closeViewer();

      // A trackpad pinch: a wheel with Ctrl held, spreading.
      chart
        .element()
        .dispatchEvent(
          new WheelEvent("wheel", { ctrlKey: true, deltaY: -8, bubbles: true, cancelable: true }),
        );
      await expect.element(viewer).toBeVisible();
      await closeViewer();

      // Two fingers spreading on a touch screen.
      const box = chart.element().getBoundingClientRect();
      const touch = (type: string, pointerId: number, x: number) =>
        chart.element().dispatchEvent(
          new PointerEvent(type, {
            pointerId,
            pointerType: "touch",
            clientX: box.left + x,
            clientY: box.top + box.height / 2,
            bubbles: true,
          }),
        );
      touch("pointerdown", 1, box.width / 2 - 10);
      touch("pointerdown", 2, box.width / 2 + 10);
      touch("pointermove", 2, box.width / 2 + 30);
      await expect.element(viewer).toBeVisible();
      await closeViewer();

      // In a link, a click is the link's.
      await page.getByRole("img", { name: "Badge" }).click();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(viewer.elements()).toHaveLength(0);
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

  it("leaves image names as text when the images they name are nowhere", async () => {
    // The agent named its screenshots but not the folder outside the project
    // it saved them to: the search turns up only a lookalike, the root nothing.
    const searchEntries = vi.fn(async () => ({
      entries: [{ path: "apps/web/public/left-arrow.png", kind: "file" as const }],
      truncated: false,
    }));
    const readFile = vi.fn(async (input: { cwd: string; relativePath: string }) => ({
      kind: "missing" as const,
      relativePath: input.relativePath,
    }));
    installReadFileEnvironment(
      readFile as unknown as EnvironmentApi["projects"]["readFile"],
      searchEntries as unknown as EnvironmentApi["projects"]["searchEntries"],
    );

    const screen = await renderWithAppProviders(
      <div style={{ width: 900 }}>
        <ChatMarkdown
          text="Cut into `1-left.png`, `2-right.png`, then `3-bottom.png`, in that order."
          cwd="/repo/project"
          environmentId={CHAT_MARKDOWN_ENVIRONMENT_ID}
        />
      </div>,
    );

    try {
      await vi.waitFor(
        () => {
          expect(searchEntries).toHaveBeenCalledTimes(3);
          expect(document.querySelectorAll(".chat-markdown a")).toHaveLength(0);
        },
        { timeout: 5_000 },
      );
      // Nothing places them, so nothing fetches a picture for a guessed path,
      // and the names stay the code the agent wrote, on the sentence's one line.
      expect(readFile).not.toHaveBeenCalled();
      const names = [...document.querySelectorAll(".chat-markdown code")];
      expect(names.map((name) => name.textContent)).toEqual([
        "1-left.png",
        "2-right.png",
        "3-bottom.png",
      ]);
      expect(new Set(names.map((name) => name.getBoundingClientRect().top)).size).toBe(1);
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

  it("shows the picture a click would open for an image path cited from inside a subfolder", async () => {
    const cwd = "/repo/project";
    setActiveFileViewerContext({
      environmentId: CHAT_MARKDOWN_ENVIRONMENT_ID,
      cwd,
      threadRef: CHAT_MARKDOWN_THREAD_REF,
    });
    const searchEntries = vi.fn(async () => ({
      entries: [{ path: "docs/shots/home.png", kind: "file" as const }],
      truncated: false,
    }));
    // Nothing at the path as written; the picture is one folder further down.
    const readFile = vi.fn(async (input: { cwd: string; relativePath: string }) =>
      input.relativePath === "docs/shots/home.png"
        ? {
            kind: "image" as const,
            relativePath: input.relativePath,
            mimeType: "image/png",
            base64: PIXEL_PNG_BASE64,
            size: 70,
          }
        : { kind: "missing" as const, relativePath: input.relativePath },
    );
    installReadFileEnvironment(
      readFile as unknown as EnvironmentApi["projects"]["readFile"],
      searchEntries as unknown as EnvironmentApi["projects"]["searchEntries"],
    );

    const screen = await renderWithAppProviders(
      <ChatMarkdown
        text="The new layout is in `shots/home.png`."
        cwd={cwd}
        environmentId={CHAT_MARKDOWN_ENVIRONMENT_ID}
      />,
    );

    try {
      await expect
        .element(page.getByRole("img", { name: "home.png" }), { timeout: 5_000 })
        .toBeInTheDocument();
      await page.getByRole("link", { name: "home.png" }).click();
      await vi.waitFor(() => {
        expect(useFileViewerStore.getState().activePath).toBe("docs/shots/home.png");
      });
    } finally {
      await screen.unmount();
    }
  });

  it("turns an absolute path in inline code into a chip that opens like a link", async () => {
    const cwd = "C:/Users/wilfr/OneDrive/Desktop/GitHubCode/badcode";
    const filePath = String.raw`C:\Users\wilfr\OneDrive\Desktop\Threadlines X posts\split-app\README.txt`;
    const screen = await render(<ChatMarkdown text={`Notes are in \`${filePath}\`.`} cwd={cwd} />);

    try {
      const chip = page.getByRole("link", { name: "README.txt" });
      await expect.element(chip).toHaveAttribute("href", toMarkdownFileUrlHref(filePath));
      await expect.element(chip).toHaveAttribute("data-workspace-scope", "external");

      // Outside the project and not a picture, so it goes to the editor, the
      // same as a markdown link to it would.
      await chip.click();
      await vi.waitFor(() => {
        expect(openInPreferredEditorMock.mock.calls[0]?.[1]).toBe(filePath);
      });
    } finally {
      await screen.unmount();
    }
  });

  it("wraps long fenced text and shows copy feedback", async () => {
    const code = `Please run ${"a-very-long-unbroken-value".repeat(20)} when ready.`;
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const screen = await render(
      <div style={{ width: 260 }}>
        <ChatMarkdown text={`\`\`\`text\n${code}\n\`\`\``} cwd="/repo/project" isStreaming />
      </div>,
    );

    try {
      const copyButton = page.getByRole("button", { name: "Copy code block" });
      await expect.element(copyButton).toBeVisible();

      const pre = document.querySelector<HTMLElement>(".chat-markdown-codeblock pre");
      expect(pre).not.toBeNull();
      expect(getComputedStyle(pre!).whiteSpace).toBe("pre-wrap");
      expect(pre!.scrollWidth).toBeLessThanOrEqual(pre!.clientWidth + 1);

      await copyButton.click();

      await vi.waitFor(() => {
        expect(writeText).toHaveBeenCalledWith(`${code}\n`);
        expect(document.querySelector(".chat-markdown-copy-button .text-success")).not.toBeNull();
      });
    } finally {
      await screen.unmount();
    }
  });

  it("centers the copy button on a one-line code block", async () => {
    const screen = await render(<ChatMarkdown text={"```\nOne line\n```"} cwd="/repo/project" />);

    try {
      const copyButton = page.getByRole("button", { name: "Copy code block" });
      await expect.element(copyButton).toBeVisible();
      const block = document.querySelector<HTMLElement>(".chat-markdown-codeblock pre")!;
      const blockRect = block.getBoundingClientRect();
      const buttonRect = copyButton.element().getBoundingClientRect();
      const blockMiddle = blockRect.top + blockRect.height / 2;
      const buttonMiddle = buttonRect.top + buttonRect.height / 2;
      expect(Math.abs(buttonMiddle - blockMiddle)).toBeLessThan(1);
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
