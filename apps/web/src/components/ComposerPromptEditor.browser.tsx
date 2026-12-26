import "../index.css";

import { useRef, useState } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import {
  ComposerPromptEditor,
  type ComposerPromptEditorHandle,
  type ComposerSkillAvailability,
} from "./ComposerPromptEditor";
import { isMacPlatform } from "../lib/utils";
import { resetTestPage } from "../lib/testPage.browser-harness";

function EditorHarness(props: {
  recognizedSlashCommands: ReadonlyArray<string>;
  initialValue?: string;
  skillAvailability?: ComposerSkillAvailability;
  highlightWorkflowKeyword?: boolean;
  disabled?: boolean;
  continueNumberedLists?: boolean;
}) {
  const [value, setValue] = useState(props.initialValue ?? "");
  const [cursor, setCursor] = useState(0);
  const editorRef = useRef<ComposerPromptEditorHandle | null>(null);

  return (
    <>
      <ComposerPromptEditor
        value={value}
        cursor={cursor}
        terminalContexts={[]}
        skills={[]}
        recognizedSlashCommands={props.recognizedSlashCommands}
        disabled={props.disabled ?? false}
        placeholder="Type here"
        onRemoveTerminalContext={vi.fn()}
        onChange={(nextValue, nextCursor) => {
          setValue(nextValue);
          setCursor(nextCursor);
        }}
        onPaste={vi.fn()}
        editorRef={editorRef}
        {...(props.continueNumberedLists ? { continueNumberedLists: true } : {})}
        {...(props.skillAvailability ? { skillAvailability: props.skillAvailability } : {})}
        {...(props.highlightWorkflowKeyword ? { highlightWorkflowKeyword: true } : {})}
      />
      <span data-testid="composer-prompt-value">{value}</span>
    </>
  );
}

async function typeIntoEditor(text: string) {
  const editor = page.getByTestId("composer-editor");
  await editor.click();
  await userEvent.keyboard(text);
}

function commandTokenText(): string | null {
  return document.querySelector(".composer-command-token")?.textContent ?? null;
}

describe("ComposerPromptEditor command token", () => {
  afterEach(async () => {
    await resetTestPage();
  });

  it("demotes the token when the command stops matching", async () => {
    const screen = await render(
      <EditorHarness recognizedSlashCommands={["goal", "plan", "default"]} />,
    );
    await typeIntoEditor("/goal");
    await expect.poll(commandTokenText).toBe("/goal");

    await userEvent.keyboard("s");
    await expect.poll(commandTokenText).toBeNull();
    await screen.unmount();
  });

  it("ignores commands that are not at the start of the prompt", async () => {
    const screen = await render(
      <EditorHarness recognizedSlashCommands={["goal", "plan", "default"]} />,
    );
    await typeIntoEditor("see /goal for details");

    await expect
      .poll(() => page.getByTestId("composer-editor").query()?.textContent)
      .toContain("/goal");
    expect(commandTokenText()).toBeNull();
    await screen.unmount();
  });

  it("ignores commands the thread does not support", async () => {
    const screen = await render(<EditorHarness recognizedSlashCommands={["plan", "default"]} />);
    await typeIntoEditor("/goal ship it");

    await expect
      .poll(() => page.getByTestId("composer-editor").query()?.textContent)
      .toContain("/goal");
    expect(commandTokenText()).toBeNull();
    await screen.unmount();
  });

  it("tints a namespaced provider command and keeps the prompt plain text", async () => {
    const screen = await render(
      <EditorHarness recognizedSlashCommands={["plan", "default", "posthog:signals"]} />,
    );
    await typeIntoEditor("/posthog:signals check the inbox");

    await expect.poll(commandTokenText).toBe("/posthog:signals");
    await expect
      .poll(() => page.getByTestId("composer-prompt-value").query()?.textContent)
      .toBe("/posthog:signals check the inbox");
    await screen.unmount();
  });
});

describe("ComposerPromptEditor numbered lists", () => {
  afterEach(async () => {
    await resetTestPage();
  });

  const promptValue = () => page.getByTestId("composer-prompt-value").query()?.textContent;
  const shiftEnter = () => userEvent.keyboard("{Shift>}{Enter}{/Shift}");
  const undo = () => {
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    return userEvent.keyboard(`{${modifier}>}z{/${modifier}}`);
  };

  it("continues the list on Shift+Enter, then ends it on an empty item", async () => {
    const screen = await render(
      <EditorHarness recognizedSlashCommands={[]} continueNumberedLists />,
    );
    await typeIntoEditor("1. one");
    await shiftEnter();
    await userEvent.keyboard("two");
    await expect.poll(promptValue).toBe("1. one\n2. two");

    await shiftEnter();
    await expect.poll(promptValue).toBe("1. one\n2. two\n3. ");
    await shiftEnter();
    await expect.poll(promptValue).toBe("1. one\n2. two\n");

    // One undo brings the marker back, and nothing else.
    await undo();
    await expect.poll(promptValue).toBe("1. one\n2. two\n3. ");
    await shiftEnter();
    await shiftEnter();
    await expect.poll(promptValue).toBe("1. one\n2. two\n\n");
    await screen.unmount();
  });

  it("moves the text after the caret to the next item and keeps its chips", async () => {
    const screen = await render(
      <EditorHarness
        recognizedSlashCommands={[]}
        initialValue="1. read @src/a.ts now"
        continueNumberedLists
      />,
    );
    // Walk from the start to just before the chip.
    document.querySelector<HTMLElement>('[data-testid="composer-editor"]')?.focus();
    await userEvent.keyboard("{ArrowRight}".repeat("1. read ".length));
    await shiftEnter();
    await expect.poll(promptValue).toBe("1. read \n2. @src/a.ts now");

    await undo();
    await expect.poll(promptValue).toBe("1. read @src/a.ts now");
    await screen.unmount();
  });

  it("leaves Shift+Enter alone when the setting is off", async () => {
    const screen = await render(<EditorHarness recognizedSlashCommands={[]} />);
    await typeIntoEditor("1. one");
    await shiftEnter();
    await expect.poll(promptValue).toBe("1. one\n");
    await screen.unmount();
  });
});

describe("ComposerPromptEditor workflow keyword", () => {
  afterEach(async () => {
    await resetTestPage();
  });

  const keywordTokens = () =>
    [...document.querySelectorAll(".composer-keyword-token")].map((node) => node.textContent);

  it("marks the keyword as a whole word only, and keeps the text as typed", async () => {
    const screen = await render(
      <EditorHarness recognizedSlashCommands={[]} highlightWorkflowKeyword />,
    );
    await typeIntoEditor("fix it with ultracode");
    await expect.poll(keywordTokens).toEqual(["ultracode"]);

    // Typing on into a longer word takes the mark away.
    await userEvent.keyboard("s");
    await expect.poll(keywordTokens).toEqual([]);
    await expect
      .poll(() => page.getByTestId("composer-prompt-value").query()?.textContent)
      .toBe("fix it with ultracodes");
    await screen.unmount();
  });

  it("takes the mark away when a letter is typed right before the word", async () => {
    const screen = await render(
      <EditorHarness recognizedSlashCommands={[]} highlightWorkflowKeyword />,
    );
    await typeIntoEditor("ultracode");
    await expect.poll(keywordTokens).toEqual(["ultracode"]);
    await userEvent.keyboard("{ArrowLeft>9/}x");
    await expect
      .poll(() => page.getByTestId("composer-prompt-value").query()?.textContent)
      .toBe("xultracode");
    await expect.poll(keywordTokens).toEqual([]);
    await screen.unmount();
  });

  it("settles on a word joined to a letter outside ASCII instead of flipping forever", async () => {
    const screen = await render(
      <EditorHarness recognizedSlashCommands={[]} highlightWorkflowKeyword />,
    );
    await typeIntoEditor("éultracode then ultracode");
    await expect
      .poll(() => page.getByTestId("composer-prompt-value").query()?.textContent)
      .toBe("éultracode then ultracode");
    expect(keywordTokens()).toContain("ultracode");
    await screen.unmount();
  });
});

describe("ComposerPromptEditor skill chip", () => {
  afterEach(async () => {
    await resetTestPage();
  });

  it("marks a skill chip stale once the provider's skill list is authoritative", async () => {
    const availability = (authoritative: boolean): ComposerSkillAvailability => ({
      knownSkillNames: new Set<string>(),
      authoritative,
      staleReason: "Not available with the selected provider",
    });
    const screen = await render(
      <EditorHarness
        recognizedSlashCommands={[]}
        initialValue="$review-diff please"
        skillAvailability={availability(false)}
      />,
    );

    await expect
      .poll(() => document.querySelectorAll("[data-composer-skill-chip]"))
      .toHaveLength(1);
    expect(document.querySelector("[data-composer-skill-stale]")).toBeNull();

    await screen.rerender(
      <EditorHarness
        recognizedSlashCommands={[]}
        initialValue="$review-diff please"
        skillAvailability={availability(true)}
      />,
    );

    await expect
      .poll(() => document.querySelectorAll("[data-composer-skill-stale]"))
      .toHaveLength(1);
    await screen.unmount();
  });
});

describe("ComposerPromptEditor web links", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await resetTestPage();
  });

  const linkTokens = () =>
    [...document.querySelectorAll<HTMLElement>(".composer-link-token")].map(
      (node) => node.textContent,
    );

  it("styles typed URLs and bare localhost addresses while keeping plain text and editing intact", async () => {
    const screen = await render(
      <EditorHarness recognizedSlashCommands={[]} highlightWorkflowKeyword />,
    );
    await typeIntoEditor("check https://x.com/ultracode and localhost:5173.");
    await expect.poll(linkTokens).toEqual(["https://x.com/ultracode", "localhost:5173"]);
    expect(document.querySelectorAll(".composer-keyword-token")).toHaveLength(0);
    expect(document.querySelector(".composer-link-token")?.getAttribute("spellcheck")).toBe(
      "false",
    );
    await expect
      .poll(() => page.getByTestId("composer-prompt-value").query()?.textContent)
      .toBe("check https://x.com/ultracode and localhost:5173.");
    // Typing a URL never opens the floating link pill.
    expect(document.querySelector("[data-composer-link-pill]")).toBeNull();
    await screen.unmount();
  });

  it("extends a typed URL cleanly and demotes it when broken", async () => {
    const screen = await render(<EditorHarness recognizedSlashCommands={[]} />);
    await typeIntoEditor("https://example.com");
    await expect.poll(linkTokens).toEqual(["https://example.com"]);

    await userEvent.keyboard("/docs next");
    await expect.poll(linkTokens).toEqual(["https://example.com/docs"]);
    await expect
      .poll(() => page.getByTestId("composer-prompt-value").query()?.textContent)
      .toBe("https://example.com/docs next");

    // Prefixing a letter before the scheme breaks the URL and demotes it to plain text.
    await screen.unmount();
    const screen2 = await render(
      <EditorHarness recognizedSlashCommands={[]} initialValue="https://example.com" />,
    );
    await expect.poll(linkTokens).toEqual(["https://example.com"]);
    await page.getByTestId("composer-editor").click();
    await userEvent.keyboard("{ArrowLeft>19/}x");
    await expect
      .poll(() => page.getByTestId("composer-prompt-value").query()?.textContent)
      .toBe("xhttps://example.com");
    await expect.poll(linkTokens).toEqual([]);
    await screen2.unmount();
  });

  it("opens the floating link pill on click, marks the link active, copies, and dismisses cleanly", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const screen = await render(
      <div style={{ paddingTop: "80px" }}>
        <EditorHarness
          recognizedSlashCommands={[]}
          initialValue="compare with https://linear.app/docs/display and localhost:5173"
        />
      </div>,
    );
    await expect.poll(linkTokens).toEqual(["https://linear.app/docs/display", "localhost:5173"]);

    const linkSpan = document.querySelector<HTMLElement>(".composer-link-token")!;
    await userEvent.click(linkSpan);

    const toolbar = page.getByRole("toolbar", { name: "Link actions" });
    await expect.element(toolbar).toBeVisible();
    expect(linkSpan.hasAttribute("data-link-active")).toBe(true);

    const openLink = page.getByRole("link", { name: "Open" });
    await expect.element(openLink).toHaveAttribute("href", "https://linear.app/docs/display");
    await expect.element(openLink).toHaveAttribute("target", "_blank");

    // Pressing Escape dismisses the pill and clears data-link-active.
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => document.querySelector("[data-composer-link-pill]")).toBeNull();
    expect(linkSpan.hasAttribute("data-link-active")).toBe(false);

    // Clicking the bare localhost link opens the pill with the http:// href and Copy copies it.
    const localhostSpan = document.querySelectorAll<HTMLElement>(".composer-link-token")[1]!;
    await userEvent.click(localhostSpan);
    await expect.element(page.getByRole("toolbar", { name: "Link actions" })).toBeVisible();
    await expect
      .element(page.getByRole("link", { name: "Open" }))
      .toHaveAttribute("href", "http://localhost:5173");

    await page.getByRole("button", { name: "Copy" }).click();
    expect(writeText).toHaveBeenCalledWith("http://localhost:5173");
    await expect.poll(() => document.querySelector("[data-composer-link-pill]")).toBeNull();
    await screen.unmount();
  });

  it("uses touch placement above the composer edge after a touch tap", async () => {
    const screen = await render(
      <div style={{ paddingTop: "80px" }}>
        <EditorHarness
          recognizedSlashCommands={[]}
          initialValue="check https://example.com/mobile"
        />
      </div>,
    );
    await expect.poll(linkTokens).toEqual(["https://example.com/mobile"]);

    const linkSpan = document.querySelector<HTMLElement>(".composer-link-token")!;
    const editorEl = page.getByTestId("composer-editor").element() as HTMLElement;
    editorEl.focus();
    const textNode = linkSpan.firstChild;
    if (textNode) {
      const range = document.createRange();
      range.setStart(textNode, 8);
      range.collapse(true);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
    linkSpan.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        pointerType: "touch",
        clientX: 40,
        clientY: 90,
      }),
    );
    linkSpan.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: 40,
        clientY: 90,
      }),
    );

    await expect
      .poll(() =>
        document
          .querySelector("[data-composer-link-pill]")
          ?.getAttribute("data-composer-link-pill"),
      )
      .toBe("touch");
    await screen.unmount();
  });

  it("tracks modifier state and opens the link on Cmd/Ctrl+click without showing the pill", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const isMac = isMacPlatform(navigator.platform);
    const screen = await render(
      <EditorHarness
        recognizedSlashCommands={[]}
        initialValue="open https://vite.dev/config/server-options please"
      />,
    );
    await expect.poll(linkTokens).toEqual(["https://vite.dev/config/server-options"]);

    const editorEl = page.getByTestId("composer-editor").element() as HTMLElement;
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: isMac ? "Meta" : "Control",
        metaKey: isMac,
        ctrlKey: !isMac,
      }),
    );
    await expect.poll(() => editorEl.hasAttribute("data-link-modifier")).toBe(true);

    const linkSpan = document.querySelector<HTMLElement>(".composer-link-token")!;
    linkSpan.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        metaKey: isMac,
        ctrlKey: !isMac,
      }),
    );
    linkSpan.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        button: 0,
        metaKey: isMac,
        ctrlKey: !isMac,
      }),
    );

    expect(openSpy).toHaveBeenCalledWith(
      "https://vite.dev/config/server-options",
      "_blank",
      "noopener,noreferrer",
    );
    expect(document.querySelector("[data-composer-link-pill]")).toBeNull();

    window.dispatchEvent(
      new KeyboardEvent("keyup", {
        key: isMac ? "Meta" : "Control",
        metaKey: false,
        ctrlKey: false,
      }),
    );
    await expect.poll(() => editorEl.hasAttribute("data-link-modifier")).toBe(false);
    await screen.unmount();
  });

  it("keeps the preceding plain-text DOM node intact when promoting a typed URL", async () => {
    const screen = await render(<EditorHarness recognizedSlashCommands={[]} />);
    await typeIntoEditor("mispeling before https://");
    const editorEl = page.getByTestId("composer-editor").element() as HTMLElement;
    const findLeadingTextNode = () => {
      const walker = document.createTreeWalker(editorEl, NodeFilter.SHOW_TEXT);
      return walker.nextNode();
    };
    const beforeTextNode = findLeadingTextNode();
    expect(beforeTextNode?.textContent).toBe("mispeling before https://");

    await userEvent.keyboard("x");
    await expect.poll(linkTokens).toEqual(["https://x"]);
    const afterTextNode = findLeadingTextNode();
    expect(afterTextNode).toBe(beforeTextNode);
    expect(afterTextNode?.textContent).toBe("mispeling before ");
    await screen.unmount();
  });

  it("dismisses the link pill permanently when the editor is disabled", async () => {
    const screen = await render(
      <div style={{ paddingTop: "80px" }}>
        <EditorHarness
          recognizedSlashCommands={[]}
          initialValue="visit https://example.com/docs"
          disabled={false}
        />
      </div>,
    );
    await expect.poll(linkTokens).toEqual(["https://example.com/docs"]);

    const linkSpan = document.querySelector<HTMLElement>(".composer-link-token")!;
    await userEvent.click(linkSpan);
    await expect.element(page.getByRole("toolbar", { name: "Link actions" })).toBeVisible();

    await screen.rerender(
      <div style={{ paddingTop: "80px" }}>
        <EditorHarness
          recognizedSlashCommands={[]}
          initialValue="visit https://example.com/docs"
          disabled={true}
        />
      </div>,
    );
    await expect.poll(() => document.querySelector("[data-composer-link-pill]")).toBeNull();

    await screen.rerender(
      <div style={{ paddingTop: "80px" }}>
        <EditorHarness
          recognizedSlashCommands={[]}
          initialValue="visit https://example.com/docs"
          disabled={false}
        />
      </div>,
    );
    expect(document.querySelector("[data-composer-link-pill]")).toBeNull();
    await screen.unmount();
  });

  it("promotes hundreds of pasted URLs cleanly without losing text", async () => {
    const manyUrls = Array.from({ length: 400 }, (_, index) => `https://example.com/${index}`).join(
      " ",
    );
    const screen = await render(
      <EditorHarness recognizedSlashCommands={[]} initialValue={manyUrls} />,
    );
    await expect.poll(() => document.querySelectorAll(".composer-link-token").length).toBe(400);
    await expect
      .poll(() => page.getByTestId("composer-prompt-value").query()?.textContent)
      .toBe(manyUrls);
    await screen.unmount();
  });
});
