import { MessageId, ThreadId } from "@threadlines/contracts";
import { ATTACHMENT_ONLY_PROVIDER_PROMPT } from "@threadlines/shared/fileAttachments";
import { describe, expect, it } from "vite-plus/test";

import {
  appendTerminalContextBlockToPrompt,
  appendTerminalContextsToPrompt,
  buildTerminalContextPreviewTitle,
  buildTerminalContextBlock,
  countInlineTerminalContextPlaceholders,
  deriveDisplayedUserMessageState,
  ensureInlineTerminalContextPlaceholders,
  extractTrailingTerminalContexts,
  filterTerminalContextsWithText,
  formatInlineTerminalContextLabel,
  formatTerminalContextLabel,
  hasTerminalContextText,
  INLINE_TERMINAL_CONTEXT_PLACEHOLDER,
  insertInlineTerminalContextPlaceholder,
  isTerminalContextExpired,
  materializeInlineTerminalContextPrompt,
  removeInlineTerminalContextPlaceholder,
  stripInlineTerminalContextPlaceholders,
  type TerminalContextDraft,
} from "./terminalContext";
import { appendDrawingContextsToPrompt } from "./drawingContext";
import { appendFileSelectionContextsToPrompt } from "./fileSelectionContext";
import { appendPickedElementContextsToPrompt } from "./pickedElementContext";
import { appendTranscriptHighlightContextsToPrompt } from "./transcriptHighlightContext";

function makeContext(overrides?: Partial<TerminalContextDraft>): TerminalContextDraft {
  return {
    id: "context-1",
    threadId: ThreadId.make("thread-1"),
    terminalId: "default",
    terminalLabel: "Terminal 1",
    lineStart: 12,
    lineEnd: 13,
    text: "git status\nOn branch main",
    createdAt: "2026-03-13T12:00:00.000Z",
    ...overrides,
  };
}

describe("terminalContext", () => {
  it("formats terminal labels with line ranges", () => {
    expect(formatTerminalContextLabel(makeContext())).toBe("Terminal 1 lines 12-13");
    expect(
      formatTerminalContextLabel(
        makeContext({
          lineStart: 9,
          lineEnd: 9,
        }),
      ),
    ).toBe("Terminal 1 line 9");
  });

  it("builds a numbered terminal context block", () => {
    expect(buildTerminalContextBlock([makeContext()])).toBe(
      [
        "<terminal_context>",
        "- Terminal 1 lines 12-13:",
        "  12 | git status",
        "  13 | On branch main",
        "</terminal_context>",
      ].join("\n"),
    );
  });

  it("appends terminal context blocks after prompt text", () => {
    expect(appendTerminalContextsToPrompt("Investigate this", [makeContext()])).toBe(
      [
        "Investigate this",
        "",
        "<terminal_context>",
        "- Terminal 1 lines 12-13:",
        "  12 | git status",
        "  13 | On branch main",
        "</terminal_context>",
      ].join("\n"),
    );
  });

  it("replaces inline placeholders with inline terminal labels before appending context blocks", () => {
    expect(
      appendTerminalContextsToPrompt(
        `Investigate ${INLINE_TERMINAL_CONTEXT_PLACEHOLDER} carefully`,
        [makeContext()],
      ),
    ).toBe(
      [
        "Investigate @terminal-1:12-13 carefully",
        "",
        "<terminal_context>",
        "- Terminal 1 lines 12-13:",
        "  12 | git status",
        "  13 | On branch main",
        "</terminal_context>",
      ].join("\n"),
    );
  });

  it("extracts terminal context blocks from message text", () => {
    const prompt = appendTerminalContextsToPrompt("Investigate this", [makeContext()]);
    expect(extractTrailingTerminalContexts(prompt)).toEqual({
      promptText: "Investigate this",
      contextCount: 1,
      previewTitle: "Terminal 1 lines 12-13\n12 | git status\n13 | On branch main",
      contexts: [
        {
          header: "Terminal 1 lines 12-13",
          body: "12 | git status\n13 | On branch main",
        },
      ],
    });
  });

  it("derives displayed user message state from terminal and highlight context prompts", () => {
    const terminalPrompt = appendTerminalContextsToPrompt("Investigate this", [makeContext()]);
    const prompt = appendTranscriptHighlightContextsToPrompt(terminalPrompt, [
      {
        sourceMessageId: MessageId.make("assistant-1"),
        sourceRole: "assistant",
        selectedText: "What does this part mean?",
        note: "I mean the last sentence.",
      },
    ]);

    expect(deriveDisplayedUserMessageState(prompt)).toMatchObject({
      visibleText: "Investigate this",
      copyText: prompt,
      contextCount: 1,
      contexts: [
        {
          header: "Terminal 1 lines 12-13",
          body: "12 | git status\n13 | On branch main",
        },
      ],
      transcriptHighlights: [
        {
          sourceRole: "assistant",
          sourceMessageId: "assistant-1",
          selectedText: "What does this part mean?",
          note: "I mean the last sentence.",
        },
      ],
    });
  });

  it("derives displayed user message state from terminal context prompts", () => {
    const prompt = appendTerminalContextsToPrompt("Investigate this", [makeContext()]);
    expect(deriveDisplayedUserMessageState(prompt)).toEqual({
      visibleText: "Investigate this",
      copyText: prompt,
      contextCount: 1,
      previewTitle: "Terminal 1 lines 12-13\n12 | git status\n13 | On branch main",
      contexts: [
        {
          header: "Terminal 1 lines 12-13",
          body: "12 | git status\n13 | On branch main",
        },
      ],
      transcriptHighlights: [],
      pickedElements: [],
      drawings: [],
    });
  });

  it("peels picked elements and drawings appended after the other context blocks", () => {
    // The send path appends terminal contexts, then highlights, then picked
    // elements, then drawings; the display must unwind all of it or none of
    // the earlier blocks are found either.
    const pickedElement = {
      note: "move this below the heading",
      styleChanges: [],
      tagName: "p",
      role: "paragraph",
      name: "Facility Services",
      selector: "#top > p",
      text: null,
      width: 477,
      height: 49,
      url: "http://localhost:4321/",
    };
    const prompt = appendDrawingContextsToPrompt(
      appendPickedElementContextsToPrompt(
        appendTranscriptHighlightContextsToPrompt(
          appendTerminalContextsToPrompt("Investigate this", [makeContext()]),
          [
            {
              sourceMessageId: MessageId.make("assistant-1"),
              sourceRole: "assistant",
              selectedText: "What does this part mean?",
              note: "I mean the last sentence.",
            },
          ],
        ),
        [pickedElement],
      ),
      [
        {
          note: "gold, like this",
          imageDataUrl: "data:image/png;base64,AAAA",
          url: "http://localhost:4321/",
          elements: [],
        },
      ],
    );

    expect(deriveDisplayedUserMessageState(prompt)).toMatchObject({
      visibleText: "Investigate this",
      copyText: prompt,
      contexts: [{ header: "Terminal 1 lines 12-13" }],
      transcriptHighlights: [{ selectedText: "What does this part mean?" }],
      pickedElements: [pickedElement],
      drawings: [{ note: "gold, like this", url: "http://localhost:4321/", circled: [] }],
    });
  });

  it("preserves prompt text when no trailing terminal context block exists", () => {
    expect(extractTrailingTerminalContexts("No attached context")).toEqual({
      promptText: "No attached context",
      contextCount: 0,
      previewTitle: null,
      contexts: [],
    });
  });

  it("returns null preview title when every context is invalid", () => {
    expect(
      buildTerminalContextPreviewTitle([
        makeContext({
          terminalId: "   ",
        }),
        makeContext({
          id: "context-2",
          text: "\n\n",
        }),
      ]),
    ).toBeNull();
  });

  it("tracks inline terminal context placeholders in prompt text", () => {
    const placeholder = INLINE_TERMINAL_CONTEXT_PLACEHOLDER;
    expect(countInlineTerminalContextPlaceholders(`a${placeholder}b${placeholder}`)).toBe(2);
    expect(ensureInlineTerminalContextPlaceholders("Investigate this", 2)).toBe(
      `${placeholder}${placeholder}Investigate this`,
    );
    expect(insertInlineTerminalContextPlaceholder("abc", 1)).toEqual({
      prompt: `a ${placeholder} bc`,
      cursor: 4,
      contextIndex: 0,
    });
    expect(removeInlineTerminalContextPlaceholder(`a${placeholder}b${placeholder}c`, 1)).toEqual({
      prompt: `a${placeholder}bc`,
      cursor: 3,
    });
    expect(stripInlineTerminalContextPlaceholders(`a${placeholder}b`)).toBe("ab");
  });

  it("inserts a placeholder after a file mention when given the expanded prompt cursor", () => {
    const placeholder = INLINE_TERMINAL_CONTEXT_PLACEHOLDER;
    expect(insertInlineTerminalContextPlaceholder("Inspect @package.json ", 22)).toEqual({
      prompt: `Inspect @package.json ${placeholder} `,
      cursor: 24,
      contextIndex: 0,
    });
  });

  it("adds a trailing space and consumes an existing trailing space at the insertion point", () => {
    const placeholder = INLINE_TERMINAL_CONTEXT_PLACEHOLDER;
    expect(insertInlineTerminalContextPlaceholder("yo whats", 3)).toEqual({
      prompt: `yo ${placeholder} whats`,
      cursor: 5,
      contextIndex: 0,
    });
  });

  it("marks contexts without snapshot text as expired and filters them from sendable contexts", () => {
    const liveContext = makeContext();
    const expiredContext = makeContext({
      id: "context-2",
      text: "",
    });

    expect(hasTerminalContextText(liveContext)).toBe(true);
    expect(isTerminalContextExpired(liveContext)).toBe(false);
    expect(hasTerminalContextText(expiredContext)).toBe(false);
    expect(isTerminalContextExpired(expiredContext)).toBe(true);
    expect(filterTerminalContextsWithText([expiredContext, liveContext])).toEqual([liveContext]);
  });

  it("formats and materializes inline terminal labels from placeholder positions", () => {
    expect(formatInlineTerminalContextLabel(makeContext())).toBe("@terminal-1:12-13");
    expect(
      materializeInlineTerminalContextPrompt(
        `Investigate ${INLINE_TERMINAL_CONTEXT_PLACEHOLDER} carefully`,
        [makeContext()],
      ),
    ).toBe("Investigate @terminal-1:12-13 carefully");
  });

  it("hides legacy attachment-only stand-in prompts when the message has attachments", () => {
    const legacyImagePrompt =
      "[User attached one or more images without additional text. Respond using the conversation context and the attached image(s).]";

    expect(
      deriveDisplayedUserMessageState(ATTACHMENT_ONLY_PROVIDER_PROMPT, { hasAttachments: true }),
    ).toEqual({
      visibleText: "",
      copyText: "",
      contextCount: 0,
      previewTitle: null,
      contexts: [],
      transcriptHighlights: [],
      pickedElements: [],
      drawings: [],
    });
    expect(
      deriveDisplayedUserMessageState(legacyImagePrompt, { hasAttachments: true }),
    ).toMatchObject({
      visibleText: "",
      copyText: "",
    });
    // Without attachments, pasting the string verbatim stays visible.
    expect(deriveDisplayedUserMessageState(ATTACHMENT_ONLY_PROVIDER_PROMPT)).toMatchObject({
      visibleText: ATTACHMENT_ONLY_PROVIDER_PROMPT,
      copyText: ATTACHMENT_ONLY_PROVIDER_PROMPT,
    });
  });

  it("peels terminal and highlight contexts even when a file selection is also attached", () => {
    const terminalContexts = [makeContext()];
    const materialized = materializeInlineTerminalContextPrompt(
      `Check ${INLINE_TERMINAL_CONTEXT_PLACEHOLDER}`,
      terminalContexts,
    );
    const withFileSelection = appendFileSelectionContextsToPrompt(materialized, [
      {
        relativePath: "src/app.ts",
        startLine: 1,
        endLine: 2,
        selectedText: `const marker = "${INLINE_TERMINAL_CONTEXT_PLACEHOLDER}";\nexport default marker;`,
      },
    ]);
    const withTerminal = appendTerminalContextBlockToPrompt(withFileSelection, terminalContexts);
    const prompt = appendTranscriptHighlightContextsToPrompt(withTerminal, [
      {
        sourceMessageId: MessageId.make("assistant-1"),
        sourceRole: "assistant",
        selectedText: "Some quoted reply",
        note: "Explain this",
      },
    ]);

    const displayed = deriveDisplayedUserMessageState(prompt);
    expect(displayed.visibleText).toContain("Check @terminal-1:12-13");
    expect(displayed.visibleText).toContain("`src/app.ts:1-2`");
    expect(displayed.visibleText).toContain(INLINE_TERMINAL_CONTEXT_PLACEHOLDER);
    expect(displayed.visibleText).not.toContain("<terminal_context>");
    expect(displayed.visibleText).not.toContain("<highlight_contexts>");
    expect(displayed.contexts).toHaveLength(1);
    expect(displayed.transcriptHighlights).toHaveLength(1);
  });

  it("does not truncate selected file contents that contain literal context tags", () => {
    const terminalContexts = [makeContext()];
    const withFileSelection = appendFileSelectionContextsToPrompt("Check this parser", [
      {
        relativePath: "apps/web/src/lib/terminalContext.ts",
        startLine: 50,
        endLine: 56,
        selectedText: [
          'const open = "<terminal_context>\\n";',
          "<terminal_context>",
          "literal example inside code",
          "<highlight_contexts>",
          "still inside selected file",
        ].join("\n"),
      },
    ]);
    const prompt = appendTranscriptHighlightContextsToPrompt(
      appendTerminalContextBlockToPrompt(withFileSelection, terminalContexts),
      [
        {
          sourceMessageId: MessageId.make("assistant-1"),
          sourceRole: "assistant",
          selectedText: "quoted reply",
          note: "note",
        },
      ],
    );

    const displayed = deriveDisplayedUserMessageState(prompt);
    expect(displayed.visibleText).toContain("still inside selected file");
    expect(displayed.visibleText).toContain("literal example inside code");
    expect(displayed.contexts).toHaveLength(1);
    expect(displayed.transcriptHighlights).toHaveLength(1);
  });
});
