import { searchQueryHighlightValues } from "@threadlines/shared/searchRanking";

export interface SearchTextHighlightSegment {
  readonly text: string;
  readonly highlighted: boolean;
  readonly start: number;
  readonly end: number;
}

export interface SearchTextHighlightSpan {
  readonly start: number;
  readonly end: number;
}

function escapeRegularExpression(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function searchHighlightPattern(value: string): string {
  return value.split(/\s+/u).map(escapeRegularExpression).join("\\s+");
}

export function findSearchTextHighlightSpans(
  text: string,
  query: string,
): SearchTextHighlightSpan[] {
  const terms = searchQueryHighlightValues(query);
  if (text.length === 0 || terms.length === 0) {
    return [];
  }

  const pattern = new RegExp(terms.map(searchHighlightPattern).join("|"), "giu");
  return [...text.matchAll(pattern)].flatMap((match) => {
    const start = match.index;
    const matchedText = match[0];
    return start === undefined || matchedText.length === 0
      ? []
      : [{ start, end: start + matchedText.length }];
  });
}

export function splitSearchTextHighlightSegments(
  text: string,
  query: string,
): SearchTextHighlightSegment[] {
  return sliceSearchTextHighlightSegments(
    text,
    findSearchTextHighlightSpans(text, query),
    0,
    text.length,
  );
}

/**
 * Intersects full-string highlight spans with a `[sliceStart, sliceEnd)` slice
 * of `fullText`, so a query spanning a link boundary (such as `(https://...)`)
 * highlights across both the surrounding text and the link label.
 */
export function sliceSearchTextHighlightSegments(
  fullText: string,
  spans: ReadonlyArray<SearchTextHighlightSpan>,
  sliceStart: number,
  sliceEnd: number,
): SearchTextHighlightSegment[] {
  if (sliceEnd <= sliceStart) {
    return [];
  }
  const segments: SearchTextHighlightSegment[] = [];
  let cursor = sliceStart;
  for (const span of spans) {
    if (span.end <= sliceStart) {
      continue;
    }
    if (span.start >= sliceEnd) {
      break;
    }
    const overlapStart = Math.max(span.start, sliceStart);
    const overlapEnd = Math.min(span.end, sliceEnd);
    if (overlapStart > cursor) {
      segments.push({
        text: fullText.slice(cursor, overlapStart),
        highlighted: false,
        start: cursor,
        end: overlapStart,
      });
    }
    segments.push({
      text: fullText.slice(overlapStart, overlapEnd),
      highlighted: true,
      start: overlapStart,
      end: overlapEnd,
    });
    cursor = overlapEnd;
  }
  if (cursor < sliceEnd) {
    segments.push({
      text: fullText.slice(cursor, sliceEnd),
      highlighted: false,
      start: cursor,
      end: sliceEnd,
    });
  }
  return segments;
}
