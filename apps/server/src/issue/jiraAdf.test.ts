import { describe, expect, it } from "vite-plus/test";

import { adfToMarkdown, markdownToAdf } from "./jiraAdf.ts";

describe("jiraAdf", () => {
  it("converts standard Markdown to ADF and back losslessly with hasUnsupportedNodes = false", () => {
    const source = [
      "## Summary",
      "",
      "Fix **crash** in *parser* with `inline` and [docs](https://example.com/docs) ~~old~~.",
      "",
      "- First item",
      "- Second item",
      "",
      "1. Step one",
      "2. Step two",
      "",
      "> Quoted context",
      "",
      "```ts",
      "const x = 1;",
      "```",
      "",
      "---",
    ].join("\n");

    const adf = markdownToAdf(source);
    expect(adf.version).toBe(1);
    expect(adf.type).toBe("doc");

    const roundTrip = adfToMarkdown(adf);
    expect(roundTrip.hasUnsupportedNodes).toBe(false);
    expect(roundTrip.markdown).toContain("## Summary");
    expect(roundTrip.markdown).toContain("**crash**");
    expect(roundTrip.markdown).toContain("*parser*");
    expect(roundTrip.markdown).toContain("`inline`");
    expect(roundTrip.markdown).toContain("[docs](https://example.com/docs)");
    expect(roundTrip.markdown).toContain("~~old~~");
    expect(roundTrip.markdown).toContain("- First item");
    expect(roundTrip.markdown).toContain("1. Step one");
    expect(roundTrip.markdown).toContain("> Quoted context");
    expect(roundTrip.markdown).toContain("```ts\nconst x = 1;\n```");
    expect(roundTrip.markdown).toContain("---");
  });

  it("flags attachments, tables, panels, mentions, and smart cards as non-lossless while rendering them readably", () => {
    const richDoc = {
      version: 1,
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "See " },
            { type: "mention", attrs: { id: "acc-1", text: "@Jane" } },
            { type: "text", text: " " },
            { type: "status", attrs: { text: "BLOCKED" } },
          ],
        },
        {
          type: "mediaSingle",
          content: [{ type: "media", attrs: { id: "file-1", alt: "screenshot.png" } }],
        },
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  content: [{ type: "paragraph", content: [{ type: "text", text: "Env" }] }],
                },
                {
                  type: "tableHeader",
                  content: [{ type: "paragraph", content: [{ type: "text", text: "Status" }] }],
                },
              ],
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [{ type: "paragraph", content: [{ type: "text", text: "Prod" }] }],
                },
                {
                  type: "tableCell",
                  content: [{ type: "paragraph", content: [{ type: "text", text: "Red" }] }],
                },
              ],
            },
          ],
        },
      ],
    };

    const result = adfToMarkdown(richDoc);
    expect(result.hasUnsupportedNodes).toBe(true);
    expect(result.markdown).toContain("@Jane");
    expect(result.markdown).toContain("`BLOCKED`");
    expect(result.markdown).toContain("*[Attachment: screenshot.png]*");
    expect(result.markdown).toContain("| Env | Status |");
    expect(result.markdown).toContain("| Prod | Red |");
  });

  it("escapes backslashes and pipes in table cells so a trailing backslash can't split a cell", () => {
    const cell = (type: "tableHeader" | "tableCell", text: string) => ({
      type,
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    });
    const result = adfToMarkdown({
      type: "doc",
      version: 1,
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [cell("tableHeader", "Path"), cell("tableHeader", "Note")],
            },
            {
              type: "tableRow",
              content: [cell("tableCell", "C:\\temp\\"), cell("tableCell", "a|b")],
            },
          ],
        },
      ],
    });
    expect(result.markdown).toContain("| C:\\\\temp\\\\ | a\\|b |");
  });

  it("treats null/empty descriptions as editable empty markdown", () => {
    expect(adfToMarkdown(null)).toEqual({ markdown: "", hasUnsupportedNodes: false });
    expect(adfToMarkdown(undefined)).toEqual({ markdown: "", hasUnsupportedNodes: false });
    expect(markdownToAdf("   ")).toEqual({ version: 1, type: "doc", content: [] });
  });

  it("handles fenced code blocks with info strings containing spaces without hanging", () => {
    const adf = markdownToAdf('```ts title="example.ts"\nconst ok = true;\n```\n\nAfter fence.');
    expect(adf.content).toHaveLength(2);
    expect(adf.content[0]).toMatchObject({
      type: "codeBlock",
      attrs: { language: "ts" },
      content: [{ type: "text", text: "const ok = true;" }],
    });
    expect(adf.content[1]).toMatchObject({
      type: "paragraph",
      content: [{ type: "text", text: "After fence." }],
    });
  });

  it("protects plain text containing literal Markdown syntax and combined marks from destructive edits", () => {
    const literalMarkdownDoc = {
      version: 1,
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "Keep **draft** untouched" }],
        },
      ],
    };
    expect(adfToMarkdown(literalMarkdownDoc).hasUnsupportedNodes).toBe(true);

    const boldLinkDoc = {
      version: 1,
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "Docs",
              marks: [{ type: "strong" }, { type: "link", attrs: { href: "https://example.com" } }],
            },
          ],
        },
      ],
    };
    expect(adfToMarkdown(boldLinkDoc).hasUnsupportedNodes).toBe(true);
  });
});
