import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { LinkifiedText, splitTextIntoLinkSegments } from "./linkifiedText";
import {
  findSearchTextHighlightSpans,
  sliceSearchTextHighlightSegments,
} from "./searchTextHighlight";

describe("LinkifiedText", () => {
  it("turns a URL in provider detail text into a new-tab link and leaves the sentence intact", () => {
    const text = "CLI not detected. Install it from https://claude.ai/download, then sign in.";
    const markup = renderToStaticMarkup(<LinkifiedText text={text} />);

    expect(markup).toContain('href="https://claude.ai/download"');
    expect(markup).toContain('target="_blank"');
    expect(markup).toContain('rel="noopener noreferrer"');
    expect(markup).toContain('class="web-link"');
    // The trailing comma belongs to the sentence, not the address.
    expect(markup).not.toContain("https://claude.ai/download,&quot;");
    // Concatenating the segments reproduces the input byte for byte: making
    // the URL clickable drops and reorders nothing.
    const segments = splitTextIntoLinkSegments(text);
    expect(segments.map((segment) => segment.value).join("")).toBe(text);
    expect(segments.filter((segment) => segment.kind === "link").map((s) => s.value)).toEqual([
      "https://claude.ai/download",
    ]);
  });

  it("links bare localhost addresses and preserves balanced parentheses in URLs", () => {
    const text =
      "Check localhost:5173/app and (https://en.wikipedia.org/wiki/Link_(disambiguation)).";
    const markup = renderToStaticMarkup(<LinkifiedText text={text} />);

    expect(markup).toContain('href="http://localhost:5173/app"');
    expect(markup).toContain(">localhost:5173/app</a>");
    expect(markup).toContain('href="https://en.wikipedia.org/wiki/Link_(disambiguation)"');
    expect(
      splitTextIntoLinkSegments(text)
        .map((segment) => segment.value)
        .join(""),
    ).toBe(text);
  });

  it("applies renderText inside both plain text and link labels, including matches crossing link boundaries", () => {
    const text = "See (https://example.com/guide) now";
    const spans = findSearchTextHighlightSpans(text, "(https://example.com/guide)");
    const markup = renderToStaticMarkup(
      <LinkifiedText
        text={text}
        renderText={(value, start) =>
          sliceSearchTextHighlightSegments(text, spans, start, start + value.length).map((seg) =>
            seg.highlighted ? <mark key={seg.start}>{seg.text}</mark> : seg.text,
          )
        }
      />,
    );

    expect(markup).toContain("<mark>(</mark>");
    expect(markup).toContain('href="https://example.com/guide"');
    expect(markup).toContain("<mark>https://example.com/guide</mark>");
    expect(markup).toContain("<mark>)</mark>");
  });

  it("renders text without a URL as plain text", () => {
    expect(renderToStaticMarkup(<LinkifiedText text="CLI not detected on PATH." />)).toBe(
      "CLI not detected on PATH.",
    );
  });
});
