import { MessageId, ThreadId } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  appendTerminalContextBlockToPrompt,
  appendTerminalContextsToPrompt,
  deriveDisplayedUserMessageState,
  INLINE_TERMINAL_CONTEXT_PLACEHOLDER,
  insertInlineTerminalContextPlaceholder,
  materializeInlineTerminalContextPrompt,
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
