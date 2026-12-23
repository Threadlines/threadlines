/**
 * Progress notes: what an agent writes between steps, before its answer. The
 * newest one shows until the next message arrives, then folds with the older
 * ones under one "Progress" row above their steps (foldProgressNotes in
 * MessagesTimeline.logic.ts). Needs no label from the agent: the last message
 * of a turn always shows, so nothing has to guess whether it is the answer.
 *
 * This file holds what the timeline decides around that: which notes may fold,
 * when folding waits for the reader, and which rows the reader opened.
 */
import { compareTranscriptPosition } from "@threadlines/shared/transcriptOrder";
import { type RefObject, useEffect, useState } from "react";

import { CODEX_INLINE_VISUALIZATION_DIRECTIVE } from "../../lib/codexInlineVisualization";
import { IMAGE_FILE_EXTENSIONS } from "../../lib/imageFilePaths";
import { findBareImagePaths } from "../../markdown-links";
import type { TimelineEntry } from "../../session-logic";
import type { ChatMessage } from "../../types";

/** Where a message stands in the chat, as the chat orders them. */
export type NotePosition = Pick<ChatMessage, "createdAt" | "eventSequence">;

/** Which notes fold, and which Progress rows stand open. */
export interface ProgressNotesView {
  /**
   * Only messages up to this one fold the notes before them: later ones
   * arrived while the reader was busy with the chat. Null when every message
   * does.
   */
  readonly through: NotePosition | null;
  /** The Progress rows the reader opened, by row id. */
  readonly opened: ReadonlySet<string>;
}

export function sameProgressNotesView(
  left: ProgressNotesView | null | undefined,
  right: ProgressNotesView | null | undefined,
): boolean {
  return (
    left === right ||
    (left != null &&
      right != null &&
      samePosition(left.through, right.through) &&
      sameRows(left.opened, right.opened))
  );
}

function samePosition(left: NotePosition | null, right: NotePosition | null): boolean {
  return (
    left === right ||
    (left !== null && right !== null && compareTranscriptPosition(left, right) === 0)
  );
}

function sameRows(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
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

/** Whether a message that is not its turn's last one may fold away. */
export function foldsAsProgressNote(text: string): boolean {
  return (
    text.trim().length < LONG_NOTE_LENGTH &&
    !SHOWN_CONTENT_RE.test(text) &&
    !PICTURE_PATH_RE.test(text) &&
    findBareImagePaths(text).length === 0 &&
    !text.includes(CODEX_INLINE_VISUALIZATION_DIRECTIVE)
  );
}

/** The last message the thread's agents started of their own. */
export function newestAgentMessage(entries: ReadonlyArray<TimelineEntry>): ChatMessage | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (
      entry.kind === "message" &&
      entry.message.role === "assistant" &&
      entry.message.sideTurnId === undefined &&
      entry.message.text.trim().length > 0
    ) {
      return entry.message;
    }
  }
  return null;
}

/** Folding that waits: the reader is scrolled up, or has hold of something. */
export interface HeldNotes {
  readonly through: NotePosition;
  /** The newest message so far, so folding catches up with the next one. */
  readonly newestId: string | null;
}

/** Before every message: nothing folds. */
const BEFORE_ALL: NotePosition = { createdAt: "" };

/**
 * Notes fold only as a message lands while the reader follows the end of the
 * chat. Away from it they stay where they are, and coming back folds nothing
 * by itself: the next message does.
 */
export function nextHeldNotes(
  held: HeldNotes | null,
  now: {
    readonly following: boolean;
    readonly newest: (NotePosition & { readonly id: string }) | null;
  },
): HeldNotes | null {
  const newestId = now.newest?.id ?? null;
  if (now.following) {
    return held !== null && held.newestId !== newestId ? null : held;
  }
  if (held === null) return { through: now.newest ?? BEFORE_ALL, newestId };
  return held.newestId === newestId ? held : { ...held, newestId };
}

/** A step or a line of steps the reader opened, among the rows drawn now. */
const OPENED_STEPS = '[data-activity-group] [aria-expanded="true"]';

/**
 * Whether the reader has text selected in `containerRef`, the keyboard on
 * something in it, or steps opened: folding then would take it away. A control
 * clicked with the mouse keeps focus long after, so only a visible focus
 * counts. Looks again as each message lands (`newestId`), since opened steps
 * scroll out of the chat without an event.
 */
export function useReaderHoldsChat(
  containerRef: RefObject<HTMLElement | null>,
  newestId: string | null,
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
  }, [containerRef, newestId]);
  return holds;
}

export const NO_OPENED_PROGRESS: ReadonlySet<string> = new Set();

// By thread, while the app runs: a chat opened again is as it was left.
const openedProgress = new Map<string, ReadonlySet<string>>();

export function readOpenedProgress(threadKey: string): ReadonlySet<string> {
  return openedProgress.get(threadKey) ?? NO_OPENED_PROGRESS;
}

export function rememberOpenedProgress(threadKey: string, opened: ReadonlySet<string>): void {
  if (opened.size === 0) openedProgress.delete(threadKey);
  else openedProgress.set(threadKey, opened);
}

export function withProgressOpen(
  opened: ReadonlySet<string>,
  rowId: string,
  open: boolean,
): ReadonlySet<string> {
  if (opened.has(rowId) === open) return opened;
  const next = new Set(opened);
  if (open) next.add(rowId);
  else next.delete(rowId);
  return next.size === 0 ? NO_OPENED_PROGRESS : next;
}
