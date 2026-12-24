import { describe, expect, it } from "vite-plus/test";

import { answerHeadline } from "./sideTurns.ts";

describe("answerHeadline", () => {
  it.each([
    [
      "the first line, as plain words",
      "**I would hold [#1684](https://example.com/1684) for fixes.** One `DELETE` differs.\n\nMore.",
      "I would hold #1684 for fixes. One DELETE differs.",
    ],
    [
      "a bare heading with the line under it",
      "## Findings\n\n1. **High: a second tap freezes the board.**\n2. Another.",
      "Findings: High: a second tap freezes the board.",
    ],
    [
      "a heading over a table on its own, not with a line from the next section",
      "### Defects\n\n| Text | Why |\n| --- | --- |\n\n### The rest\n\nThe rest is fine.",
      "Defects",
    ],
    ["nothing when there are no words", "---\n\n", ""],
  ])("gives %s", (_, text, headline) => {
    expect(answerHeadline(text)).toBe(headline);
  });

  it("reads a link to a path with brackets in it as its words", () => {
    expect(answerHeadline("Fix [the page](routes/(app)/page.tsx) first.")).toBe(
      "Fix the page first.",
    );
  });

  // It runs on the server, over whatever an agent wrote. A pattern that starts
  // over at every bracket needs many seconds for these and runs out of time.
  it.each(["[", "[(](", "_"])("gets through a very long line of %s", (piece) => {
    expect(answerHeadline(`a${piece.repeat(200_000)}b`).length).toBeLessThanOrEqual(301);
  });

  it("cuts a long paragraph short", () => {
    const headline = answerHeadline("word ".repeat(200));
    expect(headline.length).toBeLessThanOrEqual(301);
    expect(headline.endsWith("word…")).toBe(true);
  });
});
