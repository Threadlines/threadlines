import { describe, expect, it } from "vitest";

import {
  splitStreamingAssistantMarkdownFlush,
  STREAMING_MARKDOWN_START,
  streamingMarkdownStateAfter,
} from "./streamingMarkdownFlush.ts";

/** Feeds `text` in `size`-character chunks the way ingestion batches it; reports what waited after each. */
function stream(text: string, size: number) {
  let state = STREAMING_MARKDOWN_START;
  let buffered = "";
  let sent = "";
  const waiting: string[] = [];
  for (let index = 0; index < text.length; index += size) {
    buffered += text.slice(index, index + size);
    const { readyText, pendingText } = splitStreamingAssistantMarkdownFlush(buffered, state);
    if (readyText.length > 0) {
      sent += readyText;
      state = streamingMarkdownStateAfter(readyText, state);
      buffered = pendingText;
    }
    waiting.push(buffered);
  }
  return { sent, buffered, waiting };
}

const REPLY = [
  "Change this:\n\n",
  "```diff\n",
  "-  const end = start + pageSize;\n",
  "+  const end = Math.min(items[start + pageSize], *limit);\n",
  "```\n\n",
  "```ts\n",
  "const page = Number(url.searchParams.get(`page`) ?? 1);\n",
  "```\n\n",
  "Done **now**.",
].join("");

describe("splitStreamingAssistantMarkdownFlush", () => {
  it("sends punctuation inside code without waiting for another paragraph", () => {
    for (const example of ["`f(*args, **kwargs)`", "`[`", "`\\`", "``a`[*b``", "`a || b`"]) {
      const text = "Use " + example + " here.";
      for (let size = 1; size <= text.length; size++) {
        expect(stream(text, size).sent).toBe(text);
      }
    }
  });

  it("never sends a goal marker that ends a reply, however it is cut", () => {
    for (const marker of ["<!-- GOAL_COMPLETE -->", "<!-- GOAL_BLOCKED: need a <key> -->\n"]) {
      const text = "Done.\n" + marker;
      for (let size = 1; size <= text.length; size++) {
        expect(stream(text, size)).toMatchObject({ sent: "Done.\n", buffered: marker });
      }
      const goesOn = text + " More.";
      expect(stream(goesOn, 1).sent).toBe(goesOn);
    }
  });

  it("does not wait on other comments or a plain less-than sign", () => {
    for (const text of [
      "a < b",
      "a <!-- note --> b",
      "<!-- GOAL_POST",
      "x <!- y",
      "Show \\<!-- GOAL_COMPLETE -->",
    ]) {
      for (let size = 1; size <= text.length; size++) {
        expect(stream(text, size).sent).toBe(text);
      }
    }
  });

  it("keeps table separators outside inline code", () => {
    const header = "| Test | Result |\n| --- | --- |\n";
    const row = "| `a || b` | true |";
    expect(stream(header + row, header.length).buffered).toBe(row);
    expect(stream(header + row + "\n", header.length).buffered).toBe("");
  });

  it("releases unmatched markers at a paragraph break and still holds the new span", () => {
    for (const marker of ["*nix", "[0, n)", "`open", "[docs](url"]) {
      for (const gap of ["\n\n", "\r\n \t\r\n"]) {
        const prefix = "Try " + marker + gap + "Next ";
        const text = prefix + "**still open";
        for (const size of [1, 3, text.length]) {
          expect(stream(text, size).sent).toBe(prefix);
        }
      }
    }
  });

  it("keeps outer markers open across code and soft line breaks", () => {
    for (const span of ["**see `a**`\nmore", "[see `]`\nmore", "`x\ny"]) {
      expect(stream("Read " + span, 1).buffered).toBe(span);
    }
  });

  it("sends a code block as it streams, wherever the batches cut its fences", () => {
    for (const size of [1, 2, 3, 5, 8]) {
      const { sent, buffered, waiting } = stream(REPLY, size);
      expect(sent + buffered).toBe(REPLY);
      // Brackets, stars and backticks inside the blocks never hold the text after them.
      const insideBlocks = waiting.slice(
        Math.ceil(REPLY.indexOf("```diff") / size) + 2,
        Math.floor(REPLY.indexOf("Done") / size),
      );
      for (const held of insideBlocks) expect(held.length).toBeLessThanOrEqual(size + 3);
    }
  });

  it("finds a fence whose indent ended the batch before it", () => {
    let state = STREAMING_MARKDOWN_START;
    let buffered = "";
    for (const batch of ["```js\nx\n ", "```\n", "**unfinished"]) {
      buffered += batch;
      const { readyText, pendingText } = splitStreamingAssistantMarkdownFlush(buffered, state);
      state = streamingMarkdownStateAfter(readyText, state);
      buffered = pendingText;
    }
    // The block closed, so the open emphasis after it waits.
    expect(state.fence).toBeNull();
    expect(buffered).toBe("**unfinished");
  });

  it("still holds a span opened after the code blocks until it closes", () => {
    const text = REPLY.slice(0, REPLY.indexOf("now**") + 3);
    const { buffered } = stream(text, 4);
    expect(buffered.startsWith("**no")).toBe(true);
  });
});
