/**
 * Plain text with its web addresses rendered as clickable links.
 *
 * Notices, archived transcripts, peer messages, and provider status details are
 * plain text rather than Markdown. Running them through here promotes http(s)
 * URLs and bare localhost addresses into real links using the shared web-link
 * detector and appearance.
 *
 * @module linkifiedText
 */
import type { ScopedThreadRef } from "@threadlines/contracts";
import { findWebLinkSpans } from "@threadlines/shared/chatLinks";
import { Fragment, type ReactNode } from "react";

import { ChatWebLink } from "../components/chat/ChatWebLink";
import { cn } from "./utils";

export type LinkifiedTextSegment =
  | {
      readonly kind: "text";
      readonly value: string;
      /** Offset in the source text. Unique per segment, so it doubles as a key. */
      readonly start: number;
    }
  | {
      readonly kind: "link";
      readonly value: string;
      /** Loadable URL (`http://` prepended for bare localhost addresses). */
      readonly href: string;
      /** Offset in the source text. Unique per segment, so it doubles as a key. */
      readonly start: number;
    };

/**
 * Splits text into alternating plain and link runs. Concatenating every
 * segment's value reproduces the input exactly, so nothing is dropped or
 * reordered by making a URL clickable.
 */
export function splitTextIntoLinkSegments(text: string): ReadonlyArray<LinkifiedTextSegment> {
  const segments: LinkifiedTextSegment[] = [];
  let cursor = 0;

  for (const span of findWebLinkSpans(text)) {
    if (span.start > cursor) {
      segments.push({ kind: "text", value: text.slice(cursor, span.start), start: cursor });
    }
    segments.push({ kind: "link", value: span.text, href: span.url, start: span.start });
    cursor = span.end;
  }

  if (cursor < text.length) {
    segments.push({ kind: "text", value: text.slice(cursor), start: cursor });
  }
  return segments;
}

/**
 * Renders `text` with its web addresses as clickable links. Text without a URL
 * renders directly (via `renderText` when given, else as a plain string), so
 * callers can use this anywhere a string used to sit.
 */
export function LinkifiedText({
  text,
  className,
  threadRef = null,
  renderText,
}: {
  readonly text: string;
  readonly className?: string;
  readonly threadRef?: ScopedThreadRef | null;
  /** Optional inline transform (such as search-match highlighting) applied to both plain and linked text. */
  readonly renderText?: ((value: string, start: number) => ReactNode) | undefined;
}): ReactNode {
  const segments = splitTextIntoLinkSegments(text);
  if (!segments.some((segment) => segment.kind === "link")) {
    return renderText ? renderText(text, 0) : text;
  }

  return (
    <>
      {segments.map((segment) =>
        segment.kind === "link" ? (
          <ChatWebLink
            key={segment.start}
            href={segment.href}
            threadRef={threadRef}
            className={cn("web-link", className)}
          >
            {renderText ? renderText(segment.value, segment.start) : segment.value}
          </ChatWebLink>
        ) : (
          <Fragment key={segment.start}>
            {renderText ? renderText(segment.value, segment.start) : segment.value}
          </Fragment>
        ),
      )}
    </>
  );
}
