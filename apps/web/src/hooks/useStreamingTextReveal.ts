import { ASSISTANT_STREAM_FLUSH_INTERVAL_MS } from "@threadlines/shared/threadLimits";
import {
  createContext,
  type RefObject,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { isPageAttended, onPageAttentionChange } from "../lib/pageAttention";

/**
 * Lets deferred children inside a streaming message (such as `MarkdownBlock`
 * committing a `useDeferredValue` update or `ChatCodeBlock` updating streamed
 * highlight lines) mask newly inserted DOM synchronously in their own layout
 * effect before the virtual list measures the row.
 */
export const StreamingRevealSyncContext = createContext<(() => void) | null>(null);

export function useStreamingRevealSync(): (() => void) | null {
  return useContext(StreamingRevealSyncContext);
}

/**
 * Reveals streamed assistant text at a steady per-frame pace instead of in the
 * lumps the server flushes (one every ASSISTANT_STREAM_FLUSH_INTERVAL_MS). The
 * markdown keeps rendering the full text at flush cadence; this hook masks the
 * not-yet-shown tail straight in the DOM (truncating text nodes, hiding
 * trailing blocks), so nothing is re-parsed per frame. The shown text trails the real text by roughly one flush so the edge
 * never runs dry between arrivals. Attach the ref to the element wrapping the
 * markdown body and pass the message's live flag. Returns whether a reveal is
 * still in flight so a caller can wait for the last characters to land.
 */
export function useStreamingTextReveal(
  containerRef: RefObject<HTMLElement | null>,
  streaming: boolean,
): { revealing: boolean; sync: () => void } {
  const [revealing, setRevealing] = useState(false);
  const streamingRef = useRef(streaming);
  const maskRef = useRef<RevealMask | null>(null);
  streamingRef.current = streaming;
  const sync = useCallback(() => {
    maskRef.current?.syncIfMutated();
  }, []);

  const disposeMask = () => {
    const current = maskRef.current;
    if (!current) return;
    maskRef.current = null;
    current.dispose();
  };

  // Create the DOM observer only when a message actually streams, and tear it
  // down once streaming ends and any trailing drain finishes so settled
  // history rows carry zero MutationObservers or DOM walks.
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container || prefersReducedMotion()) {
      disposeMask();
      setRevealing(false);
      return;
    }

    const existing = maskRef.current;
    if (existing && existing.container !== container) {
      disposeMask();
    }

    if (streaming && maskRef.current === null) {
      const mask = new RevealMask(
        container,
        () => streamingRef.current,
        setRevealing,
        () => {
          if (maskRef.current === mask) {
            maskRef.current = null;
            mask.dispose();
          }
        },
      );
      maskRef.current = mask;
      return;
    }

    if (!streaming && maskRef.current !== null) {
      maskRef.current.sync();
    }
  }, [containerRef, streaming]);

  useLayoutEffect(
    () => () => {
      disposeMask();
    },
    [],
  );

  // Mask each commit of a live message, and the final one that starts its
  // drain, before anything above it measures the new text. The chat's virtual
  // list reads a row's height in the same commit, ahead of the observer's
  // microtask, and would record the unrevealed tail: one line too tall, taken
  // back a moment later, which drops the text below.
  useLayoutEffect(() => {
    if (streaming || revealing) maskRef.current?.syncIfMutated();
  });

  return { revealing, sync };
}

/** Rendered characters per second assumed before the first flush is measured. */
const DEFAULT_RATE = 900;
/** The time one flush's text took to arrive, before two flushes measure it. */
const FLUSH_SECONDS = ASSISTANT_STREAM_FLUSH_INTERVAL_MS / 1_000;
/**
 * How far the shown text is allowed to trail the real text, in seconds of
 * arrival. Within this it reveals at the incoming rate; past the maximum it
 * catches up toward the target. Both scale with the flush interval: a backlog
 * shorter than one flush would catch up early and then wait on the next one.
 */
const TARGET_BACKLOG_SECONDS = 1.5 * FLUSH_SECONDS;
const MAX_BACKLOG_SECONDS = 3 * FLUSH_SECONDS;
/** Even after a long pause, show each batch within 200 ms of its DOM commit. */
const MAX_REVEAL_MS = 200;
/** Once the message completes, the remaining tail lands within this window. */
const DRAIN_MS = 120;
const MAX_FRAME_SECONDS = 0.05;
const EMA_WEIGHT = 0.35;
/** Elements hidden outright while none of their text is revealed yet. */
const BLOCK_SELECTOR =
  "p, li, tr, pre, h1, h2, h3, h4, h5, h6, table, blockquote, ul, ol, .chat-markdown-codeblock-group";
/** Empty blocks carrying visual media stay visible even without text nodes. */
const NON_TEXT_MEDIA_SELECTOR = "img, canvas, video";

interface RevealStepInput {
  readonly shown: number;
  readonly total: number;
  readonly rate: number;
  readonly dtSeconds: number;
}

/** Advances the shown length toward the total at the incoming rate, catching up faster when the backlog grows. */
export function computeRevealStep({ shown, total, rate, dtSeconds }: RevealStepInput): number {
  const backlog = total - shown;
  if (backlog <= 0) return total;
  const safeRate = Math.max(rate, 1);
  const targetBacklog = safeRate * TARGET_BACKLOG_SECONDS;
  const maxBacklog = safeRate * MAX_BACKLOG_SECONDS;
  const revealRate =
    backlog > maxBacklog
      ? Math.max(safeRate, (backlog - targetBacklog) / MAX_BACKLOG_SECONDS)
      : safeRate;
  return Math.min(total, shown + revealRate * Math.min(Math.max(dtSeconds, 0), MAX_FRAME_SECONDS));
}

/** Folds one flush's growth into the running chars-per-second estimate. */
export function updateIncomingRate(
  previousRate: number | null,
  grownChars: number,
  dtSeconds: number,
): number {
  const sample = grownChars / Math.max(dtSeconds, 0.016);
  return previousRate === null ? sample : previousRate * (1 - EMA_WEIGHT) + sample * EMA_WEIGHT;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function isCodeBlockActionText(node: Text): boolean {
  const parent = node.parentElement;
  return parent !== null && parent.closest(".chat-markdown-codeblock-actions") !== null;
}

function firstContentTextEntry(
  element: HTMLElement,
  entryByNode: ReadonlyMap<Text, TextEntry>,
): TextEntry | null {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const entry = entryByNode.get(node as Text);
    if (entry && /\S/.test(entry.full)) {
      return entry;
    }
  }
  return null;
}

function safePrefixLength(text: string, length: number): number {
  const clamped = Math.max(0, Math.min(text.length, Math.floor(length)));
  if (clamped > 0 && clamped < text.length) {
    const code = text.charCodeAt(clamped - 1);
    if (code >= 0xd800 && code <= 0xdbff) return clamped - 1;
  }
  return clamped;
}

interface TextEntry {
  readonly node: Text;
  /** Text React last wrote into the node. */
  full: string;
  /** Text this mask last wrote; differs from `full` while truncated. */
  written: string;
  start: number;
}

interface BlockEntry {
  readonly element: HTMLElement;
  readonly start: number;
  hidden: boolean;
}

class RevealMask {
  private entries: TextEntry[] = [];
  private blocks: BlockEntry[] = [];
  private readonly known = new WeakMap<Text, TextEntry>();
  private total = 0;
  private shown: number | null = null;
  private rate: number | null = null;
  private lastGrowthAt: number | null = null;
  private lastFrameAt: number | null = null;
  private readonly batches: Array<{ at: number; from: number; to: number }> = [];
  private drain: { startAt: number; from: number } | null = null;
  private frame: number | null = null;
  private active = false;
  private disposed = false;
  private wasStreaming = false;
  private awaitingDeferredSettle = false;
  private appliedEntryIndex = 0;
  private appliedBlockIndex = 0;
  private entriesMasked = false;
  private blocksMasked = false;
  private readonly observer: MutationObserver;
  private readonly stopAttention: () => void;

  constructor(
    readonly container: HTMLElement,
    private readonly isStreaming: () => boolean,
    private readonly onActiveChange: (active: boolean) => void,
    private readonly onSettled: () => void,
  ) {
    this.observer = new MutationObserver((records) => this.sync(records));
    this.observer.observe(container, { childList: true, characterData: true, subtree: true });
    this.stopAttention = onPageAttentionChange(() => {
      if (this.disposed) return;
      if (!isPageAttended()) {
        this.settleUnattended();
      } else {
        this.sync();
      }
    });
    this.sync();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.stopAttention();
    const mutatedTextNodes = this.drainMutatedTextNodes();
    this.observer.disconnect();
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
    this.restoreAll(mutatedTextNodes);
  }

  private settleUnattended(mutatedTextNodes?: ReadonlySet<Text>) {
    if (this.disposed) return;
    if (this.frame !== null) {
      cancelAnimationFrame(this.frame);
      this.frame = null;
    }
    this.lastFrameAt = null;
    this.batches.length = 0;
    this.drain = null;
    this.wasStreaming = false;
    this.awaitingDeferredSettle = false;
    this.collect(mutatedTextNodes ?? this.drainMutatedTextNodes());
    this.shown = this.total;
    this.apply();
    this.observer.takeRecords();
    this.setActive(false);
    if (!this.isStreaming()) {
      this.onSettled();
    }
  }

  private drainMutatedTextNodes(records?: ReadonlyArray<MutationRecord>): Set<Text> {
    const mutatedTextNodes = new Set<Text>();
    if (records) {
      for (const record of records) {
        if (record.type === "characterData" && record.target.nodeType === Node.TEXT_NODE) {
          mutatedTextNodes.add(record.target as Text);
        }
      }
    }
    for (const record of this.observer.takeRecords()) {
      if (record.type === "characterData" && record.target.nodeType === Node.TEXT_NODE) {
        mutatedTextNodes.add(record.target as Text);
      }
    }
    return mutatedTextNodes;
  }

  /** Syncs only when the DOM has pending mutations since the last pass. */
  syncIfMutated() {
    if (this.disposed) return;
    const records = this.observer.takeRecords();
    if (records.length === 0) return;
    this.sync(records);
  }

  /** Re-reads the DOM after React (or a deferred render) committed new text. */
  sync(records?: ReadonlyArray<MutationRecord>) {
    if (this.disposed) return;
    const mutatedTextNodes = this.drainMutatedTextNodes(records);
    if (!isPageAttended()) {
      this.settleUnattended(mutatedTextNodes);
      return;
    }
    const now = performance.now();
    const previousTotal = this.total;
    this.collect(mutatedTextNodes);
    if (this.total < previousTotal) {
      // A Markdown rewrite can shorten the text. Its old deadline must
      // never reveal characters added after the rewrite.
      for (const batch of this.batches) batch.to = Math.min(batch.to, this.total);
    }

    const streaming = this.isStreaming();
    if (this.shown === null) {
      // First sight of this message: whatever is already there was never
      // "streamed in" for this viewer, so show it whole.
      this.shown = this.total;
    } else if (this.total < this.shown) {
      // Not an append (retry, edit, thread swap): never animate backwards.
      this.shown = this.total;
      this.batches.length = 0;
      this.appliedEntryIndex = 0;
      this.appliedBlockIndex = 0;
      this.entriesMasked = false;
      this.blocksMasked = false;
    } else if (streaming && this.total > previousTotal) {
      this.batches.push({ at: now, from: this.shown, to: this.total });
      const grown = this.total - previousTotal;
      this.rate =
        this.lastGrowthAt === null
          ? updateIncomingRate(null, grown, FLUSH_SECONDS)
          : updateIncomingRate(this.rate, grown, (now - this.lastGrowthAt) / 1_000);
      this.lastGrowthAt = now;
    }

    if (streaming) {
      this.wasStreaming = true;
      this.awaitingDeferredSettle = false;
      this.drain = null;
    } else if (this.shown < this.total) {
      this.wasStreaming = false;
      this.awaitingDeferredSettle = false;
      if (this.drain === null) {
        this.drain = { startAt: now, from: this.shown };
      }
    } else if (this.wasStreaming) {
      // Markdown blocks defer their text via useDeferredValue, so the commit
      // that clears `streaming` can land one frame before the final suffix
      // appears in the DOM. Keep the observer alive for one frame to catch it.
      this.wasStreaming = false;
      this.awaitingDeferredSettle = true;
    }

    this.apply();
    this.observer.takeRecords();
    this.schedule();
  }

  private collect(mutatedTextNodes: ReadonlySet<Text>) {
    const walker = document.createTreeWalker(this.container, NodeFilter.SHOW_TEXT);
    const entries: TextEntry[] = [];
    const entryByNode = new Map<Text, TextEntry>();
    const nonWhitespaceEntries: TextEntry[] = [];
    let offset = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node as Text;
      if (isCodeBlockActionText(text)) continue;
      let entry = this.known.get(text);
      if (!entry || text.data !== entry.written || mutatedTextNodes.has(text)) {
        // Either a node we have never seen or one React rewrote since we
        // truncated it (including shrinking a reused node to equal our masked
        // prefix); its current data is the authoritative full text.
        entry = { node: text, full: text.data, written: text.data, start: offset };
        this.known.set(text, entry);
      }
      entry.start = offset;
      entryByNode.set(text, entry);
      entries.push(entry);
      if (/\S/.test(entry.full)) {
        nonWhitespaceEntries.push(entry);
      }
      offset += entry.full.length;
    }
    this.entries = entries;
    this.total = offset;

    const blocks: BlockEntry[] = [];
    const hiddenBefore = new Set(this.blocks.filter((b) => b.hidden).map((b) => b.element));
    let followingContentCursor = 0;
    for (const element of this.container.querySelectorAll<HTMLElement>(BLOCK_SELECTOR)) {
      const first = firstContentTextEntry(element, entryByNode);
      let start: number;
      if (first) {
        start = first.start;
      } else {
        if (element.querySelector(NON_TEXT_MEDIA_SELECTOR) !== null) continue;
        // An empty block (a bare `- ` list item or an opened code fence before
        // its first character arrives) has no non-whitespace content yet.
        // Anchor it to the next non-whitespace content entry that follows it
        // (or Infinity at the trailing edge) so surrounding whitespace nodes
        // like `</ul>`'s newline cannot reveal an empty bullet or frame early.
        while (
          followingContentCursor < nonWhitespaceEntries.length &&
          (element.compareDocumentPosition(nonWhitespaceEntries[followingContentCursor]!.node) &
            Node.DOCUMENT_POSITION_FOLLOWING) ===
            0
        ) {
          followingContentCursor += 1;
        }
        const following = nonWhitespaceEntries[followingContentCursor];
        start = following ? following.start : Number.POSITIVE_INFINITY;
      }
      blocks.push({ element, start, hidden: hiddenBefore.has(element) });
      hiddenBefore.delete(element);
    }
    // Blocks React dropped or re-created come back visible.
    for (const element of hiddenBefore) element.style.display = "";
    this.blocks = blocks;
    this.appliedEntryIndex = 0;
    this.appliedBlockIndex = 0;
    this.entriesMasked = false;
    this.blocksMasked = false;
  }

  private schedule() {
    const streaming = this.isStreaming();
    const needsFrame =
      this.shown !== null &&
      (this.shown < this.total || (!streaming && this.awaitingDeferredSettle));
    const active = this.shown !== null && (streaming || needsFrame);
    if (needsFrame) {
      if (this.frame === null) {
        this.frame = requestAnimationFrame(this.step);
      }
    } else {
      // Caught up to the latest flush: stop burning animation frames until more
      // text arrives, and restart the frame clock fresh when it does.
      this.batches.length = 0;
      if (this.frame !== null) {
        cancelAnimationFrame(this.frame);
        this.frame = null;
      }
      this.lastFrameAt = null;
    }
    this.setActive(active);
    if (!active && !streaming) {
      this.onSettled();
    }
  }

  private readonly step = (now: number) => {
    this.frame = null;
    if (this.disposed || this.shown === null) return;
    if (!this.isStreaming() && this.awaitingDeferredSettle) {
      this.awaitingDeferredSettle = false;
      this.collect(this.drainMutatedTextNodes());
      if (this.shown < this.total && this.drain === null) {
        this.drain = { startAt: now, from: this.shown };
      }
      this.apply();
      this.observer.takeRecords();
      this.schedule();
      return;
    }
    const dtSeconds = this.lastFrameAt === null ? 0 : (now - this.lastFrameAt) / 1_000;
    this.lastFrameAt = now;

    if (this.isStreaming()) {
      this.shown = computeRevealStep({
        shown: this.shown,
        total: this.total,
        rate: this.rate ?? DEFAULT_RATE,
        dtSeconds,
      });
    } else if (this.drain) {
      const progress = Math.min((now - this.drain.startAt) / DRAIN_MS, 1);
      this.shown = Math.max(
        this.shown,
        this.drain.from + (this.total - this.drain.from) * progress,
      );
      if (progress >= 1) this.drain = null;
    } else {
      this.shown = this.total;
    }

    // Advance each pending batch on its own clock. New text and the final
    // drain cannot extend the deadline for text that already arrived.
    for (const batch of this.batches) {
      const progress = Math.max(0, Math.min(1, (now - batch.at) / MAX_REVEAL_MS));
      this.shown = Math.max(this.shown, batch.from + (batch.to - batch.from) * progress);
    }
    this.shown = Math.min(this.shown, this.total);
    while (this.batches.length && this.batches[0]!.to <= this.shown) this.batches.shift();

    this.apply();
    this.observer.takeRecords();
    this.schedule();
  };

  private apply() {
    const shown = this.shown ?? this.total;
    const entries = this.entries;
    for (let index = this.appliedEntryIndex; index < entries.length; index += 1) {
      const entry = entries[index]!;
      const end = entry.start + entry.full.length;
      if (end <= shown) {
        if (entry.written !== entry.full) {
          entry.node.data = entry.full;
          entry.written = entry.full;
        }
        if (index === this.appliedEntryIndex) {
          this.appliedEntryIndex = index + 1;
        }
        continue;
      }
      if (entry.start >= shown) {
        if (this.entriesMasked) {
          break;
        }
        if (entry.written !== "") {
          entry.node.data = "";
          entry.written = "";
        }
        continue;
      }
      const next = entry.full.slice(0, safePrefixLength(entry.full, shown - entry.start));
      if (next !== entry.written) {
        entry.node.data = next;
        entry.written = next;
      }
    }
    this.entriesMasked = true;

    const blocks = this.blocks;
    for (let index = this.appliedBlockIndex; index < blocks.length; index += 1) {
      const block = blocks[index]!;
      if (block.start < shown) {
        if (block.hidden) {
          block.element.style.display = "";
          block.hidden = false;
        }
        if (index === this.appliedBlockIndex) {
          this.appliedBlockIndex = index + 1;
        }
        continue;
      }
      if (this.blocksMasked) {
        break;
      }
      if (!block.hidden) {
        block.element.style.display = "none";
        block.hidden = true;
      }
    }
    this.blocksMasked = true;
  }

  private restoreAll(mutatedTextNodes?: ReadonlySet<Text>) {
    for (const entry of this.entries) {
      if (mutatedTextNodes?.has(entry.node) || entry.node.data !== entry.written) {
        // React already rewrote this node since we masked it; keep React's text.
        entry.full = entry.node.data;
        entry.written = entry.node.data;
        continue;
      }
      if (entry.written !== entry.full) {
        entry.node.data = entry.full;
        entry.written = entry.full;
      }
    }
    for (const block of this.blocks) {
      if (block.hidden) {
        block.element.style.display = "";
        block.hidden = false;
      }
    }
  }

  private setActive(active: boolean) {
    if (this.active === active) return;
    this.active = active;
    this.onActiveChange(active);
  }
}
