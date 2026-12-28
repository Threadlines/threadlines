/**
 * How the chat's Feeds stand for this reader: which notes may shorten, when
 * folding waits for them, and which parts they opened. The Feed itself, one
 * per agent and turn, is feed.ts.
 */
import { type RefObject, useEffect, useState } from "react";

import { CODEX_INLINE_VISUALIZATION_DIRECTIVE } from "../../lib/codexInlineVisualization";
import { IMAGE_FILE_EXTENSIONS } from "../../lib/imageFilePaths";
import { findBareImagePaths } from "../../markdown-links";
import type { TimelineEntry } from "../../session-logic";
import { feedStep, stepLandedAt } from "./feedSteps";
import { userWrote } from "./timelineRowKinds";

export interface FeedView {
  /**
   * When the reader took hold of the chat (scrolled up, selected text, opened
   * a step). What they see stays as it was then: what lands after it is added
   * under it, a few steps of each update and one line for the rest. Null while
   * they follow the end.
   */
  readonly heldAt: string | null;
  /** What the reader opened: a Feed's whole list by its row id, one part of
   *  it (feedPartId), or the steps an update holds back, by their row's id. */
  readonly opened: ReadonlySet<string>;
}

export function sameFeedView(
  left: FeedView | null | undefined,
  right: FeedView | null | undefined,
): boolean {
  return (
    left === right ||
    (left != null &&
      right != null &&
      left.heldAt === right.heldAt &&
      sameIds(left.opened, right.opened))
  );
}

function sameIds(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left === right || (left.size === right.size && [...left].every((id) => right.has(id)));
}

/** From this length on a message may be part of the answer. */
const LONG_NOTE_LENGTH = 800;
/** A picture, a code block (fenced or indented), a table or a quote: something
 *  the agent wanted seen. Most agents are told to quote what they ask of the
 *  reader while they work (progressNoteInstructions.ts on the server). */
const SHOWN_CONTENT_RE =
  /!\[[^\]]*\]\(|^\s*(?:`{3}|~{3})|^(?: {4}|\t)\s*\S|^\s*\|?\s*:?-+:?\s*\||^ {0,3}>[ \t]*\S/m;
/** A picture's path in a link or in backticks, which the chat draws as the
 *  picture. It draws a path in plain text too: findBareImagePaths. */
const PICTURE_PATH_RE = new RegExp(
  `(?:\\]\\([^)]*|\`[^\`]*)\\.(?:${[...IMAGE_FILE_EXTENSIONS].join("|")})\\b`,
  "i",
);

/** Whether a message that is not its turn's last one may shorten and leave. */
export function foldsAsProgressNote(text: string): boolean {
  return (
    text.trim().length < LONG_NOTE_LENGTH &&
    !SHOWN_CONTENT_RE.test(text) &&
    !PICTURE_PATH_RE.test(text) &&
    findBareImagePaths(text).length === 0 &&
    !text.includes(CODEX_INLINE_VISUALIZATION_DIRECTIVE)
  );
}

/** The newest thing that can move a Feed on: a step that started or ended, or
 *  a message of the user's. */
export interface FeedEvent {
  readonly id: string;
  readonly at: string;
}

/** An agent's own words are no event: an answer starting folds nothing. */
export function newestFeedEvent(entries: ReadonlyArray<TimelineEntry>): FeedEvent | null {
  let newest: FeedEvent | null = null;
  // Steps end out of order, so every step since the user's message counts.
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.kind === "message") {
      if (!userWrote(entry.message)) continue;
      const { id, createdAt } = entry.message;
      return newest !== null && newest.at >= createdAt ? newest : { id, at: createdAt };
    }
    if (entry.kind !== "work" || entry.entry.sourceAgentThreadId !== undefined) continue;
    const step = feedStep(entry.entry);
    if (step === null) continue;
    const at = stepLandedAt(entry.entry);
    if (newest === null || at > newest.at) {
      newest = { id: `${step.id}:${step.running ? "started" : "ended"}`, at };
    }
  }
  return newest;
}

/** Folding that waits: the reader is scrolled up, or has hold of something. */
export interface HeldFeed {
  readonly at: string;
  /** The newest event so far, so folding catches up with the next one. */
  readonly newestId: string | null;
}

/**
 * Updates shorten and leave only as a step or a message of the user's lands
 * while the reader follows the end of the chat. Away from it they stay where
 * they are, and coming back folds nothing by itself: the next one does.
 */
export function nextHeldFeed(
  held: HeldFeed | null,
  now: { readonly following: boolean; readonly newest: FeedEvent | null },
): HeldFeed | null {
  const newestId = now.newest?.id ?? null;
  if (now.following) {
    return held !== null && held.newestId !== newestId ? null : held;
  }
  // Before every step: nothing folds.
  if (held === null) return { at: now.newest?.at ?? "", newestId };
  return held.newestId === newestId ? held : { ...held, newestId };
}

/** A step or a line of steps the reader opened, among the rows drawn now. */
const OPENED_STEPS = '[data-activity-group] [aria-expanded="true"]';

/**
 * Whether the reader has text selected in `containerRef`, the keyboard on
 * something in it, or steps opened: folding then would take it away. A control
 * clicked with the mouse keeps focus long after, so only a visible focus
 * counts. Looks again as each step lands (`newestId`) and as the reader comes
 * back to the end, since opened steps scroll out of the chat and back into it
 * without an event.
 */
export function useReaderHoldsChat(
  containerRef: RefObject<HTMLElement | null>,
  newestId: string | null,
  atEnd: boolean,
): boolean {
  const [holds, setHolds] = useState(false);
  useEffect(() => {
    const check = () => {
      const container = containerRef.current;
      const selection = document.getSelection();
      const focused = document.activeElement;
      setHolds(
        container !== null &&
          ((selection !== null &&
            !selection.isCollapsed &&
            (container.contains(selection.anchorNode) ||
              container.contains(selection.focusNode))) ||
            (focused !== null &&
              container.contains(focused) &&
              focused.matches(":focus-visible")) ||
            container.querySelector(OPENED_STEPS) !== null),
      );
    };
    check();
    // A blur leaves nothing focused until the focus that follows it, and a
    // click opens a step only once it has been handled.
    const checkSoon = () => queueMicrotask(check);
    document.addEventListener("selectionchange", check);
    document.addEventListener("focusin", check);
    document.addEventListener("focusout", checkSoon);
    document.addEventListener("click", checkSoon);
    return () => {
      document.removeEventListener("selectionchange", check);
      document.removeEventListener("focusin", check);
      document.removeEventListener("focusout", checkSoon);
      document.removeEventListener("click", checkSoon);
    };
  }, [atEnd, containerRef, newestId]);
  return holds;
}

/** A part of a Feed the reader can open: an update by its id, or one of the
 *  lists its words stand for. */
export type FeedList = "files" | "failed" | "warnings";

export function feedPartId(feedId: string, part: string): string {
  return `${feedId}${PART_MARK}${part}`;
}

/** No id has a line break in it. */
const PART_MARK = "\n";

export const NO_OPENED_FEEDS: ReadonlySet<string> = new Set();

// By thread, while the app runs: a chat opened again is as it was left.
const openedFeeds = new Map<string, ReadonlySet<string>>();

export function readOpenedFeeds(threadKey: string): ReadonlySet<string> {
  return openedFeeds.get(threadKey) ?? NO_OPENED_FEEDS;
}

export function rememberOpenedFeeds(threadKey: string, opened: ReadonlySet<string>): void {
  if (opened.size === 0) openedFeeds.delete(threadKey);
  else openedFeeds.set(threadKey, opened);
}

/** Opens or closes a Feed's list, or one part of it. A Feed shows one part at
 *  a time, so the next one opens where the last one was. */
export function withFeedOpen(
  opened: ReadonlySet<string>,
  id: string,
  open: boolean,
): ReadonlySet<string> {
  if (opened.has(id) === open) return opened;
  const next = new Set(opened);
  const mark = id.lastIndexOf(PART_MARK);
  if (open && mark >= 0) {
    const siblings = id.slice(0, mark + 1);
    for (const other of opened) if (other.startsWith(siblings)) next.delete(other);
  }
  if (open) next.add(id);
  else next.delete(id);
  return next.size === 0 ? NO_OPENED_FEEDS : next;
}
